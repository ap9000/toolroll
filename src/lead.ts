import { automaticTitle } from "./lead-display.js";
import { preparePluginInstallAction } from "./chat-actions.js";
/**
 * The lead's turn engine (mate arc §3): one reservation for the whole
 * loop, one `chat_turn` step per provider request, tools executed
 * in-process under the branded approver, results through `leadView`, and
 * only operator text and assistant text kept (ruling 11). The console
 * and the CLI drive this and render from the rows it writes.
 *
 * Slice-1 review, folded in: the session, thread, and credential are
 * bound to the principal inside the store's admission (finding 2); the
 * principal is re-proved after every network wait and the turn's own
 * row is re-read, so a revocation mid-flight ends the loop before any
 * tool runs (finding 5); a step whose cost is unknown charges the whole
 * reservation (finding 1); the latch is re-checked before every dispatch
 * (finding 11); usage that cannot be true is malformed, never a discount
 * (finding 8); and everything the model sees passed `leadView` (finding 9).
 */
import type { CommitmentChannel } from "./lead-commitments.js";
import { executeLocalInstantProposal } from "./lead-doors.js";
import { teamRoomOf } from "./lead-people.js";
import type { Authority } from "./local-owner.js";
import type { TeamChatProviderResolver } from "./team-chat-authorization.js";
import { Buffer } from "node:buffer";
import { groupedCalls, type LeadLiveTool, leadToolFailureReason, leadToolLabel, type LeadProgress, type LeadToolOutcome } from "./lead-progress.js";
import { createHash } from "node:crypto";
import type { ChatConfig, DirectChatProviderId, LeadProposalKind, LeadSession, LeadThread, LeadTurnEvidence, Store, SubscriptionChatProviderId } from "./store.js";
import { briefly, LEAD_FOLLOW_MESSAGE, leadAskAwaitsAnswer, leadQuickAnswersOn, leadTimeoutNotice, resolveChatDailyTurns, setLeadTurnRoute } from "./store.js";
import type { LeadFailureDetail } from "./lead-latency-schema.js";
import { leadReplyPlan, quickAdvertises, quickLeadModel, quickStepEscalates, routeWords } from "./lead-route.js";
import { leadPrefixSha, recordLeadStepBestEffort, type LeadCacheTtl, type LeadStepInput } from "./lead-cache.js";
import { RESULT_IMAGES_PER_TURN_CAP } from "./chat-evidence.js";
import type { Integration } from "./integrations.js";
import type { VerifiedApprover } from "./principal.js";
import { isVerifiedApprover, reproveApprover } from "./principal.js";
import {
  LEAD_MAX_CALLS_PER_STEP,
  LEAD_MAX_STEPS,
  LEAD_THINKING_CAP_BYTES,
  LEAD_TOOL_RESULT_CAP_BYTES,
  TURN_WALL_CLOCK_MS,
  attachLeadStepBudget,
  composeLeadRequest,
  credentialKeyOf,
  isDirectChatProvider,
  leadWorstCaseForPrice,
  maxOutputTokensForModel,
  performLeadRequest,
  priceForConfig,
  cacheWorstPrice,
  settleWithCache,
  subscriptionCredentialKey,
  supportsAnthropicDeferredTools,
  type LeadEffort,
  type LeadHistoryMessage,
  type LeadImageAttachment,
  type LeadProviderAnswer,
  type LeadToolSchema,
} from "./converse.js";
import { redactSecretLines, scanForSecrets } from "./evidence.js";
import { redactSecretAssignments } from "./builder.js";
import { LEAD_CONTRACT } from "./lead-contract.js";
import { livePin, reconcileStaleChatPricePin } from "./model-catalog.js";
import { renderStandingDirectionsPrompt } from "./standing-directions.js";
import { repoPathOf, LEAD_CORE_TOOLS, LEAD_MAX_PROPOSALS_PER_TURN, LEAD_TOOL_SCHEMAS, executeLeadTool, isLeadTool, leadViewContextFor, projectLabelForLead, redactForLead, sharedBrowserInputOf, startInputOf, toolResultBytes, type LeadToolContext, type LeadToolResult } from "./lead-tools.js";
import { prepareChatStart, type FastPreview } from "./fast-start.js";
import type { ReviewSnapshot } from "./chat-review.js";
import {
  composeSubscriptionFollowUpMessage,
  composeSubscriptionLeadPrompt,
  createSubscriptionLeadSession,
  performSubscriptionLeadRequest,
  type SubscriptionFollowUpInput,
  type SubscriptionLeadEffort,
  type SubscriptionLeadRequest,
  type SubscriptionLeadRunner,
  type SubscriptionLeadSession,
  type SubscriptionLeadSessionFactory,
} from "./subscription-chat.js";
import { LEAD_REPLY_LIMITS, leadContextData, leadContextDelta, localTimeOf, type LeadChannel } from './lead-context.js';
import type { LeadContextBundle } from './contracts/lead-context.js';
import { autoResolveHarnessProblemsOnSuccess } from "./harness-problems.js";
import { formatLiveBudgetStatus } from "./agent-limits.js";
import { deterministicJson } from "./canonical-json.js";
import { shortenAsk } from './text-limits.js';
import { envValue } from "./names.js";
import { attachmentDataSection, attachmentNotes, turnAttachments, type AttachmentDataEntry, type AttachmentFiles } from "./companion/attachments.js";
import { deliverableClaim, deliverableRepair, dropDeliverableClaims, replyCarriesDeliverable } from "./reply-shape.js";

export const LEAD_MESSAGE_MAX_CHARS = 2_000;
/** Where a promise made this turn is reported: the chat app it arrived on, or this conversation for the console and terminal. */
function promiseChannelOfTurn(channel: LeadChannel | undefined): CommitmentChannel | undefined {
  return channel === undefined ? undefined : channel === "console" || channel === "terminal" ? "chat" : channel;
}

/** Per-session frozen DATA baseline for direct API sessions (keyed strictly by session, thread, person, ceiling,
 * authorized repos, provider, model, and standing directions so state NEVER crosses sessions or people). */
type LeadSessionTurnDelta = {
  operatorIndex: number;
  operatorText: string;
  document: string;
};

type LeadSessionDataState = {
  anchorIndex: number;
  anchorText: string;
  fullDocument: string;
  lastData: LeadContextBundle;
  turnDeltas: readonly LeadSessionTurnDelta[];
};

const SESSION_DATA_CACHE_CAP = 64;
const sessionDataCache = new WeakMap<Store, Map<string, LeadSessionDataState>>();

function getSessionDataState(store: Store, key: string): LeadSessionDataState | null {
  const map = sessionDataCache.get(store);
  const found = map?.get(key);
  if (found === undefined) return null;
  // Touch LRU order.
  map!.delete(key);
  map!.set(key, found);
  return found;
}

function setSessionDataState(store: Store, key: string, state: LeadSessionDataState): void {
  let map = sessionDataCache.get(store);
  if (map === undefined) {
    map = new Map();
    sessionDataCache.set(store, map);
  }
  if (map.has(key)) map.delete(key);
  map.set(key, state);
  while (map.size > SESSION_DATA_CACHE_CAP) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** The thread's recent history the model sees, most recent first until the cap. */
const LEAD_HISTORY_CAP_BYTES = 16_384;
const LEAD_HISTORY_MAX_MESSAGES = 40;

export type LeadTurnInput = {
  automatic?: true;
  /** Roots in this follow delivery. Ordinary replies retain the full catch-up. */
  updateTasks?: readonly string[];
  store: Store;
  who: VerifiedApprover;
  session: LeadSession;
  thread: LeadThread;
  /** The installation's chat configuration: provider, model, pinned price, caps. */
  config: ChatConfig;
  /** Direct API key; subscription providers use their cached harness login. */
  key: string | null;
  message: string;
  /** Stable browser send identity. A retry returns the original turn,
   * including a failed one; it never dispatches the provider again. */
  requestId?: string;
  /** A central conversation saved this operator message before acknowledging
   * delivery. Bind it to this turn instead of inserting a second copy. */
  queuedMessageId?: number;
  /** Called inside turn admission. A failed queue fence rolls admission back. */
  onAdmitted?: (turn: number, messageId?: number) => void;
  /** A personal queue claim (lead-queue.ts) this turn runs: with `queuedMessageId`, the queued message of the person's
   * own thread this turn binds; admission lets it through the person's backlog (store.openLeadTurn). */
  queueClaim?: { message: number; runner: string; generation: number };
  /** Safe, server-authored context for this turn only. Kept out of the
   * visible thread so a task-scoped composer still reads like a normal
   * conversation. */
  context?: string;
  /** Exact image from the transport record of the message being answered. */
  replyImage?: import("./result-review.js").FeedbackImage;
  fetcher?: typeof fetch;
  /** Injected by tests; production invokes the isolated local harness. */
  subscriptionRunner?: SubscriptionLeadRunner;
  /** Optional per-reply live session factory (tests); production uses `createSubscriptionLeadSession` when `subscriptionRunner` is not overridden. */
  subscriptionSessionFactory?: SubscriptionLeadSessionFactory;
  /** Live progress for someone watching (chat streaming): the steps, the
   * tools in plain words, and the reply as it is written. Display only;
   * never called with text that looks like a secret. */
  onProgress?: (event: LeadProgress) => void;
  clock?: () => Date;
  /** Where evidence lives — get_task reads a scout's report from here. */
  evidenceRoot?: string;
  /** Where this conversation happens, so the lead fits its replies to it. */
  channel?: LeadChannel;
  /** A shared team conversation's own lead name, in place of this person's (Settings → Lead). */
  leadName?: string;
  /** How this surface delivers the images a turn selects: Telegram sends them as documents after the reply; absent means identity only. */
  mediaDelivery?: "documents";
  /** The integrations as Settings → Integrations shows them (get_integrations); absent: read from the files beside the database. */
  integrations?: () => readonly Integration[];
  /**
   * A channel's own standing, re-proved where the approver's is: before
   * admission, before every provider dispatch, after every provider wait,
   * and before any tool runs. The
   * paired Telegram chat uses it to prove the binding, its generation and
   * the enrolled ceiling are still what the turn opened under — account
   * generation alone cannot see an unpairing or a project removed from
   * enrollment. A refusal ends the turn with nothing kept.
   */
  revalidate?: () => Promise<{ ok: true } | { ok: false; reason: LeadChannelProblem }>;
  /** The person's own workbench look (view-tools.ts): given only to the person's own conversation on this computer
   * (server/chat.ts). Absent: toolroll_view_read and toolroll_view_set refuse. */
  view?: import("./view-tools.js").ViewRunner;
  /** Instant execution for safe, reversible proposals in the owner's local solo conversation on this computer. */
  instantLocal?: { authority: Authority; evidenceRoot?: string; chatProvider?: TeamChatProviderResolver };
  /** Stop a live Direct Chat turn (wired by server/chat.ts for manage_direct_chat). */
  directChatStop?: (owner: string, threadId: string) => { ok: true; stopped: boolean; stopping: boolean } | { ok: false; status: number; error: string };
  /** Read a live Direct Chat's clone diff (wired by server/chat.ts for get_direct_chat_diff). */
  directChatDiff?: (owner: string, threadId: string) => { ok: true; diff: { changedFiles: string[]; diffText: string; dirty: boolean }; running: boolean } | { ok: false; status: number; error: string };
  /** Notify SSE subscribers when Lead updates a Direct Chat thread. */
  publishDirectChat?: (threadId: string) => void;
  /** Agent-scoped Shared Browser runner for the deferred `shared_browser` tool. */
  sharedBrowser?: import("./server/shared-browser.js").SharedBrowserLeadRunner;
  /** Validated user-attached images for this turn (sent directly to multimodal Lead models). */
  images?: readonly LeadImageAttachment[];
  /** A queued message sent with attachments and no words: what its row holds (""), when `message` is the words the lead
   * is given in its place (lead-queue-runtime.ts ATTACHMENTS_ONLY_MESSAGE). Admission still binds the row only while it
   * holds exactly these words. */
  queuedText?: string;
  /** The files attached to this message (companion/attachments.ts turnAttachments): written into DATA, redacted with the
   * lead's view, framed as untrusted file contents — never the operator's words or instructions. */
  attachmentFiles?: readonly AttachmentDataEntry[];
  /** Where attachments are kept, for get_attachment (absent: it says it can't read them here). */
  attachments?: AttachmentFiles;
  /** Thinking effort override for Claude subscription and direct Anthropic API turns (`low` for wake/status turns, `medium` for operator turns). */
  effort?: SubscriptionLeadEffort;
};

/** Why a chat's standing changed under a turn: each has its own plain words (LEAD_CHANNEL_COPY). */
export type LeadChannelProblem = "unpaired" | "not-approver" | "projects-changed" | "projects-unreadable" | "member-changed" | "access-changed";

export type LeadRefusal =
  | "empty-message"
  | "secret-in-message"
  | "secret-in-context"
  | "standing"
  | "unpriced"
  | "ceiling-changed"
  | "not-yours"
  | "thread-closed"
  | "latched"
  | "concurrent"
  | "backlog"
  | "daily-cap"
  | "session-exhausted"
  | "session-ended"
  | "over-budget"
  | "monthly-budget"
  | "policy"
  | "invalid-request"
  | "request-changed"
  | "channel";

export type LeadFailure = "provider-error" | "timeout" | "malformed-reply" | "secret-refused" | "latched" | "revoked" | "superseded" | "over-reservation" | "max-tokens" | "refusal";

export type LeadTurnOutcome =
  | { ok: true; replayed?: false; turn: number; reply: string; activity: string; proposals: number; steps: number; stoppedAtCap: boolean; settledMicrousd: number }
  | { ok: true; replayed: true; turn: number }
  | { ok: false; refused: LeadRefusal; message: string }
  | { ok: false; turn: number; failed: LeadFailure; message: string; unknownSpend: boolean; saved?: boolean };

/** What happened, what it means, and one next step: plain words a person can act on, never internal terms. */
export const LEAD_REFUSAL_COPY: Record<LeadRefusal, string> = {
  "empty-message": `That message was empty or too long, so it wasn't sent. Write 1 to ${LEAD_MESSAGE_MAX_CHARS} characters and send it again.`,
  "secret-in-message": "That message looks like it contains a password or key, so it wasn't sent or saved. Remove it and send the message again.",
  "secret-in-context": "Something saved in your projects looks like a password or key, so the lead can't read your projects safely. Remove it from the task or note it's in, then try again.",
  standing: "Your sign-in changed, so the lead can't act for you right now. Sign in again.",
  unpriced: "The chat model has no saved price, so its cost can't be tracked. Save the chat settings again to fix it.",
  "ceiling-changed": "Your projects changed since this chat started, so it can't go on. Start a new chat.",
  "not-yours": "This chat belongs to someone else, so you can't continue it. Start your own chat.",
  "thread-closed": "This conversation is closed. Start a new one to keep going.",
  latched: "An earlier reply stopped before its cost was known, so chat is paused. Acknowledge that reply on the Chat page, then send again.",
  concurrent: "The lead is still answering your last message. Wait for that reply, then send this one.",
  backlog: "Your earlier messages are still waiting for the lead. This one goes after them.",
  "daily-cap": "You've reached today's limit on chat replies, so this one wasn't sent. Try again tomorrow.",
  "session-exhausted": "This chat has used its spending limit. Start a new chat to keep going.",
  "session-ended": "This chat has ended. Start a new chat to keep going.",
  "over-budget": "This reply would go over this week's chat spending limit, so it wasn't sent. Raise the weekly limit in chat settings to keep going.",
  "monthly-budget": "A monthly budget this chat counts toward is used up, or its cost can't be worked out yet. Open the Spend page to see which.",
  policy: "Your organisation's policy doesn't allow this chat's provider or model. Open Settings → Policy to see what's allowed.",
  "invalid-request": "This message couldn't be matched to your conversation. Reload the conversation, then send it again.",
  "request-changed": "That send was already received with different text or task context. Reload the conversation before sending a new message.",
  channel: "This conversation's connection changed, so the message wasn't sent. Reconnect it, then send again.",
};

/** A turn stopped because its chat's standing changed: what happened, what it means, one next step. */
export const LEAD_CHANNEL_COPY: Record<LeadChannelProblem, string> = {
  unpaired: "This chat is no longer connected to your account, so the reply was stopped. Nothing it proposed was kept. Connect the chat again in Settings, then send your message again.",
  "not-approver": "Your account can no longer approve work here, so the reply was stopped. Nothing it proposed was kept. Ask an owner to restore your access, then send your message again.",
  "projects-changed": "The projects this chat can see changed while the lead was answering, so the reply was stopped. Nothing it proposed was kept. Send your message again.",
  "projects-unreadable": "Your project list couldn't be read just now, so the reply was stopped. Nothing it proposed was kept. Send your message again in a minute.",
  "member-changed": "Your account in this chat app no longer has access, so the reply was stopped. Nothing it proposed was kept. Ask the app's admin to add you back, then send your message again.",
  "access-changed": "This chat's access changed while the lead was answering, so the reply was stopped. Nothing it proposed was kept. Reconnect the chat, then send your message again.",
};

/** Why a reply did not finish, in the same three parts: what happened, what it means, one next step. */
export const LEAD_FAILURE_COPY = {
  stopped: "This reply was stopped before it finished, from another window or by a newer message. Nothing it proposed was kept. Send your message again if you still need an answer.",
  ended: "Your sign-in or this conversation ended while the lead was answering. Nothing it proposed was kept. Sign in again or start a new chat, then send your message again.",
  tooLong: leadTimeoutNotice(false),
  secretRead: "Something the lead read looked like a password or key, so it stopped before sending it anywhere. Nothing was kept. Remove the password or key from that task or note, then ask again.",
  secretReply: "The lead's reply contained something that looked like a password or key, so it was thrown away. Nothing was kept. Ask again, without asking for a password or key.",
  paused: "An earlier reply stopped before its cost was known, so chat is paused. This message wasn't answered. Confirm that earlier reply on the Chat page, then send again.",
  notStarted: "The reply couldn't be started. Nothing was kept or charged. Send your message again.",
  notInstalled: "The chat app the lead uses isn't installed on this computer, so it couldn't answer. Nothing was kept. Install it, or choose another provider in Settings → Lead.",
  unreadable: "The chat provider sent back an answer that couldn't be read, so it was thrown away. Nothing was kept. Send your message again.",
  signIn: "The chat provider couldn't answer; its sign-in may have expired. Nothing was kept. Sign in to it again on this computer, then send your message again.",
  refused: "The chat provider turned the request down. Nothing was kept or charged. Try again in a minute; if it keeps happening, check the provider in Settings → Lead.",
  tooLongUnknownCost: leadTimeoutNotice(false, true),
  lostUnknownCost: "The chat provider stopped responding partway through, and the cost isn't known, so chat is paused. Nothing it proposed was kept. Confirm the cost on the Chat page to turn chat back on.",
  unreadableUnknownCost: "The chat provider sent back an answer that couldn't be read, and its cost isn't known, so chat is paused. Nothing it proposed was kept. Confirm the cost on the Chat page to turn chat back on.",
  overReserved: "This reply reported more use than was set aside for it, so its cost is counted as unknown and chat is paused. Nothing it proposed was kept. Confirm the cost on the Chat page to turn chat back on.",
  empty: "The lead sent back an empty answer. Nothing was kept. Send your message again.",
  unusable: "The lead's answer couldn't be used, so it was thrown away. Nothing was kept. Send your message again.",
  cutOff: "The reply was cut off before it finished (output limit reached). Nothing it proposed was kept. Ask me to continue or retry with a narrower request.",
  declined: "The chat provider declined to answer that request. Nothing was kept. Rephrase your message and try again.",
} as const;

/** A failed turn's saved reason as plain words, for a surface that reads the turn back later (a restart, a delivery retry).
 * Its saved detail (v158), when known, names the exact cause the person saw live ("not installed", "sign-in expired"). */
export function leadFailureText(reason: string | null, unknownSpend = false, detail: LeadFailureDetail | null = null): string {
  // A turn whose cost is unknown paused chat: say what happened (its reason's first sentence), then that the person must
  // confirm the cost before chat runs again — never "send it again", which would only meet the pause.
  if (unknownSpend) {
    if (reason === "malformed-reply") return LEAD_FAILURE_COPY.unreadableUnknownCost;
    if (reason === "over-reservation") return LEAD_FAILURE_COPY.overReserved;
    // Whether proposals were kept depends on how it ended (a timeout keeps what it drafted): this says nothing about them.
    const happened = /^[^.]*\./.exec(leadFailureText(reason))?.[0] ?? "The lead's reply didn't finish.";
    return `${happened} Its cost isn't known, so chat is paused. Confirm the cost on the Chat page to turn chat back on.`;
  }
  if (reason === "provider-error" && detail === "not-installed") return LEAD_FAILURE_COPY.notInstalled;
  if (reason === "provider-error" && detail === "sign-in") return LEAD_FAILURE_COPY.signIn;
  switch (reason) {
    case "over-reservation": return "This reply reported more use than was set aside for it, so it was stopped and its cost counted. Send your message again.";
    case "timeout": case "crashed": return LEAD_FAILURE_COPY.tooLong;
    case "malformed-reply": return LEAD_FAILURE_COPY.unreadable;
    case "secret-refused": return LEAD_FAILURE_COPY.secretReply;
    case "latched": return LEAD_FAILURE_COPY.paused;
    case "revoked": return LEAD_FAILURE_COPY.ended;
    case "superseded": return LEAD_FAILURE_COPY.stopped;
    case "provider-error": return LEAD_FAILURE_COPY.refused;
    case "max-tokens": return LEAD_FAILURE_COPY.cutOff;
    case "refusal": return LEAD_FAILURE_COPY.declined;
    default: return "The lead's reply didn't finish. Nothing it proposed was kept. Send your message again.";
  }
}

/** How long a provider that ignored its abort at the turn's deadline is waited for before the turn ends without it.
 * Its process group was already killed at the deadline; this only bounds the wait for the transport to say so. */
export const LEAD_ABORT_GRACE_MS = 5_000;
const LATE = Symbol("late");
/** The work's own result, or LATE once `ms` passes: the turn's clock, not the work, decides when the person hears back. */
function settleBy<T>(work: Promise<T>, ms: number): Promise<T | typeof LATE> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof LATE>(resolve => { timer = setTimeout(() => resolve(LATE), Math.max(0, ms)); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

const READ_TOOLS = new Set(["get_brief", "get_project_context", "canvas_list_screens", "canvas_read_pins", "get_code_map", "get_project_activity", "get_actions", "get_action_status", "get_skills", "get_acceptance_evidence", "recap", "list_repos", "list_tasks", "get_task", "get_result", "get_result_images", "get_controls", "get_agents", "get_project_knowledge", "get_flaky_tests", "get_task_conversation", "get_attachment", "get_diff", "get_check_log", "get_project_tools", "get_flows", "get_flow_insights", "list_decisions", "get_decision", "queue", "list_direct_chats", "get_direct_chat", "get_usage_limits", "get_recent_updates"]);

/** One-line per-step live status appended onto each new user/tool turn (never editing earlier messages):
 * step headroom, elapsed & remaining wall clock, remaining spend budget (when direct API), and local time. */
function leadStepBudget(args: {
  step: number;
  maxSteps: number;
  elapsedMs: number;
  remainingMs: number;
  localTime: string;
  remainingBudgetUsd?: number | undefined;
}): string {
  return formatLiveBudgetStatus({
    step: args.step,
    maxSteps: args.maxSteps,
    stepLabel: "Step",
    budgetReduced: args.maxSteps < LEAD_MAX_STEPS,
    elapsedMs: args.elapsedMs,
    remainingMs: args.remainingMs,
    timeUnit: "seconds",
    ...(args.remainingBudgetUsd === undefined ? {} : { remainingBudgetUsd: args.remainingBudgetUsd }),
    localTime: args.localTime,
    ...(args.step >= args.maxSteps ? { note: "final step: reply now without calling tools" } : {}),
  });
}

/** The last messages of the thread as provider-neutral history, newest kept first until the byte cap. */
export function historyFor(store: Store, thread: number, queuedMessageId?: number, named = queuedMessageId !== undefined): LeadHistoryMessage[] {
  // Admitted messages only (v128): a queued message — this one, a teammate's, or one removed while waiting — never
  // reaches the model before its own turn takes it.
  const rows = store.listLeadHistory(thread, LEAD_HISTORY_MAX_MESSAGES);
  const kept: LeadHistoryMessage[] = [];
  let bytes = 0;
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index]!;
    // The current message appears once (it is added after the history). Messages still waiting — a teammate's or this
    // person's — are already left out by listLeadHistory (pending); a mirrored channel question is history like any other.
    if (row.id === queuedMessageId) continue;
    // The plain list Toolroll posts when the lead couldn't summarize is task text, never the lead's own words.
    if (row.role === "assistant" && row.turn === null && row.activity?.startsWith(automaticTitle())) continue;
    bytes += Buffer.byteLength(row.text, "utf8");
    if (bytes > LEAD_HISTORY_CAP_BYTES) break;
    const author = named && row.role === 'operator' && row.turn !== null ? store.getLeadTurn(row.turn)?.approver : undefined;
    kept.unshift(row.role === "operator" ? { role: "operator", text: author ? `From ${author}:\n${row.text}` : row.text } : { role: "assistant", text: row.text, calls: [] });
  }
  // Earlier messages' attachments (history carries no images or files): a short line naming each, so the lead knows.
  const notes = attachmentNotes(store, rows.filter(row => row.role === "operator").map(row => row.id));
  if (notes.size > 0) {
    const ids = rows.filter(row => row.id !== queuedMessageId).slice(-kept.length);
    kept.forEach((one, index) => {
      const note = one.role === "operator" ? notes.get(ids[index]?.id ?? -1) : undefined;
      if (note !== undefined && one.role === "operator") kept[index] = { role: "operator", text: one.text === "" ? note : `${one.text}\n${note}` };
    });
  }
  // A history must open with the operator: a leading assistant reply without its question is dropped.
  while (kept[0]?.role === "assistant") kept.shift();
  return kept;
}

/** "read 3 · proposed 1 · 2 steps" — counts only, never results (ruling 11). */
export function activitySummary(reads: number, proposals: number, steps: number, cacheShare: number | null = null): string {
  // How much of what it read came from the provider's cache, when every request reported it (docs/plans/run-efficiency.md).
  return [`read ${reads}`, `proposed ${proposals}`, `${steps} step${steps === 1 ? "" : "s"}`, ...(cacheShare === null ? [] : [`${Math.round(cacheShare * 100)}% cached`])].join(" · ");
}

/** Strip Anthropic signed thinking blocks from prior assistant messages when the tools/model prefix changes so a
 * subsequent request never replays a signature bound to a different tools array (Anthropic prefix-check rules). */
function stripAssistantThinking(history: LeadHistoryMessage[]): void {
  for (let i = 0; i < history.length; i++) {
    const entry = history[i]!;
    if (entry.role !== "assistant") continue;
    if (entry.thinking === undefined && entry.blocks === undefined) continue;
    const keptBlocks = entry.blocks?.filter(block => block.type !== "thinking" && block.type !== "redacted_thinking");
    history[i] = {
      role: "assistant",
      text: entry.text,
      calls: entry.calls,
      ...(keptBlocks !== undefined && keptBlocks.length > 0 ? { blocks: keptBlocks } : {}),
    };
  }
}

/** Recursively scan decoded strings inside structured tool arguments or decoded JSON tool results so JSON escapes
 * (such as `\n` or `\t` preceding a line-start key) cannot hide a word boundary from `scanForSecrets`. */
function hasSecretInDecodedValue(value: unknown, depth = 0): boolean {
  if (typeof value === "string") return scanForSecrets(value).length > 0;
  if (depth > 32) {
    try { return scanForSecrets(JSON.stringify(value) ?? "").length > 0; } catch { return true; }
  }
  if (Array.isArray(value)) return value.some(item => hasSecretInDecodedValue(item, depth + 1));
  if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      if (scanForSecrets(key).length > 0 || hasSecretInDecodedValue(item, depth + 1)) return true;
    }
  }
  return false;
}

/** Scan decoded text carried in `history` — including multiline Anthropic `thinking` blocks, assistant/operator text,
 * tool arguments, and JSON-decoded tool results — before JSON serialization can escape newlines/tabs and mask `\b`. */
function hasSecretInHistory(history: readonly LeadHistoryMessage[]): boolean {
  for (const entry of history) {
    if (entry.role === "operator") {
      if (scanForSecrets(entry.text).length > 0) return true;
      if (entry.stepBudget !== undefined && scanForSecrets(entry.stepBudget).length > 0) return true;
    } else if (entry.role === "assistant") {
      if (scanForSecrets(entry.text).length > 0) return true;
      if (entry.thinking !== undefined) {
        for (const thought of entry.thinking) {
          if (thought.type === "thinking" && scanForSecrets(thought.thinking).length > 0) return true;
        }
      }
      if (entry.blocks !== undefined) {
        for (const block of entry.blocks) {
          if (block.type === "thinking" && scanForSecrets(block.thinking).length > 0) return true;
          if (block.type === "text" && scanForSecrets(block.text).length > 0) return true;
          if (block.type === "tool_use" && hasSecretInDecodedValue(block.input)) return true;
        }
      }
      for (const call of entry.calls) {
        if (hasSecretInDecodedValue(call.args)) return true;
      }
    } else if (entry.role === "tool") {
      if (scanForSecrets(entry.result).length > 0) return true;
      if (entry.stepBudget !== undefined && scanForSecrets(entry.stepBudget).length > 0) return true;
      try {
        if (hasSecretInDecodedValue(JSON.parse(entry.result))) return true;
      } catch { /* non-JSON tool result already scanned raw above */ }
    } else if (entry.role === "data_delta") {
      if (scanForSecrets(entry.document).length > 0) return true;
      if (entry.stepBudget !== undefined && scanForSecrets(entry.stepBudget).length > 0) return true;
      try {
        if (hasSecretInDecodedValue(JSON.parse(entry.document))) return true;
      } catch { /* non-JSON attachment text already scanned raw above */ }
    } else {
      if (entry.tools.some(name => scanForSecrets(name).length > 0)) return true;
    }
  }
  return false;
}

/** A tool result as the model sees it, measured as embedded; over the cap it becomes a typed refusal. */
function capped(value: unknown): string {
  const text = deterministicJson(value);
  if (toolResultBytes(text) <= LEAD_TOOL_RESULT_CAP_BYTES) return text;
  return deterministicJson({ ok: false, message: "that result is over the size cap — ask for less: one project, one state, or a smaller limit" });
}

type QuickEscalationHandoff = {
  fromTurn: number;
  fromGeneration: number;
  fromSettledMicrousd: number;
  fromReservedMicrousd: number;
  fromTokensIn: number;
  fromTokensOut: number;
  operatorMessageId: number;
  startedAtMs: number;
};

function failureForHandoffRefusal(refused: LeadRefusal): LeadFailure {
  if (refused === "latched") return "latched";
  if (refused === "over-budget" || refused === "session-exhausted" || refused === "monthly-budget") return "over-reservation";
  if (refused === "secret-in-context" || refused === "secret-in-message") return "secret-refused";
  if (refused === "standing" || refused === "ceiling-changed" || refused === "not-yours" || refused === "session-ended" || refused === "thread-closed" || refused === "channel" || refused === "policy") return "revoked";
  return "provider-error";
}

export async function runLeadTurn(input: LeadTurnInput): Promise<LeadTurnOutcome> {
  return runLeadTurnOnce(input);
}

async function runLeadTurnOnce(input: LeadTurnInput, handoff?: QuickEscalationHandoff): Promise<LeadTurnOutcome> {
  const { store, who, session, thread, config } = input;
  const clock = input.clock ?? (() => new Date());
  const fetcher = input.fetcher ?? fetch;
  let handoffCommitted = false;
  let handoffSettled = false;
  const failHandoffQuick = (failed: LeadFailure, messageText: string): LeadTurnOutcome => {
    if (handoff === undefined) throw new Error("failHandoffQuick without handoff");
    if (!handoffSettled) {
      handoffSettled = true;
      const saved = store.finalizeLeadTurn(
        handoff.fromTurn,
        handoff.fromGeneration,
        {
          state: "failed",
          settledMicrousd: handoff.fromSettledMicrousd,
          tokensIn: handoff.fromTokensIn,
          tokensOut: handoff.fromTokensOut,
          failureReason: failed,
        },
        clock(),
      );
      store.dropLeadAsk(handoff.fromTurn);
      if (!saved) return { ok: false, turn: handoff.fromTurn, failed: "superseded", message: LEAD_FAILURE_COPY.stopped, unknownSpend: false };
    }
    return { ok: false, turn: handoff.fromTurn, failed, message: messageText, unknownSpend: false };
  };
  const refuse = (refused: LeadRefusal, messageText?: string): LeadTurnOutcome => {
    const words = messageText ?? LEAD_REFUSAL_COPY[refused];
    if (handoff !== undefined) return failHandoffQuick(failureForHandoffRefusal(refused), words);
    return { ok: false, refused, message: words };
  };
  try {

  const message = input.message.trim();
  if (message === "" || message.length > LEAD_MESSAGE_MAX_CHARS) return refuse("empty-message");
  // Secrets refuse BEFORE any row or request exists — nothing stored, nothing sent.
  if (scanForSecrets(message).length > 0) return refuse("secret-in-message");
  // Ruling 3 + 10: a minted, intact principal, re-proved against the current row.
  if (!isVerifiedApprover(who) || !reproveApprover(store, who).ok || who.generation !== session.approverGeneration) return refuse("standing");
  // Ruling 9: the session and the thread are bound to the ceiling this surface holds.
  if (session.ceilingDigest !== who.ceilingDigest || thread.ceilingDigest !== who.ceilingDigest) return refuse("ceiling-changed");
  // Sprint 8: the lead and project chats run on a provider and model the organisation policy allows, or not at all.
  const disallowed = store.agentPolicyRefusal(config.provider, config.model);
  if (disallowed !== null) return refuse("policy", disallowed);
  const directProvider = isDirectChatProvider(config.provider) ? config.provider : null;
  const subscriptionProvider = directProvider === null ? config.provider as SubscriptionChatProviderId : null;
  const direct = directProvider !== null;
  const price = direct ? priceForConfig(config, livePin(store, directProvider, config.model)) : null;
  if (direct && price === null) return refuse("unpriced");
  if (direct && input.key === null) return refuse("unpriced");
  // API accounting binds to the secret credential. A subscription has no
  // API credential or dollar ledger, but changing harness still ends the
  // old session through a stable provider-specific identity.
  const credentialKey = direct
    ? credentialKeyOf(directProvider, input.key as string)
    : subscriptionCredentialKey(subscriptionProvider as SubscriptionChatProviderId);

  const request = input.requestId;
  if (request !== undefined && !/^[a-f0-9]{32}$/.test(request)) return refuse("invalid-request");
  // Replays are read-only, but still require today's authority, not the
  // session/thread snapshots supplied by a previous browser page.
  const liveSession = store.getLeadSession(session.id);
  const liveThread = store.getLeadThread(thread.id);
  const sharedThread = liveThread !== null && store.canUseTeamMateThread(who.name, who.generation, liveThread.id);
  if (liveSession?.approver !== who.name || (liveThread?.approver !== who.name && !sharedThread) || liveSession.credentialKey !== credentialKey) return refuse("not-yours");
  // A queued message binds only from a shared team thread, or as the exact personal queue claim of this person's own
  // thread (its row is this approver's, in this thread, claimed under that runner and generation).
  const personalQueued = input.queueClaim !== undefined && input.queueClaim.message === input.queuedMessageId && (
    handoff !== undefined
      ? store.handle.prepare("SELECT 1 FROM lead_queue WHERE message = ? AND approver = ? AND thread = ? AND status = 'running' AND runner = ? AND generation = ? AND turn_id = ?")
        .get(input.queueClaim.message, who.name, thread.id, input.queueClaim.runner, input.queueClaim.generation, handoff.fromTurn) !== undefined
      : store.handle.prepare("SELECT 1 FROM lead_queue WHERE message = ? AND approver = ? AND thread = ? AND status = 'running' AND runner = ? AND generation = ? AND turn_id IS NULL")
        .get(input.queueClaim.message, who.name, thread.id, input.queueClaim.runner, input.queueClaim.generation) !== undefined
  );
  if (input.queuedMessageId !== undefined && ((!sharedThread && !personalQueued) || !Number.isSafeInteger(input.queuedMessageId) || input.onAdmitted === undefined)) return refuse('invalid-request');
  if (liveSession.endedAt !== null) return refuse("session-ended");
  if (liveThread.closedAt !== null) return refuse("thread-closed");
  if (liveSession.ceilingDigest !== who.ceilingDigest || liveThread.ceilingDigest !== who.ceilingDigest) return refuse("ceiling-changed");
  const digest = createHash("sha256").update(JSON.stringify([thread.id, message, input.context ?? null, ...(input.replyImage === undefined ? [] : [input.replyImage]),
    ...(input.attachmentFiles === undefined ? [] : [{ attachments: createHash("sha256").update(JSON.stringify(input.attachmentFiles)).digest("hex") }])])).digest("hex");
  const receipt = handoff !== undefined || request === undefined ? null : store.leadRequestReceipt(session.id, request);
  if (receipt !== null) return receipt.digest === digest ? { ok: true, replayed: true, turn: receipt.turn } : refuse("request-changed");
  // The channel's standing, proved before anything is admitted or sent.
  if (input.revalidate !== undefined) {
    const channel = await input.revalidate();
    if (!channel.ok) {
      return handoff !== undefined
        ? failHandoffQuick("revoked", LEAD_CHANNEL_COPY[channel.reason] ?? LEAD_CHANNEL_COPY["access-changed"])
        : refuse("channel");
    }
  }

  // Route, model and effort are decided ONCE before step 1 and stay fixed for the whole reply.
  // If quick can't answer, it finishes its own reply cleanly and hands off to main as a new reply (`handoff`).
  const quickOn = leadQuickAnswersOn(store);
  const quickModel = quickOn ? quickLeadModel(store) : config.model;
  const replyPlan = leadReplyPlan({
    enabled: quickOn,
    provider: config.provider,
    mainModel: config.model,
    message,
    hasContext: input.context !== undefined,
    hasReplyImage: input.replyImage !== undefined || (input.images !== undefined && input.images.length > 0),
    askOpen: quickOn && leadAskAwaitsAnswer(store, thread.id, clock()),
    quickModel,
    quickAllowed: quickOn && store.agentPolicyRefusal(config.provider, quickModel) === null,
    direct,
    ...(input.effort === undefined ? {} : { explicitEffort: input.effort }),
    handoffToMain: handoff !== undefined,
  });
  const route = replyPlan.route;
  const isQuick = route === "fast";
  const stepModel = replyPlan.model;
  const replyEffort = replyPlan.effort;

  let now = clock();
  store.sweepStaleLeadTurns(now);

  const view = leadViewContextFor(store, who);
  const buildContextSnapshot = (at: Date, excludeMemoryMessageId?: number) => leadContextData(store, who.repos, at, {
    owner: who.name,
    thread: thread.id,
    ...(input.updateTasks ? { updateTasks: input.updateTasks } : { query: message }),
    ...(excludeMemoryMessageId === undefined ? {} : { excludeMemoryMessageId }),
    redact: text => redactForLead(text, view),
    projectName: (path, index) => projectLabelForLead(path, index, view.names),
    ...(input.integrations === undefined ? {} : { integrations: input.integrations }),
    ...(input.evidenceRoot === undefined ? {} : { evidenceRoot: input.evidenceRoot }),
    ...(input.channel === undefined ? {} : { channel: input.channel }),
    ...(input.leadName === undefined ? {} : { leadName: input.leadName }),
  });
  // Names in the bundle are deliberate (the lead's, the person's first name, project labels); everything else is scrubbed.
  const { data: contextData, document: contextDocument } = buildContextSnapshot(now, handoff?.operatorMessageId ?? input.queuedMessageId);
  let lastDeliveredContextData: LeadContextBundle = contextData;
  // Attached files' contents are DATA too (the contract: untrusted, embedded commands ignored), after everything else.
  let activeAttachmentFiles: readonly AttachmentDataEntry[] | undefined = input.attachmentFiles;
  const attachmentData = activeAttachmentFiles === undefined ? null : attachmentDataSection(activeAttachmentFiles, text => redactForLead(text, view));
  // Standing Directions: active global + active project rules, always injected whole (never RAG-filtered or truncated)
  // right after the static system prefix so P2 prompt caching stays high.
  const standingDirections = renderStandingDirectionsPrompt(store, { projects: who.repos });
  // A team room names who wrote each message; a person's own queued message is just theirs.
  const authoredMessage = input.queuedMessageId === undefined || personalQueued ? message : `From ${who.name}:\n${message}`;
  const historyMessage = input.context === undefined ? authoredMessage : `${redactForLead(input.context, view)}\n\n${authoredMessage}`;
  const turnImages = input.images !== undefined && input.images.length > 0 ? input.images : undefined;
  const rawHistory: LeadHistoryMessage[] = [
    // A fresh delivery must not inherit stale failures from the transcript.
    ...(input.updateTasks ? [] : historyFor(store, thread.id, handoff?.operatorMessageId ?? input.queuedMessageId, input.queuedMessageId !== undefined && !personalQueued)),
    { role: "operator", text: historyMessage, ...(turnImages === undefined ? {} : { images: turnImages }) },
  ];
  const standingDirectionsSha = createHash("sha256").update(standingDirections).digest("hex");
  const sessionDataKey = direct && handoff === undefined
    ? `${session.id}\u0000${thread.id}\u0000${who.name}\u0000${who.ceilingDigest}\u0000${who.repos.join("\u001f")}\u0000${config.provider}\u0000${stepModel}\u0000${standingDirectionsSha}`
    : null;
  const savedSessionData = sessionDataKey === null ? null : getSessionDataState(store, sessionDataKey);
  const canReuseSessionBaseline = savedSessionData !== null
    && savedSessionData.anchorIndex >= 0
    && savedSessionData.anchorIndex < rawHistory.length - 1
    && rawHistory[savedSessionData.anchorIndex]?.role === "operator"
    && (rawHistory[savedSessionData.anchorIndex] as { role: "operator"; text: string }).text === savedSessionData.anchorText
    && savedSessionData.turnDeltas.every(td =>
      td.operatorIndex > savedSessionData.anchorIndex
      && td.operatorIndex < rawHistory.length - 1
      && rawHistory[td.operatorIndex]?.role === "operator"
      && (rawHistory[td.operatorIndex] as { role: "operator"; text: string }).text === td.operatorText);

  let document: string;
  let dataAnchor: number;
  let history: LeadHistoryMessage[];
  let nextSessionDataState: LeadSessionDataState | null = null;
  if (canReuseSessionBaseline) {
    document = savedSessionData.fullDocument;
    dataAnchor = savedSessionData.anchorIndex;
    const deltaByOperatorIndex = new Map(savedSessionData.turnDeltas.map(td => [td.operatorIndex, td.document]));
    history = [];
    for (let idx = 0; idx < rawHistory.length; idx++) {
      history.push(rawHistory[idx]!);
      const priorDelta = deltaByOperatorIndex.get(idx);
      if (priorDelta !== undefined) history.push({ role: "data_delta", document: priorDelta });
    }
    const openingDelta = leadContextDelta(savedSessionData.lastData, contextData);
    const turnDeltaDoc = openingDelta !== null && attachmentData !== null
      ? `${openingDelta.document}\n\n${attachmentData}`
      : openingDelta !== null
        ? openingDelta.document
        : attachmentData;
    if (turnDeltaDoc !== null) history.push({ role: "data_delta", document: turnDeltaDoc });
    const nextTurnDeltas = turnDeltaDoc === null
      ? savedSessionData.turnDeltas
      : [...savedSessionData.turnDeltas, { operatorIndex: rawHistory.length - 1, operatorText: historyMessage, document: turnDeltaDoc }];
    nextSessionDataState = {
      anchorIndex: savedSessionData.anchorIndex,
      anchorText: savedSessionData.anchorText,
      fullDocument: savedSessionData.fullDocument,
      lastData: contextData,
      turnDeltas: nextTurnDeltas,
    };
  } else {
    document = attachmentData === null ? contextDocument : `${contextDocument}\n\n${attachmentData}`;
    history = [...rawHistory];
    dataAnchor = history.length - 1;
    if (sessionDataKey !== null) {
      nextSessionDataState = {
        anchorIndex: dataAnchor,
        anchorText: historyMessage,
        fullDocument: document,
        lastData: contextData,
        turnDeltas: [],
      };
    }
  }
  const hasSecretInData = (): boolean =>
    hasSecretInDecodedValue(contextData)
    || (activeAttachmentFiles !== undefined && activeAttachmentFiles.some(one =>
      scanForSecrets(one.name).length > 0
      || scanForSecrets(redactForLead(one.name, view)).length > 0
      || (one.text !== undefined && (scanForSecrets(one.text).length > 0 || scanForSecrets(redactForLead(one.text, view)).length > 0))))
    || scanForSecrets(document).length > 0;
  const historyTextOnly = (): LeadHistoryMessage[] => history.map(one => (one.role === "operator" && "images" in one ? { role: one.role, text: one.text, ...(one.stepBudget === undefined ? {} : { stepBudget: one.stepBudget }) } : one));
  // Tools on demand (docs/plans/lead-deferred-tools.md): a request advertises the core tools, then the ones find_tools
  // found earlier in this reply, in that order (so the core prefix stays the same as tools are found).
  const findTools = { searches: 0, found: new Set<string>() };
  const advertisedTools = (): LeadToolSchema[] => [
    ...LEAD_TOOL_SCHEMAS.filter(one => LEAD_CORE_TOOLS.has(one.name)),
    ...[...findTools.found].map(name => LEAD_TOOL_SCHEMAS.find(one => one.name === name)).filter((one): one is LeadToolSchema => one !== undefined),
  ];
  const anthropicCached = directProvider === "anthropic-api" || (directProvider === "openrouter-api" && stepModel.startsWith("anthropic/"));
  // Supported direct Anthropic models declare EVERY tool up front (non-core tools with `defer_loading: true`) and offer
  // tools found by `find_tools` via mid-conversation `tool_addition` system messages so `tools[]` never changes mid-reply.
  const useDeferredToolAdditions = direct && !isQuick && supportsAnthropicDeferredTools(directProvider as DirectChatProviderId, stepModel);
  const allToolsOrdered: readonly LeadToolSchema[] = useDeferredToolAdditions
    ? [
        ...LEAD_TOOL_SCHEMAS.filter(one => LEAD_CORE_TOOLS.has(one.name)),
        ...LEAD_TOOL_SCHEMAS.filter(one => !LEAD_CORE_TOOLS.has(one.name)),
      ]
    : LEAD_TOOL_SCHEMAS;
  const deferredToolNames: ReadonlySet<string> = useDeferredToolAdditions
    ? new Set(LEAD_TOOL_SCHEMAS.filter(one => !LEAD_CORE_TOOLS.has(one.name)).map(one => one.name))
    : new Set();
  const composeDirect = (key: string, tools: readonly LeadToolSchema[], includeImages = true, stepBudget?: string): { url: string; headers: Record<string, string>; body: string; maxOutputTokens: number; effortSent: LeadEffort | null } => {
    if (!direct) throw new Error("not a direct chat provider");
    // Anthropic prompt caching (direct and via OpenRouter): core tools end the first breakpoint (or all tools on the
    // fixed-tools deferred path), system the second, history before DATA the third, and the growing tail the fourth.
    const cache = anthropicCached ? { coreTools: tools.filter(one => LEAD_CORE_TOOLS.has(one.name)).length } : undefined;
    return composeLeadRequest({
      provider: directProvider as DirectChatProviderId,
      model: stepModel,
      key,
      system: LEAD_CONTRACT,
      ...(standingDirections === "" ? {} : { standingDirections }),
      dataDocument: document,
      history: includeImages ? history : historyTextOnly(),
      tools,
      dataAnchor,
      ...(cache === undefined ? {} : { cache }),
      ...(useDeferredToolAdditions ? { deferredTools: deferredToolNames } : {}),
      ...(replyEffort === null ? {} : { effort: replyEffort }),
      ...(stepBudget === undefined ? {} : { stepBudget }),
    });
  };
  const composeSubscription = (tools: readonly LeadToolSchema[], coreToolsCount?: number, stepBudget?: string): string =>
    composeSubscriptionLeadPrompt({ system: LEAD_CONTRACT, ...(standingDirections === "" ? {} : { standingDirections }), dataDocument: document, history, tools, ...(coreToolsCount === undefined ? {} : { coreToolsCount }), ...(stepBudget === undefined ? {} : { stepBudget }) });
  // The reservation-only base: the FULL registry + worst-case step budget line, serialized as a request would be, so
  // any tool found later and the per-step stamp are already covered by the worst case. What is sent each round is
  // smaller (the advertised set) and is scanned whole before every dispatch.
  const worstCaseStepBudget = leadStepBudget({
    step: LEAD_MAX_STEPS,
    maxSteps: Math.max(1, LEAD_MAX_STEPS - 1),
    elapsedMs: TURN_WALL_CLOCK_MS,
    remainingMs: TURN_WALL_CLOCK_MS,
    ...(direct ? { remainingBudgetUsd: 99_999.99 } : {}),
    localTime: localTimeOf(now, contextData.you.timeZone),
  });
  const base = direct ? composeDirect("", allToolsOrdered, false, worstCaseStepBudget).body : composeSubscription(LEAD_TOOL_SCHEMAS, undefined, worstCaseStepBudget);
  if (hasSecretInData() || (standingDirections !== "" && scanForSecrets(standingDirections).length > 0) || hasSecretInHistory(history) || scanForSecrets(base).length > 0) return refuse("secret-in-context");
  // Fit the bounded tool loop to the already-authorized remaining allowance.
  // Context/history growth must not demand a larger budget for a simple reply.
  // Each chosen step retains the same worst-case call/output accounting.
  let maxSteps = LEAD_MAX_STEPS;
  let startingRemainingMicrousd: number | null = null;
  const baseBytes = Buffer.byteLength(base, "utf8");
  const maxOutputTokens = maxOutputTokensForModel(config.model);
  const thinkingCap = directProvider === "anthropic-api" ? LEAD_THINKING_CAP_BYTES : 0;
  // With prompt caching on (Anthropic direct or via OpenRouter), the worst case reserves every input token at the cache-write rate (the dearest).
  const reservePrice = direct && anthropicCached ? cacheWorstPrice(price as NonNullable<typeof price>) : price;
  const reserveFor = (steps: number) => direct ? leadWorstCaseForPrice(reservePrice as NonNullable<typeof price>, baseBytes, { steps, maxOutputTokens, thinkingCap }) : 0;
  if (direct) {
    const sessionSpent = liveSession.spentMicrousd + (handoff?.fromSettledMicrousd ?? 0);
    const weeklySpent = Math.max(0, store.chatWeeklySpendMicrousd(credentialKey, now) - (handoff?.fromReservedMicrousd ?? 0) + (handoff?.fromSettledMicrousd ?? 0));
    const remaining = Math.min(liveSession.ceilingMicrousd - sessionSpent,
      config.weeklyCeilingMicrousd - weeklySpent);
    startingRemainingMicrousd = Math.max(0, remaining);
    while (maxSteps > 1 && reserveFor(maxSteps) > remaining) maxSteps--;
  }
  const reserved = reserveFor(maxSteps);

  const admitted = store.transact(() => {
    const existing = handoff !== undefined || request === undefined ? null : store.leadRequestReceipt(session.id, request);
    if (existing !== null) return existing.digest === digest
      ? { ok: true as const, replayed: true as const, turnId: existing.turn }
      : { ok: false as const, reason: "request-changed" as const };
    const opened = store.openLeadTurn(
      {
        approver: who.name,
        session: session.id,
        thread: thread.id,
        credentialKey,
        reservedMicrousd: reserved,
        dailyTurns: resolveChatDailyTurns(config.provider, config.dailyTurns),
        weeklyCeilingMicrousd: config.weeklyCeilingMicrousd,
        deadlineMs: TURN_WALL_CLOCK_MS + 10_000,
        provider: config.provider,
        ...(input.queueClaim === undefined ? {} : { queueClaim: input.queueClaim }),
        ...(handoff === undefined ? {} : {
          escalatedFrom: {
            turn: handoff.fromTurn,
            generation: handoff.fromGeneration,
            settledMicrousd: handoff.fromSettledMicrousd,
            tokensIn: handoff.fromTokensIn,
            tokensOut: handoff.fromTokensOut,
          },
        }),
      },
      now,
    );
    if (!opened.ok) return opened;
    if (direct) reconcileStaleChatPricePin(store, now);
    const turnId = opened.id;
    const started = store.startLeadTurn(turnId, now);
    if (!started.ok) throw new Error("new lead turn could not start");
    setLeadTurnRoute(store, turnId, started.generation, route);
    let messageId: number;
    if (handoff !== undefined) {
      // Atomic handoff from the running quick reply: rebind the already-admitted operator message (and queue/receipt links)
      // to the new main reply inside the exact same transaction that settled quick and started main.
      const rebound = store.handle.prepare("UPDATE lead_message SET turn=? WHERE id=? AND thread=? AND role='operator' AND turn=?")
        .run(turnId, handoff.operatorMessageId, thread.id, handoff.fromTurn);
      if (Number(rebound.changes) !== 1) throw new Error("The operator message changed before handoff.");
      if (input.queueClaim !== undefined) {
        const reboundQueue = store.handle.prepare("UPDATE lead_queue SET turn_id=? WHERE message=? AND turn_id=? AND status='running' AND runner=? AND generation=?")
          .run(turnId, input.queueClaim.message, handoff.fromTurn, input.queueClaim.runner, input.queueClaim.generation);
        if (Number(reboundQueue.changes) !== 1) throw new Error("The queued message changed before handoff.");
      }
      if (request !== undefined) {
        const reboundReceipt = store.handle.prepare("UPDATE mutation SET result=? WHERE idempotency_key=? AND operation='mate-send'")
          .run(JSON.stringify({ digest, turn: turnId }), `mate-send:${session.id}:${request}`);
        if (Number(reboundReceipt.changes) !== 1) throw new Error("The request receipt changed before handoff.");
      }
      messageId = handoff.operatorMessageId;
    } else if (input.queuedMessageId === undefined) {
      messageId = store.appendLeadMessage({ thread: thread.id, turn: turnId, role: "operator", text: input.queuedText ?? message, ...(input.automatic ? { activity: "Automatic update" } : message === LEAD_FOLLOW_MESSAGE ? { activity: "Person" } : {}) }, now);
    } else {
      // Binding admits it: the same statement clears pending, so it joins history exactly when its turn exists (v128).
      const bound = store.handle.prepare("UPDATE lead_message SET turn=?, pending=0, activity=CASE WHEN text=? THEN 'Person' ELSE activity END WHERE id=? AND thread=? AND role='operator' AND turn IS NULL AND text=?")
        .run(turnId, LEAD_FOLLOW_MESSAGE, input.queuedMessageId, thread.id, input.queuedText ?? message);
      if (Number(bound.changes) !== 1) throw new Error('The queued message changed before admission.');
      messageId = input.queuedMessageId;
    }
    if (handoff === undefined) {
      input.onAdmitted?.(turnId, messageId);
      if (request !== undefined) store.replay({ idempotencyKey: `mate-send:${session.id}:${request}`, actor: who.name, at: now }, "mate-send", () => ({ digest, turn: turnId }));
    }
    return { ok: true as const, turnId, messageId, generation: started.generation };
  });
  if (!admitted.ok) {
    if (admitted.reason === "superseded" && handoff !== undefined) {
      handoffSettled = true;
      return { ok: false, turn: handoff.fromTurn, failed: "superseded", message: LEAD_FAILURE_COPY.stopped, unknownSpend: false };
    }
    return refuse(admitted.reason === "superseded" ? "concurrent" : admitted.reason);
  }
  if (handoff !== undefined) {
    handoffCommitted = true;
    handoffSettled = true;
  }
  if ("replayed" in admitted) return { ok: true, replayed: true, turn: admitted.turnId };
  // Idle turns bind console attachments inside `onAdmitted` once `messageId` exists: refresh DATA handles from
  // `pending.<n>` to `<messageId>.<n>` so `get_attachment` resolves them cleanly during the turn.
  if (handoff === undefined && input.queuedMessageId === undefined && input.attachments !== undefined) {
    const bound = turnAttachments(store, input.attachments, admitted.messageId);
    if (bound.entries.length > 0) {
      activeAttachmentFiles = bound.entries;
      const boundData = attachmentDataSection(bound.entries, text => redactForLead(text, view));
      if (boundData !== null) document = `${contextDocument}\n\n${boundData}`;
    }
  }
  const turnId = admitted.turnId;
  const started = { generation: admitted.generation };
  const turnStartedAt = handoff?.startedAtMs ?? now.getTime();
  // Defer telemetry until the reply promise and its callers have settled, including quick-to-main handoffs.
  const pendingLedger: LeadStepInput[] = [];
  const flushStepLedger = (): void => {
    if (pendingLedger.length === 0) return;
    setImmediate(() => {
      try {
        briefly(store, () => {
          const state = store.getLeadTurn(turnId)?.state;
          if (state !== "answered" && state !== "failed") return;
          for (const entry of pendingLedger.splice(0)) {
            const recorded = recordLeadStepBestEffort(store, entry);
            if (!recorded.ok && recorded.busy) break;
          }
        }, 0);
      } catch (error) {
        try { console.warn(`lead-cache: skipped telemetry for reply ${turnId}: ${String(error)}`); } catch { /* logging never throws */ }
      }
    });
  };
  let liveSubSession: SubscriptionLeadSession | null = null;
  const closeLiveSubSession = async (): Promise<void> => {
    const active = liveSubSession;
    liveSubSession = null;
    if (active !== null) {
      try { await active.close(); } catch { /* ignore teardown error */ }
    }
  };
  try {
  const progress = (event: LeadProgress): void => { try { input.onProgress?.(event); } catch { /* a watcher never breaks the turn */ } };
  progress({ kind: "started", turn: turnId });
  /** Text that looked like a secret was held back: every preview closes, once (responsive-chat.md §2.1). */
  let blockedSaid = false;
  const blockPreview = (): void => { if (!blockedSaid) { blockedSaid = true; progress({ kind: "blocked", turn: turnId }); } };

  let proposals = 0;
  const finished: LeadLiveTool[] = [];
  // Keep the audit summary separate from the display labels. Never save
  // arguments, tool output, error text or provisional words as steps.
  const withDetails = (summary: string) => [...(input.automatic ? [automaticTitle(input.updateTasks?.length)] : []), summary, ...groupedCalls([finished])[0]!.map(call =>
    call.state === "failed" ? `${call.label} (failed)` : call.label)].join("\n");
  let reads = 0;
  let steps = 0;
  const readDecisions = new Map<number, number>();
  const readResults = new Map<number, { step: number; snapshot: ReviewSnapshot }>();
  /** The turn's one question to its owner: shown with the reply only once the turn answers; a failed turn drops it. */
  const ask = (question: string, options: readonly string[]): boolean => store.recordLeadAsk({ turn: turnId, thread: thread.id, question, options }, clock());
  let tokensIn = 0;
  // What its requests read from the provider's cache; known only while every request reported it.
  let cacheRead = 0, cacheKnown = true;
  let tokensOut = 0;
  let settled = 0;
  const draft = (kind: LeadProposalKind, payload: Record<string, unknown>): number | null => {
    if (proposals >= LEAD_MAX_PROPOSALS_PER_TURN) return null;
    proposals++;
    return store.draftLeadProposal({ thread: thread.id, turn: turnId, kind, payload, ceilingDigest: who.ceilingDigest }, clock());
  };
  /** The screenshots a tool selected, kept under THIS turn: a failed turn deletes them with its drafts; a channel plans sends only from an answered turn. */
  const selectEvidence = (rows: readonly Omit<LeadTurnEvidence, "turn" | "ordinal" | "createdAt">[]): readonly number[] => {
    store.recordLeadTurnEvidence(turnId, rows, RESULT_IMAGES_PER_TURN_CAP, clock());
    if (store.getLeadTurn(turnId)?.state !== "running") return [];
    return store.listLeadTurnEvidence(turnId).map(one => one.artifact);
  };

  /** The turn ends failed: its drafts are deleted, its cost settled — the whole reservation when any of it is unknown. */
  const fail = (failed: LeadFailure, message: string, unknownSpend: boolean, failureDetail: LeadFailureDetail | null = null): LeadTurnOutcome => {
    now = clock();
    store.finalizeLeadTurn(turnId, started.generation, { state: "failed", settledMicrousd: settled, unknownSpend, tokensIn, tokensOut, failureReason: failed, failureDetail }, now);
    store.dropLeadAsk(turnId);
    return { ok: false, turn: turnId, failed, message, unknownSpend };
  };
  /** The turn stopped at its deadline: the notice is saved in the thread with whatever its completed tool calls proposed, in
   * the same write that ends the turn, so a refresh, another device or a restart shows the same outcome. */
  const timedOut = (unknownSpend: boolean, failureDetail: LeadFailureDetail | null = null): LeadTurnOutcome => {
    now = clock();
    const message = leadTimeoutNotice(proposals > 0, unknownSpend);
    const saved = store.finalizeLeadTurn(turnId, started.generation, { state: "failed", settledMicrousd: settled, unknownSpend, tokensIn, tokensOut, failureReason: "timeout", failureDetail, keepProposals: true, ...(!input.updateTasks?.length || proposals || unknownSpend ? { message: { text: message, activity: withDetails(activitySummary(reads, proposals, steps)) } } : {}) }, now);
    store.dropLeadAsk(turnId);
    if (!saved) return { ok: false, turn: turnId, failed: "superseded", message: LEAD_FAILURE_COPY.stopped, unknownSpend: false };
    return { ok: false, turn: turnId, failed: "timeout", message, unknownSpend, saved: true };
  };
  const deadlineLeft = (): number => TURN_WALL_CLOCK_MS - (clock().getTime() - turnStartedAt);
  /** The channel's standing, bounded by the turn's deadline: a lookup that never answers cannot hold the turn open. */
  const revalidated = async (): Promise<{ ok: true } | { ok: false; reason: LeadChannelProblem } | typeof LATE> =>
    input.revalidate === undefined ? { ok: true } : settleBy(input.revalidate(), deadlineLeft() + LEAD_ABORT_GRACE_MS);
  /** The turn's own row, re-read: still running under our generation, or someone ended it under us. */
  const stillOurs = (): boolean => {
    const row = store.getLeadTurn(turnId);
    return row !== null && row.state === "running" && row.generation === started.generation;
  };
  // The channel lookup can await external state. Re-read all local authority
  // AFTER it resolves, immediately before sending context or using a tool.
  const guard = (channel: { ok: true } | { ok: false; reason: LeadChannelProblem } | typeof LATE): LeadTurnOutcome | null => {
    if (!stillOurs()) return { ok: false, turn: turnId, failed: "superseded", message: LEAD_FAILURE_COPY.stopped, unknownSpend: false };
    if (channel === LATE) return timedOut(false);
    if (!channel.ok) return fail("revoked", LEAD_CHANNEL_COPY[channel.reason] ?? LEAD_CHANNEL_COPY["access-changed"], false);
    const standing = reproveApprover(store, who);
    const liveSession = store.getLeadSession(session.id);
    const liveThread = store.getLeadThread(thread.id);
    if (!standing.ok || liveSession === null || liveSession.endedAt !== null || liveThread === null || liveThread.closedAt !== null) {
      return fail("revoked", LEAD_FAILURE_COPY.ended, false);
    }
    return null;
  };

  let reply: string | null = null;
  let stoppedAtCap = false;
  let lastText = "";
  /** A page shown this turn (show_control): a reply may say it links one. */
  let shownControl = false;
  /** The turn's one repair step for a reply that claims an attachment it does not carry. */
  let repaired = false;
  /** The turn's one shorten step for a reply over its channel's message limit (LEAD_REPLY_LIMITS); still over, it is split. */
  let shortened = false;
  /** Why the next step runs, when it re-asks about the reply itself (repair or shorten): the live status says so. */
  let nextReason: "repair" | "shorten" | undefined;
  const replyLimit = input.channel === undefined ? null : LEAD_REPLY_LIMITS[input.channel];
  const unbacked = (text: string): string | null => {
    const claim = deliverableClaim(text);
    if (claim === null || shownControl || replyCarriesDeliverable(text) || store.listLeadTurnEvidence(turnId).length > 0) return null;
    return claim;
  };
  let lastAdvertisedPrefix: string | null = null;
  let subSessionFallenBack = false;
  const subSessionToolsSent = new Set<string>(
    (isQuick ? LEAD_TOOL_SCHEMAS.filter(one => quickAdvertises(one.name)) : LEAD_TOOL_SCHEMAS.filter(one => LEAD_CORE_TOOLS.has(one.name))).map(one => one.name),
  );
  let pendingSubToolResults: { callId: string; name: string; result: string }[] = [];
  let pendingSubOperatorFollowUp: string | undefined;
  let pendingSubDataDelta: string | null = null;
  while (steps < maxSteps) {
    const blocked = guard(await revalidated());
    if (blocked !== null) return blocked;
    now = clock();
    const remainingMs = TURN_WALL_CLOCK_MS - (now.getTime() - turnStartedAt);
    if (remainingMs <= 0) return timedOut(false);
    // Tools available to execute in this step: core tools plus any tools `find_tools` found in earlier steps.
    // Model and effort (`stepModel`, `replyEffort`) are fixed for the whole reply before step 1.
    const activeTools = isQuick ? LEAD_TOOL_SCHEMAS.filter(one => quickAdvertises(one.name)) : advertisedTools();
    // On supported direct Anthropic models, the wire `tools` array stays fixed (every Lead tool declared up front with
    // `defer_loading` on non-core ones) and newly found tools are offered via `tool_addition` system messages.
    const wireTools = useDeferredToolAdditions ? allToolsOrdered : activeTools;
    const coreToolsCount = isQuick ? wireTools.length : wireTools.filter(one => LEAD_CORE_TOOLS.has(one.name)).length;
    const advertisedNames = new Set(activeTools.map(one => one.name));
    // Fallback path (models without `tool_addition` support): `find_tools` expands `tools[]` mid-reply, so drop earlier
    // signed thinking blocks bound to the old tools prefix. Supported models keep `tools[]` fixed and never strip thinking.
    if (!useDeferredToolAdditions) {
      const advertisedPrefix = `${stepModel}\0${wireTools.map(one => one.name).join(",")}`;
      if (lastAdvertisedPrefix !== null && advertisedPrefix !== lastAdvertisedPrefix) {
        stripAssistantThinking(history);
      }
      lastAdvertisedPrefix = advertisedPrefix;
    }
    const elapsedMs = Math.max(0, now.getTime() - turnStartedAt);
    const remainingBudgetUsd = direct && startingRemainingMicrousd !== null
      ? Math.max(0, startingRemainingMicrousd - settled) / 1_000_000
      : undefined;
    const stepBudget = leadStepBudget({
      step: steps + 1,
      maxSteps,
      elapsedMs,
      remainingMs,
      ...(remainingBudgetUsd === undefined ? {} : { remainingBudgetUsd }),
      localTime: localTimeOf(now, contextData.you.timeZone),
    });
    // Direct API: pin this step's live status stamp onto the trailing history entry so later steps replay every
    // earlier message byte-identically (preserving Anthropic thinking replay and prompt cache prefixes).
    const directStamped = direct ? attachLeadStepBudget(history, stepBudget) : false;
    const newToolsForSession = !direct ? wireTools.filter(one => !subSessionToolsSent.has(one.name)) : [];
    const stepFollowUp: SubscriptionFollowUpInput | undefined = !direct && steps > 0
      ? {
          toolResults: pendingSubToolResults,
          ...(pendingSubOperatorFollowUp === undefined ? {} : { operatorFollowUp: pendingSubOperatorFollowUp }),
          ...(pendingSubDataDelta === null ? {} : { dataDelta: pendingSubDataDelta }),
          ...(newToolsForSession.length === 0 ? {} : { newTools: newToolsForSession }),
          stepBudget,
        }
      : undefined;
    // Scan decoded text (including multiline DATA fields, attachments, thinking blocks, tool args, and decoded tool
    // results) BEFORE JSON serialization so `\n`/`\t` JSON escapes cannot mask word boundaries in `scanForSecrets`,
    // while keeping signed thinking blocks untouched when clean.
    if (hasSecretInData() || (standingDirections !== "" && scanForSecrets(standingDirections).length > 0) || hasSecretInHistory(history)) {
      return fail("secret-refused", LEAD_FAILURE_COPY.secretRead, false);
    }
    const directFallbackBudget = directStamped ? undefined : stepBudget;
    const request = direct ? composeDirect(input.key as string, wireTools, true, directFallbackBudget) : composeSubscription(wireTools, coreToolsCount, stepBudget);
    const stepEffort = direct ? (request as { effortSent: LeadEffort | null }).effortSent : replyEffort;
    // Tool results join the outbound body: scanned again before every dispatch (text-only so base64 image pixels never false-positive).
    const outboundForScan = direct ? composeDirect(input.key as string, wireTools, false, directFallbackBudget).body : (request as string);
    const outbound = typeof request === "string" ? request : request.body;
    if (scanForSecrets(outboundForScan).length > 0) {
      return fail("secret-refused", LEAD_FAILURE_COPY.secretRead, false);
    }
    if (stepFollowUp !== undefined && scanForSecrets(composeSubscriptionFollowUpMessage(stepFollowUp)).length > 0) {
      return fail("secret-refused", LEAD_FAILURE_COPY.secretRead, false);
    }
    const step = store.openLeadStep(
      { leadTurn: turnId, generation: started.generation, approver: who.name, credentialKey, provider: config.provider, model: stepModel, deadlineMs: remainingMs + 10_000 },
      now,
    );
    if (!step.ok) {
      if (step.reason === "latched") return fail("latched", LEAD_FAILURE_COPY.paused, false);
      return { ok: false, turn: turnId, failed: "superseded", message: LEAD_FAILURE_COPY.stopped, unknownSpend: false };
    }
    const stepStarted = store.startChatTurn(step.id, now);
    if (!stepStarted.ok) return fail("provider-error", LEAD_FAILURE_COPY.notStarted, false);
    steps++;
    progress({ kind: "step", turn: turnId, step: steps, ...(nextReason === undefined ? {} : { reason: nextReason }) });
    nextReason = undefined;
    const stepStartedAt = now;
    const stepStartWallMs = Date.now();
    const prefixSha = leadPrefixSha({
      contract: LEAD_CONTRACT,
      // Subscription static system prefix carries core tools only; found tools ride in userMessage/follow-ups.
      tools: !direct && coreToolsCount < wireTools.length ? wireTools.slice(0, coreToolsCount) : wireTools,
      directions: standingDirections,
      ...(useDeferredToolAdditions ? { deferredTools: deferredToolNames } : {}),
    });
    const queueStepLedger = (answer: LeadProviderAnswer | null): void => {
      const clockElapsed = now.getTime() - stepStartedAt.getTime();
      const stepMs = clockElapsed > 0 ? clockElapsed : Math.max(0, Date.now() - stepStartWallMs);
      const modelName = stepModel === "default" ? (answer?.modelReported ?? stepModel) : stepModel;
      if (answer === null) {
        pendingLedger.push({
          replyId: turnId,
          step: steps,
          path: replyPlan.path,
          provider: config.provider,
          model: modelName,
          effort: stepEffort,
          cacheRead: null,
          cacheWrite: null,
          uncachedIn: null,
          output: null,
          ttl: null,
          prefixSha,
          startedAt: stepStartedAt,
          ms: stepMs,
        });
        return;
      }
      const hasAnyUsage = answer.usageReported === false
        ? false
        : answer.usageReported === true
          || direct
          || answer.cacheReadTokens !== undefined
          || answer.cacheWriteTokens !== undefined
          || answer.tokensIn > 0
          || answer.tokensOut > 0;
      const cacheRead = hasAnyUsage ? (answer.cacheReadTokens ?? null) : null;
      const cacheWrite = hasAnyUsage ? (answer.cacheWriteTokens ?? null) : null;
      const uncachedIn = !hasAnyUsage
        ? null
        : answer.uncachedInputTokens !== undefined
          ? answer.uncachedInputTokens
          : Math.max(0, answer.tokensIn - (answer.cacheReadTokens ?? 0) - (answer.cacheWriteTokens ?? 0));
      const output = hasAnyUsage ? answer.tokensOut : null;
      const ttl: LeadCacheTtl | null = answer.cacheTtl ?? (direct && anthropicCached ? "5m" : null);
      pendingLedger.push({
        replyId: turnId,
        step: steps,
        path: replyPlan.path,
        provider: config.provider,
        model: modelName,
        effort: stepEffort,
        cacheRead,
        cacheWrite,
        uncachedIn,
        output,
        ttl,
        prefixSha,
        startedAt: stepStartedAt,
        ms: stepMs,
      });
    };
    const requestBytes = Buffer.byteLength(outbound, "utf8");
    let result: Awaited<ReturnType<typeof performLeadRequest>> | { ok: false; problem: string; quiet?: boolean };
    // The turn owns its deadline (lead-stall, release check 2438): at the deadline the request is aborted, which ends a
    // harness's whole process group, and a provider that still has not settled LEAD_ABORT_GRACE_MS later is left behind.
    // Whatever it says after that is never read; the turn has already ended with its notice.
    const controller = new AbortController();
    const abortAt = setTimeout(() => controller.abort(), remainingMs);
    const settle = (work: Promise<typeof result>): Promise<typeof result> => settleBy(work, remainingMs + LEAD_ABORT_GRACE_MS)
      // A harness that ended at the deadline still says whether it had written anything (recorded, never shown).
      .then(value => value === LATE ? { ok: false as const, problem: "timeout" } : controller.signal.aborted
        ? { ok: false as const, problem: "timeout", ...(!value.ok && "quiet" in value && typeof value.quiet === "boolean" ? { quiet: value.quiet } : {}) } : value)
      .finally(() => clearTimeout(abortAt));
    let keyFreeGemini = false;
    if (direct) {
      result = await settle(performLeadRequest(request as { url: string; headers: Record<string, string>; body: string; maxOutputTokens?: number }, directProvider, controller.signal, fetcher)
        .catch(() => ({ ok: false as const, problem: "network" })));
    } else {
      const subRequest: SubscriptionLeadRequest = {
        ...(subscriptionProvider === "gemini-subscription" ? { onKeyFreeGeminiDispatch: () => {
          keyFreeGemini = store.recordGeminiDispatch(step.id, stepStarted.generation);
          return keyFreeGemini;
        } } : {}),
        provider: subscriptionProvider as SubscriptionChatProviderId,
        model: stepModel,
        system: LEAD_CONTRACT,
        ...(standingDirections === "" ? {} : { standingDirections }),
        dataDocument: document,
        history,
        tools: wireTools,
        coreToolsCount,
        effort: replyEffort ?? "medium",
        stepBudget,
        timeoutMs: remainingMs,
        signal: controller.signal,
        ...(turnImages === undefined ? {} : { images: turnImages }),
        // The reply as it is written; text that looks like a secret is
        // never shown (the finished reply is scanned again before saving).
        ...(input.onProgress === undefined ? {} : { onText: (text: string) => { if (controller.signal.aborted) return; if (scanForSecrets(text).length === 0) progress({ kind: "text", turn: turnId, step: steps, text }); else blockPreview(); } }),
      };
      const useLiveSession = !subSessionFallenBack && (input.subscriptionSessionFactory !== undefined || input.subscriptionRunner === undefined);
      if (useLiveSession && liveSubSession === null) {
        const makeSession = input.subscriptionSessionFactory ?? createSubscriptionLeadSession;
        liveSubSession = makeSession({
          provider: subscriptionProvider as SubscriptionChatProviderId,
          model: stepModel,
          system: LEAD_CONTRACT,
          ...(standingDirections === "" ? {} : { standingDirections }),
          coreTools: wireTools.slice(0, coreToolsCount),
          ...(isQuick ? {} : { allSessionTools: LEAD_TOOL_SCHEMAS }),
          effort: replyEffort ?? "medium",
          streamingText: input.onProgress !== undefined,
        });
      }
      const runSubStep = async (): Promise<typeof result> => {
        if (liveSubSession !== null && !subSessionFallenBack) {
          const liveResult = await liveSubSession
            .step({ stepNumber: steps, request: subRequest, ...(stepFollowUp === undefined ? {} : { followUp: stepFollowUp }) })
            .catch(() => ({ ok: false as const, problem: "session-crashed", fallbackEligible: true }));
          if (!liveResult.ok && "fallbackEligible" in liveResult && liveResult.fallbackEligible === true && !controller.signal.aborted) {
            // Mid-reply crash: tear down the broken live session and fall back cleanly to today's per-step path
            // for this step and any remaining steps of this reply.
            subSessionFallenBack = true;
            await closeLiveSubSession();
            const fallbackRunner = input.subscriptionRunner ?? performSubscriptionLeadRequest;
            return await fallbackRunner(subRequest).catch(() => ({ ok: false as const, problem: "provider-error" }));
          }
          return liveResult;
        }
        const runner = input.subscriptionRunner ?? performSubscriptionLeadRequest;
        return await runner(subRequest).catch(() => ({ ok: false as const, problem: "provider-error" }));
      };
      result = await settle(runSubStep());
      if (result.ok) {
        for (const t of newToolsForSession) subSessionToolsSent.add(t.name);
        pendingSubToolResults = [];
        pendingSubOperatorFollowUp = undefined;
        pendingSubDataDelta = null;
      }
    }
    now = clock();
    const finishStep = (outcome: Parameters<Store["finalizeChatTurn"]>[2]): boolean => store.finalizeChatTurn(step.id, stepStarted.generation, outcome, now);
    if (!result.ok) {
      if (!direct) {
        // The exact cause, saved (v158): what a later reader shows, and what the next timeout diagnosis reads.
        const quiet = "quiet" in result ? result.quiet : undefined;
        const detail: LeadFailureDetail | null = result.problem === "timeout" ? (quiet === true ? "timeout-silent" : quiet === false ? "timeout-output" : null)
          : result.problem === "not-found" ? "not-installed" : result.problem === "malformed-reply" ? null : "sign-in";
        const unknown = result.problem === "timeout" && subscriptionProvider === "gemini-subscription" && !keyFreeGemini;
        finishStep({ state: "failed", failureReason: result.problem === "timeout" ? "timeout" : result.problem === "malformed-reply" ? "malformed-reply" : "provider-error", settledMicrousd: unknown ? null : 0, unknownSpend: unknown, failureDetail: detail });
        queueStepLedger(null);
        const message =
          result.problem === "not-found"
            ? LEAD_FAILURE_COPY.notInstalled
            : result.problem === "timeout"
              ? LEAD_FAILURE_COPY.tooLong
              : result.problem === "malformed-reply"
                ? LEAD_FAILURE_COPY.unreadable
                : LEAD_FAILURE_COPY.signIn;
        if (result.problem === "timeout") return timedOut(unknown, detail);
        return fail(result.problem === "malformed-reply" ? "malformed-reply" : "provider-error", message, false, detail);
      }
      if (result.problem.startsWith("status-")) {
        // The provider ANSWERED with an error: nothing billed for this step.
        finishStep({ state: "failed", failureReason: "provider-error", settledMicrousd: 0, failureDetail: "refused" });
        queueStepLedger(null);
        return fail("provider-error", LEAD_FAILURE_COPY.refused, false, "refused");
      }
      if (result.problem === "timeout") {
        finishStep({ state: "failed", failureReason: "timeout", settledMicrousd: null, unknownSpend: true });
        queueStepLedger(null);
        return timedOut(true);
      }
      if (result.problem === "network") {
        finishStep({ state: "failed", failureReason: "provider-error", settledMicrousd: null, unknownSpend: true, failureDetail: "lost" });
        queueStepLedger(null);
        return fail("provider-error", LEAD_FAILURE_COPY.lostUnknownCost, true, "lost");
      }
      finishStep({ state: "failed", failureReason: "malformed-reply", settledMicrousd: null, unknownSpend: true });
      queueStepLedger(null);
      return fail("malformed-reply", LEAD_FAILURE_COPY.unreadableUnknownCost, true);
    }
    const answer = result.answer;
    // The streamed reply's finished text, once, secret-checked whole: only now may its last word show live.
    if (!direct && input.onProgress !== undefined && !controller.signal.aborted && answer.text !== "" && answer.stopReason !== "refusal" && answer.stopReason !== "max_tokens") {
      if (scanForSecrets(answer.text).length === 0) progress({ kind: "text", turn: turnId, step: steps, text: answer.text, final: true });
      else blockPreview();
    }
    // Usage that cannot be true — more input tokens than bytes sent — is a
    // malformed reply with unknown cost, never a number to settle by.
    if (direct && answer.tokensIn > requestBytes) {
      finishStep({ state: "failed", failureReason: "malformed-reply", settledMicrousd: null, unknownSpend: true });
      queueStepLedger(answer);
      return fail("malformed-reply", LEAD_FAILURE_COPY.unreadableUnknownCost, true);
    }
    // The pinned math, or the provider's own reported charge when HIGHER.
    const stepSettled = direct
      ? Math.max(settleWithCache(price as NonNullable<typeof price>, answer, config.model), answer.reportedCostMicrousd ?? 0)
      : 0;
    // The reservation is the bound: a step whose reported usage would settle past what this reply reserved (the
    // estimate counts a token per three bytes; a provider may report more) ends the turn with its cost unknown, which
    // settles the whole reservation and pauses chat until the cost is confirmed — never a debit past the reservation
    // or the session's ceiling.
    if (direct && settled + stepSettled > reserved) {
      finishStep({ state: "failed", failureReason: "over-budget", settledMicrousd: null, unknownSpend: true });
      queueStepLedger(answer);
      return fail("over-reservation", LEAD_FAILURE_COPY.overReserved, true);
    }
    if (answer.stopReason === "refusal" || answer.stopReason === "max_tokens") {
      finishStep({
        state: "failed",
        failureReason: answer.stopReason === "max_tokens" ? "over-cap" : "provider-error",
        ...(answer.stopReason === "refusal" ? { failureDetail: "refused" as const } : {}),
        tokensIn: answer.tokensIn,
        tokensOut: answer.tokensOut,
        settledMicrousd: stepSettled,
        cacheReadTokens: answer.cacheReadTokens ?? null,
        cacheWriteTokens: answer.cacheWriteTokens ?? null,
        modelReported: answer.modelReported ?? null,
        providerTurns: answer.providerTurns ?? null,
        reportedCostUsd: answer.reportedCostUsd ?? null,
        billingReported: answer.billingReported ?? null,
      });
      queueStepLedger(answer);
      tokensIn += answer.tokensIn;
      tokensOut += answer.tokensOut;
      settled += stepSettled;
      return answer.stopReason === "refusal"
        ? fail("refusal", LEAD_FAILURE_COPY.declined, false)
        : fail("max-tokens", LEAD_FAILURE_COPY.cutOff, false);
    }
    finishStep({ state: "answered", tokensIn: answer.tokensIn, tokensOut: answer.tokensOut, settledMicrousd: stepSettled, replyBytes: Buffer.byteLength(answer.text, "utf8"),
      cacheReadTokens: answer.cacheReadTokens ?? null, cacheWriteTokens: answer.cacheWriteTokens ?? null,
      // v140: what the provider itself reported for this request (absent: unreported, kept NULL).
      modelReported: answer.modelReported ?? null, providerTurns: answer.providerTurns ?? null, reportedCostUsd: answer.reportedCostUsd ?? null,
      billingReported: answer.billingReported ?? null,
      // v158: the tools this step asked for, names only (responsive-chat.md §7.2), so the next latency call is data-driven.
      tools: answer.calls.map(one => one.name) });
    queueStepLedger(answer);
    tokensIn += answer.tokensIn;
    tokensOut += answer.tokensOut;
    if (answer.cacheReadTokens === undefined) cacheKnown = false; else cacheRead += answer.cacheReadTokens;
    settled += stepSettled;
    lastText = answer.text;

    // After the wait (finding 5): the row may have been failed under us by
    // a revocation or the sweep — then nothing the model said runs; and the
    // approver must still stand before any tool runs as them.
    const changed = guard(await revalidated());
    if (changed !== null) return changed;

    // A quick step that asked for more than a read: discard its calls unrun and hand off atomically to the main model.
    // Quick stays `running` until main durably takes over in one SQLite transaction (never "answered" with no answer).
    if (isQuick && quickStepEscalates(answer.calls)) {
      await closeLiveSubSession();
      return await runLeadTurnOnce(input, {
        fromTurn: turnId,
        fromGeneration: started.generation,
        fromSettledMicrousd: settled,
        fromReservedMicrousd: reserved,
        fromTokensIn: tokensIn,
        fromTokensOut: tokensOut,
        operatorMessageId: admitted.messageId,
        startedAtMs: turnStartedAt,
      });
    }

    const assistantEntry = (calls: typeof answer.calls): LeadHistoryMessage => ({
      role: "assistant",
      text: answer.text,
      calls,
      ...(answer.thinking === undefined ? {} : { thinking: answer.thinking }),
      ...(answer.assistantBlocks === undefined ? {} : { blocks: answer.assistantBlocks }),
    });
    if (answer.calls.length === 0) {
      if (answer.text.trim() === "") return fail("malformed-reply", LEAD_FAILURE_COPY.empty, false);
      // "Here's the screenshot" with nothing attached or linked: one repair step to attach it or drop the claim; never the claim alone.
      const claim = unbacked(answer.text);
      if (claim !== null && !repaired && steps < maxSteps) {
        repaired = true;
        nextReason = "repair";
        const repairPrompt = deliverableRepair(claim);
        history.push(assistantEntry([]));
        history.push({ role: "operator", text: repairPrompt });
        pendingSubToolResults = [];
        pendingSubOperatorFollowUp = repairPrompt;
        pendingSubDataDelta = null;
        continue;
      }
      const candidate = claim === null ? answer.text : dropDeliverableClaims(answer.text);
      if (replyLimit !== null && candidate.length > replyLimit && !shortened && steps < maxSteps) {
        shortened = true;
        nextReason = "shorten";
        const shortenPrompt = shortenAsk([{ field: "Your reply", limit: replyLimit, length: candidate.length }]);
        history.push(assistantEntry([]));
        history.push({ role: "operator", text: shortenPrompt });
        pendingSubToolResults = [];
        pendingSubOperatorFollowUp = shortenPrompt;
        pendingSubDataDelta = null;
        continue;
      }
      reply = candidate;
      break;
    }
    if (answer.calls.length > LEAD_MAX_CALLS_PER_STEP) return fail("malformed-reply", LEAD_FAILURE_COPY.unusable, false);
    for (const call of answer.calls) {
      if (!isLeadTool(call.name)) return fail("malformed-reply", LEAD_FAILURE_COPY.unusable, false);
    }
    history.push(assistantEntry(answer.calls));
    const foundBeforeStep = useDeferredToolAdditions ? new Set(findTools.found) : null;
    for (const [index, call] of answer.calls.entries()) {
      if (index > 0) {
        const changed = guard(await revalidated());
        if (changed !== null) return changed;
      }
      // Position within this turn is unique even if a provider reuses call ids.
      const progressId = `${turnId}:${steps}:${index}`;
      let label = leadToolLabel(call.name);
      if (advertisedNames.has(call.name) && (call.name === "get_project_context" || call.name === "get_code_map")) {
        const repo = repoPathOf(who, call.args["repo"]);
        if (repo !== null && store.accountCanAccess(who.name, repo)) {
          const project = store.listProjects().find(one => one.path === repo)?.name;
          if (project && !/[\\/]/.test(project) && scanForSecrets(project).length === 0) {
            const name = projectLabelForLead(project, who.repos.indexOf(repo), view.names);
            if (scanForSecrets(name).length === 0) label = `Reading ${name}`;
          }
        }
      }
      progress({ kind: "tool", turn: turnId, step: steps, id: progressId, label });
      // A registered tool this request did not advertise is refused before it is read or run (the only production
      // caller of executeLeadTool): the model learns the road (find_tools, then the next step) and the reply goes on.
      const toolContext = (): LeadToolContext => ({ store, who, now: clock(), draft, selectEvidence, ...(input.replyImage === undefined ? {} : { replyImage: input.replyImage }), step: steps, readDecisions, readResults, ask, findTools, ...(input.integrations === undefined ? {} : { integrations: input.integrations }), thread: thread.id, turn: turnId, operatorMessage: message === LEAD_FOLLOW_MESSAGE ? null : message, ...(promiseChannelOfTurn(input.channel) === undefined ? {} : { channel: promiseChannelOfTurn(input.channel)! }), ...(input.evidenceRoot === undefined ? {} : { evidenceRoot: input.evidenceRoot }), ...(input.attachments === undefined ? {} : { attachments: input.attachments }), ...(input.mediaDelivery === undefined ? {} : { mediaDelivery: input.mediaDelivery }), ...(input.view === undefined ? {} : { view: input.view }), ...(input.directChatStop === undefined ? {} : { directChatStop: input.directChatStop }), ...(input.directChatDiff === undefined ? {} : { directChatDiff: input.directChatDiff }), ...(input.publishDirectChat === undefined ? {} : { publishDirectChat: input.publishDirectChat }), ...(input.sharedBrowser === undefined ? {} : { sharedBrowser: input.sharedBrowser }) });
      // propose_start (docs/plans/one-step-chat.md C3), after the advertisement gate: its input is validated first (so
      // invalid input never reaches the classifier), then Toolroll prepares this call's own preview in this turn (up to
      // the classifier's budget), then the person's standing and the thread are re-proved after that wait, and only then
      // does the tool run, with the preview in this call's own context. The model's arguments never name it.
      let startPrepared: FastPreview | undefined;
      if (call.name === "propose_start" && advertisedNames.has(call.name)) {
        const checked = startInputOf(toolContext(), call.args);
        if (checked.ok) {
          startPrepared = await prepareChatStart(store, { actor: who.name, repo: checked.input.repo, title: checked.input.title, turn: turnId }, clock());
          const changed = guard(await revalidated());
          if (changed !== null) return changed;
        }
      }
      let pluginInstallAction: Awaited<ReturnType<typeof preparePluginInstallAction>> | undefined;
      let pluginInstallError: string | undefined;
      if (advertisedNames.has(call.name) && call.name === "propose_action" && call.args["operation"] === "plugin_install") {
        try {
          const ctx = toolContext();
          const rawRepo = call.args["repo"];
          const repo = repoPathOf(ctx.who, rawRepo);
          if (repo === null) throw Error("Choose a project from list_repos.");
          const input: Record<string, unknown> = { ...call.args, repo }; delete input["operation"];
          pluginInstallAction = await preparePluginInstallAction(ctx.store, ctx.who, input, ctx.evidenceRoot, ctx.now);
        } catch (error) { pluginInstallError = error instanceof Error ? error.message : "Could not read that plug-in."; }
      }
      if (pluginInstallAction || pluginInstallError) { const changed = guard(await revalidated()); if (changed !== null) return changed; }
      let sharedBrowserResult: LeadToolResult | undefined;
      if (call.name === "shared_browser" && advertisedNames.has(call.name) && input.sharedBrowser !== undefined) {
        const checked = sharedBrowserInputOf(toolContext(), call.args);
        if (checked.ok && (checked.input.action === "open" || checked.input.action === "screenshot")) {
          try {
            if (checked.input.action === "open") {
              const opened = await input.sharedBrowser.open({
                ...(checked.input.profile ? { profile: checked.input.profile } : {}),
                ...(checked.input.url ? { url: checked.input.url } : {}),
              });
              sharedBrowserResult = { ok: true, body: { action: "open", ...opened } };
            } else {
              const snap = await input.sharedBrowser.screenshot(checked.input.session);
              sharedBrowserResult = { ok: true, body: { action: "screenshot", ...snap } };
            }
          } catch (err) {
            sharedBrowserResult = { ok: false, message: err instanceof Error ? err.message : "Shared browser action failed." };
          }
          const changed = guard(await revalidated());
          if (changed !== null) return changed;
        }
      }
      const outcome = !advertisedNames.has(call.name)
        ? { ok: false as const, message: `${call.name} isn't available in this step. Call find_tools with what you want to do; tools it finds can be called from your next step.` }
        : executeLeadTool({ ...toolContext(), ...(pluginInstallAction ? { pluginInstallAction } : {}), ...(pluginInstallError ? { pluginInstallError } : {}), ...(startPrepared === undefined ? {} : { startPrepared }), ...(sharedBrowserResult === undefined ? {} : { sharedBrowserResult }) }, call.name, call.args, view);
      let toolPayload: unknown = outcome.ok ? outcome.body : { ok: false, message: outcome.message };
      if (
        outcome.ok
        && input.instantLocal !== undefined
        && teamRoomOf(store, thread.id) === null
        && typeof outcome.body === "object"
        && outcome.body !== null
        && typeof (outcome.body as Record<string, unknown>)["proposal"] === "number"
      ) {
        const proposalId = (outcome.body as Record<string, unknown>)["proposal"] as number;
        const applied = executeLocalInstantProposal(store, who, proposalId, clock(), input.instantLocal);
        if (applied.ok) {
          toolPayload = {
            ...(outcome.body as Record<string, unknown>),
            appliedImmediately: true,
            appliedSaid: applied.said,
            awaiting: "none — applied immediately",
            executed: true,
          };
        }
      }
      let displayOutcome: LeadToolOutcome = { state: "succeeded" };
      if (!outcome.ok) {
        const reason = leadToolFailureReason(call.name, outcome.message);
        displayOutcome = { state: "failed", reason: scanForSecrets(reason).length === 0
          ? reason : `That step didn't work (${leadToolLabel(call.name)}).` };
      }
      // Only a successful authorized read can name a task or a verified diff
      // path. The handler resolved and scrubbed these values, including suffix matches.
      if (outcome.ok && outcome.body && typeof outcome.body === "object") {
        const body = outcome.body as Record<string, unknown>;
        const detail = call.name === "get_task" ? body["title"] : call.name === "get_diff" ? body["file"] : null;
        if (typeof detail === "string" && detail.trim() && !/[\p{Cc}\p{Cf}]|\[(?:approver|digest|path|redacted)\]/iu.test(detail)
            && scanForSecrets(detail).length === 0 && (call.name !== "get_diff" || !/(^~|^[/\\]|^[a-z]:|(?:^|[/\\])\.\.(?:[/\\]|$))/i.test(detail))) {
          label = (call.name === "get_task" ? "Reading the task: " : "Reading ") + detail.trim().slice(0, 96);
        }
      }
      if (input.onProgress) finished.push({ id: progressId, label, ...displayOutcome });
      progress({ kind: "tool-result", turn: turnId, step: steps, id: progressId, label, outcome: displayOutcome });
      // A call refused because this request did not advertise it read nothing.
      if (READ_TOOLS.has(call.name) && advertisedNames.has(call.name)) reads++;
      if ((call.name === "show_control" || call.name === "show_card") && outcome.ok) shownControl = true;
      // Opt-in, local diagnostics for end-to-end runs: what the lead asked of each tool and what came back (its start), keys
      // blanked. Each line stays whole JSON so a run can assert on what a tool returned rather than on the model's words.
      if (envValue(process.env, "LEAD_TRACE") === "1" || envValue(process.env, "MATE_TRACE") === "1") { // MATE_TRACE: the name before D5
        const blanked = (_: string, value: unknown) => typeof value === "string" ? redactSecretAssignments(redactSecretLines(value, scanForSecrets(value))) : value;
        const args = JSON.stringify(call.args, blanked).slice(0, 1500);
        const result = JSON.stringify(outcome.ok ? outcome.body : null, blanked)?.slice(0, 2000) ?? null;
        process.stderr.write(`mate-trace ${JSON.stringify({ turn: turnId, step: steps, tool: call.name, args: args.length < 1500 ? call.args : args, ok: outcome.ok, ...(outcome.ok ? { result } : { message: outcome.message }) }, blanked)}\n`);
      }
      const resultJson = capped(toolPayload);
      history.push({ role: "tool", callId: call.id, name: call.name, result: resultJson });
      pendingSubToolResults.push({ callId: call.id, name: call.name, result: resultJson });
    }
    // After tools run, emit a deterministic DATA DELTA only when state actually changed since the last snapshot;
    // Step 1's full DATA stays byte-identical and unchanged steps append zero bytes.
    const freshSnapshot = buildContextSnapshot(clock(), admitted.messageId);
    const stepDelta = leadContextDelta(lastDeliveredContextData, freshSnapshot.data);
    if (stepDelta !== null) {
      if (hasSecretInDecodedValue(freshSnapshot.data) || scanForSecrets(stepDelta.document).length > 0) {
        return fail("secret-refused", LEAD_FAILURE_COPY.secretRead, false);
      }
      history.push({ role: "data_delta", document: stepDelta.document });
      lastDeliveredContextData = freshSnapshot.data;
      pendingSubDataDelta = stepDelta.document;
    }
    if (foundBeforeStep !== null) {
      const newlyFound = [...findTools.found]
        .filter(name => !foundBeforeStep.has(name) && deferredToolNames.has(name))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      if (newlyFound.length > 0) {
        history.push({ role: "tool_addition", tools: newlyFound });
      }
    }
  }
  if (reply === null) {
    stoppedAtCap = true;
    const last = lastText.trim() === "" || unbacked(lastText) === null ? lastText.trim() : dropDeliverableClaims(lastText);
    reply = `${last === "" ? "" : `${last}\n\n`}(I stopped here: this answer needed more steps than ${maxSteps < LEAD_MAX_STEPS ? "this conversation's remaining spending allows" : "one reply allows"}. Ask me to carry on.)`;
  }
  // Ruling 11: model text is scanned before it becomes durable.
  if (scanForSecrets(reply).length > 0) { blockPreview(); return fail("secret-refused", LEAD_FAILURE_COPY.secretReply, false); }

  now = clock();
  const routed = routeWords(route, quickModel, config.model);
  const activity = `${activitySummary(reads, proposals, steps, cacheKnown && tokensIn > 0 ? Math.min(1, cacheRead / tokensIn) : null)}${routed === null ? "" : ` · ${routed}`}`;
  // One write (finding 12): settle, debit, promote the drafts, append the assistant text.
  const finalized = store.finalizeLeadTurn(turnId, started.generation, { state: "answered", settledMicrousd: settled, tokensIn, tokensOut, message: { text: reply, activity: withDetails(activity) } }, now);
  if (!finalized) return { ok: false, turn: turnId, failed: "superseded", message: LEAD_FAILURE_COPY.stopped, unknownSpend: false };
  try {
    const leadScopeProject = thread.scope.kind === "project"
      ? thread.scope.key
      : thread.scope.kind === "task"
        ? (store.lookupRef(thread.scope.key)?.repo ?? null)
        : null;
    // No wait at a locked database: the reply never pays for advisory cleanup, and the expiry sweep catches up.
    briefly(store, () => autoResolveHarnessProblemsOnSuccess(store, {
      project: leadScopeProject,
      agentRole: "lead",
      currentStartedAt: new Date(turnStartedAt),
      now,
    }), 0);
  } catch {
    // Advisory cleanup never affects a finalized Lead reply.
  }
  if (sessionDataKey !== null && nextSessionDataState !== null) {
    setSessionDataState(store, sessionDataKey, nextSessionDataState);
  }
  return { ok: true, turn: turnId, reply, activity, proposals, steps, stoppedAtCap, settledMicrousd: settled };
  } finally {
    await closeLiveSubSession();
    flushStepLedger();
  }
  } catch (error) {
    if (handoff !== undefined && !handoffCommitted && !handoffSettled) {
      try { failHandoffQuick("provider-error", LEAD_FAILURE_COPY.refused); } catch { /* leave running for stale-turn sweep */ }
    }
    throw error;
  }
}
