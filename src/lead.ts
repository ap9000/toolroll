import { workflowTargetsOf } from "./agent-handoff.js";
import { LeadHeard } from "./lead-heard.js";
import { leadCrewTools } from "./crew/lead.js";
import { EVERYONE_NOTE } from "./crew/everyone.js";
import { chatSetting, replaceSuggestion } from "./workflow-chat-change.js";
import { needsWorkflow, planningReason, readSetup, signalsFor } from "./task-setup.js";
import { dynamicRequest, importedRequest } from "./contracts/workflow-draft.js";
import { pausedWorkflow } from "./workflow-draft.js";
import { jobOutside, knownOutside } from "./workflow-outside.js";
import type { WorkflowSource } from "./contracts/workflow-draft.js";
import { currentWorkflowDraft } from "./chat-actions.js";
import { chatMicrousd } from "./reported-usage.js";
import { crewChanges, type CrewFact } from "./lead-crew.js";
import { automaticTitle } from "./lead-display.js";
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
 * reservation (finding 1); usage that cannot be true is malformed, never a discount
 * (finding 8); and everything the model sees passed `leadView` (finding 9).
 */
import type { CommitmentChannel } from "./lead-commitments.js";
import type { Authority } from "./local-owner.js";
import type { TeamChatProviderResolver } from "./team-chat-authorization.js";
import { Buffer } from "node:buffer";
import { fence } from "./brief-fence.js";
import { programSender } from "./remote-run.js";
import { withActor } from "./actor.js";
import { PHONE_ORIGIN_GONE, phoneOriginStands } from "./companion/chat-origin.js";
import { createLeadDispatcher, prepareLeadCalls } from "./lead-dispatch.js";
import {
  markJoinedMessagesSent,
  notifyPhoneAnswersForTurn,
  readQueuedMessageContext,
  registerRunningLeadTurn,
  requeueUnsentJoinedMessages,
  stoppedPartsHistoryText,
  stoppedTurnHistoryText,
  takeJoinableMessages,
  unregisterRunningLeadTurn,
  type JoinableContext,
  type JoinedQueueMessage,
  type RunningTurnJoinMeta,
  programMessage, savedProgram,
} from "./lead-join.js";
import { logEvent } from "./log.js";
import { LEAD_FAILURE_COPY, leadFailureText } from "./lead-failure-copy.js";
import { createLeadWorkLog, type LeadWorkSeed } from "./lead-work.js";
import { readLeadWork, type LeadWorkPart } from "./lead-work-read.js";
import { groupedCalls, type LeadLiveTool, type LeadProgress } from "./lead-progress.js";
import { createHash } from "node:crypto";
import type { ChatConfig, DirectChatProviderId, LeadProposalKind, LeadSession, LeadThread, LeadTurnEvidence, Store, SubscriptionChatProviderId } from "./store.js";
import { writerFree } from "./loop-yield.js";
import { writeOrWait } from "./busy-retry.js";
import { briefly, isDatabaseBusy, AUTOMATIC_LEAD_WORK, LEAD_FOLLOW_MESSAGE, LEAD_JOIN_SENT_PREFIX, leadAskAwaitsAnswer, leadQuickAnswersOn, leadTimeoutNotice, resolveChatDailyTurns, setLeadTurnRoute } from "./store.js";
import type { LeadFailureDetail } from "./lead-latency-schema.js";
import { leadReplyPlan, quickAdvertises, quickLeadModel, quickStepEscalates, routeWords } from "./lead-route.js";
import { resolveLeadEffort } from "./lead-effort.js";
import { leadPrefixSha, recordLeadStepBestEffort, type LeadCacheTtl, type LeadStepInput } from "./lead-cache.js";
import { RESULT_IMAGES_PER_TURN_CAP } from "./chat-evidence.js";
import type { Integration } from "./integrations.js";
import type { VerifiedApprover } from "./principal.js";
import { isVerifiedApprover, reproveApprover } from "./principal.js";
import {
  LEAD_MAX_CALLS_PER_STEP,
  LEAD_MAX_STEPS,
  LEAD_THINKING_CAP_BYTES,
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
  leadAssistantEntry,
  LEAD_USE_TOOL, REFUSED_LEAD_TOOL,
  type DirectLeadEffort,
  type LeadHistoryMessage,
  type LeadImageAttachment,
  type LeadProviderAnswer,
  type LeadToolSchema,
} from "./converse.js";
import { scanForSecrets } from "./evidence.js";
import { LEAD_CONTRACT } from "./lead-contract.js";
import { livePin, reconcileStaleChatPricePin } from "./model-catalog.js";
import { renderStandingDirectionsPrompt } from "./standing-directions.js";
import { dynamicTool, LEAD_CORE_TOOLS, LEAD_MAX_PROPOSALS_PER_TURN, LEAD_TOOL_SCHEMAS, leadTaskIdentifier, leadViewContextFor, projectLabelForLead, redactForLead, type LeadToolContext } from "./lead-tools.js";
import {
  composeSubscriptionFollowUpMessage,
  composeSubscriptionLeadPrompt,
  createSubscriptionLeadSession,
  performSubscriptionLeadRequest,
  type SubscriptionFollowUpInput,
  type SubscriptionLeadRequest,
  type SubscriptionLeadRunner,
  type SubscriptionLeadSession,
  type SubscriptionLeadSessionFactory,
} from "./subscription-chat.js";
import { LEAD_REPLY_LIMITS, NO_LEAD_CONTEXT, leadContextData, leadContextDelta, localTimeOf, type ContextView, type LeadChannel } from './lead-context.js';
import { LEAD_CONTEXT_COUNTS, type LeadContextBundle } from './contracts/lead-context.js';
import type { ReadExecutor } from "./read-executor.js";
import { pageKey, providePages, outsideWorkReads, withWorkReads } from "./work-reads.js";
import { workspaceRevisionOf } from "./workspace-revision.js";
import { SNAPSHOT_MAX_AGE_MS } from "./work-snapshots.js";
import { autoResolveHarnessProblemsOnSuccess } from "./harness-problems.js";
import { formatLiveBudgetStatus } from "./agent-limits.js";
import { shortenAsk } from './text-limits.js';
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

const messageSender = (activity: unknown) => activity === "Automatic update" ? "Toolroll" : savedProgram(activity);

export type LeadAlone = {
  decision?: () => string;
  contract: string;
  /** Its DATA. Every value is checked for secrets before it is packed, and the packed text again. */
  data: (redact: (text: string) => string, show: (task: string) => string) => Record<string, unknown> | null;
  ask: string;
  tools: readonly LeadToolSchema[];
  /** Runs one call and says what the model reads back. */
  call: (turn: number, call: { name: string; args: Record<string, unknown> }, draft: (kind: LeadProposalKind, payload: Record<string, unknown>) => number | null) => { ok: true; body: unknown } | { ok: false; message: string };
};

export type LeadTurnInput = {
  sender?: string | null;
  automatic?: true;
  crewFacts?: readonly CrewFact[];
  metCommitment?: true;
  /** The tools of this reply, from its first step to its last: it is sent no others, finds none and loads none. Empty: it
   * can only say something. */
  only?: readonly string[];
  /** Everything the model is sent for one task's own step (lead-step.ts), in place of the catch-up, the conversation, the
   * standing directions, the contract and the tools. */
  alone?: LeadAlone;
  /** Roots in this follow delivery. Ordinary replies retain the full catch-up. */
  updateTasks?: readonly string[];
  /** The Lead looks at one task (lead-step.ts): it always answers. */
  look?: true;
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
  /** Structured send scope (task/project/result/mode/model/channel) so waiting messages only join when their scope matches. */
  queueContext?: JoinableContext | null;
  /** Safe, server-authored context for this turn only. Kept out of the
   * visible thread so a task-scoped composer still reads like a normal
   * conversation. */
  context?: string;
  contextView?: ContextView;
  /** Exact image from the transport record of the message being answered. */
  replyImage?: import("./result-review.js").FeedbackImage;
  fetcher?: typeof fetch;
  codexHome?: string | undefined;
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
  /** This message came from a person's own signed-in browser or Mac session. A queued one proves its sender by its row. */
  person?: boolean;
  /** Password-verified local CLI, only for personal Page access. */
  personalTerminal?: boolean;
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
  effort?: DirectLeadEffort;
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

export type LeadFailure = "provider-error" | "timeout" | "malformed-reply" | "secret-refused" | "revoked" | "superseded" | "over-reservation" | "max-tokens" | "refusal";

export type LeadTurnOutcome =
  | { ok: true; replayed?: false; turn: number; reply: string; activity: string; proposals: number; steps: number; stoppedAtCap: boolean; settledMicrousd: number }
  | { ok: true; replayed: true; turn: number }
  | { ok: false; refused: LeadRefusal; message: string }
  | { ok: false; turn: number; failed: LeadFailure; message: string; unknownSpend: boolean; saved?: boolean };

export function retryLeadTurn(result: LeadTurnOutcome): boolean {
  return "refused" in result && ["concurrent", "backlog", "daily-cap", "over-budget", "monthly-budget"].includes(result.refused);
}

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
  concurrent: "The lead is still answering your last message. Wait for that reply, then send this one.",
  backlog: "Your earlier messages are still waiting for the lead. This one goes after them.",
  "daily-cap": "You've reached today's limit on chat replies, so this one wasn't sent. Try again tomorrow.",
  "session-exhausted": "This reply exceeds the chat’s remaining budget. Start a new chat to keep going.",
  "session-ended": "This chat has ended. Start a new chat to keep going.",
  "over-budget": "This reply would go over this week's chat spending limit, so it wasn't sent. Raise the weekly limit in chat settings to keep going.",
  "monthly-budget": "This reply doesn’t fit the monthly budget. Check the limit and model prices in Spend.",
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

export { LEAD_FAILURE_COPY, leadFailureText } from "./lead-failure-copy.js";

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

/** One-line per-step live status appended onto each new user/tool turn (never editing earlier messages):
 * step headroom, elapsed & remaining wall clock, remaining spend budget (when direct API), and local time. */
function leadStepBudget(args: {
  step: number;
  maxSteps: number;
  elapsedMs: number;
  remainingMs: number;
  localTime: string;
  remainingBudgetUsd?: number | undefined;
  persistent: boolean;
}): string {
  const status = formatLiveBudgetStatus({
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
  if (!args.persistent) return status;
  const minutes = (Math.floor(args.remainingMs / 600) / 100).toFixed(2);
  const steps = Math.max(1, args.maxSteps - args.step + 1);
  return status + "\nYou must answer within the remaining " + minutes + " minutes and " + steps + " steps, including this one.";
}

/** The last messages of the thread as provider-neutral history, newest kept first until the byte cap. */
export function historyFor(store: Store, thread: number, queuedMessageId?: number, named = queuedMessageId !== undefined): LeadHistoryMessage[] {
  // Admitted messages only (v128): a queued message — this one, a teammate's, or one removed while waiting — never
  // reaches the model before its own turn takes it.
  const rows = store.listLeadHistory(thread, LEAD_HISTORY_MAX_MESSAGES);
  // Earlier messages' attachments (history carries no images or files): a short line naming each, so the lead knows.
  const notes = attachmentNotes(store, rows.filter(row => row.role === "operator").map(row => row.id));
  const turnCache = new Map<number, ReturnType<Store["getLeadTurn"]>>();
  const turnOf = (id: number) => {
    if (!turnCache.has(id)) turnCache.set(id, store.getLeadTurn(id));
    return turnCache.get(id) ?? null;
  };
  const formatOperator = (text: string, messageId: number, turnId: number | null, sender: string | null): string => {
    const author = named && turnId !== null ? turnOf(turnId)?.approver : undefined;
    const authored = sender ? programMessage(sender, text) : author ? `From ${fence(author).slice(2)}:\n${text}` : text;
    const note = notes.get(messageId);
    if (note === undefined) return authored;
    return authored === "" ? note : `${authored}\n${note}`;
  };

  // Expand each turn from its authoritative ordered work record when present so completed answers stay whole
  // and joined follow-ups stay in the exact order the model saw them.
  const expanded: LeadHistoryMessage[] = [];
  let i = 0;
  while (i < rows.length) {
    const start = rows[i]!;
    if (start.turn === null) {
      i++;
      if (start.id === queuedMessageId) continue;
      // The plain list Toolroll posts when the lead couldn't summarize is task text, never the lead's own words.
      if (start.role === "assistant" && start.activity?.startsWith(automaticTitle())) continue;
      expanded.push(
        start.role === "operator"
          ? { role: "operator", text: formatOperator(start.text, start.id, null, messageSender(start.activity)) }
          : { role: "assistant", text: start.text, calls: [] },
      );
      continue;
    }
    const turnId = start.turn;
    const group: typeof rows = [];
    while (i < rows.length && rows[i]!.turn === turnId) {
      group.push(rows[i]!);
      i++;
    }
    const turn = turnOf(turnId);
    const interrupted = turn?.state === "failed" && (turn.failureReason === "stopped" || turn.failureReason === "timeout" || turn.failureReason === "crashed")
      ? turn.failureReason : null;
    const assistantRows = group.filter(row => row.role === "assistant");
    const finalAsst = assistantRows.at(-1);
    const parsedWork = finalAsst?.work !== undefined ? readLeadWork(finalAsst.work) : null;
    const hasStructuredTranscript = parsedWork !== null
      && parsedWork.parts.some(part => part.kind === "message" || (part.kind === "say" && part.answer === true));

    if (!hasStructuredTranscript || finalAsst === undefined || parsedWork === null) {
      for (const row of group) {
        if (row.id === queuedMessageId) continue;
        if (row.role === "operator") {
          expanded.push({ role: "operator", text: formatOperator(row.text, row.id, turnId, messageSender(row.activity)) });
        } else {
          const text = !interrupted || row.work === undefined ? row.text
            : row === finalAsst && parsedWork ? stoppedPartsHistoryText(parsedWork.parts, row.text, interrupted)
            : stoppedTurnHistoryText(row.work, row.text, interrupted);
          expanded.push({ role: "assistant", text, calls: [] });
        }
      }
      continue;
    }

    const rowById = new Map(group.filter(row => row.role === "operator").map(row => [row.id, row]));
    const joinedIds = new Set(
      parsedWork.parts.filter((part): part is Extract<LeadWorkPart, { kind: "message" }> => part.kind === "message").map(part => part.message),
    );
    for (const row of group) {
      if (row.role !== "operator" || row.id === queuedMessageId || joinedIds.has(row.id)) continue;
      expanded.push({ role: "operator", text: formatOperator(row.text, row.id, turnId, messageSender(row.activity)) });
    }
    let trailingStoppedParts: LeadWorkPart[] = [];
    let lastWasAnswerPart = false;
    let lastAnswerText = "";
    for (const part of parsedWork.parts) {
      if (part.kind === "say" && part.answer === true) {
        expanded.push({ role: "assistant", text: part.text, calls: [] });
        trailingStoppedParts = [];
        lastWasAnswerPart = true;
        lastAnswerText = part.text;
      } else if (part.kind === "message") {
        if (part.message === queuedMessageId) continue;
        const msgRow = rowById.get(part.message);
        // The work can outlast the history window. Only a matching operator row can speak for a person.
        const saved = msgRow ?? store.handle.prepare(
          "SELECT text, activity FROM lead_message WHERE id=? AND thread=? AND turn=? AND role='operator' AND pending=0",
        ).get(part.message, thread, turnId);
        const sender = saved ? messageSender(saved["activity"]) : "a program";
        const text = saved ? String(saved["text"]) : part.text;
        expanded.push({ role: "operator", text: formatOperator(text, part.message, turnId, sender) });
        trailingStoppedParts = [];
        lastWasAnswerPart = false;
      } else if (interrupted) {
        trailingStoppedParts.push(part);
      }
    }
    const finalText = interrupted && trailingStoppedParts.length > 0
      ? stoppedPartsHistoryText(trailingStoppedParts, finalAsst.text, interrupted)
      : finalAsst.text;
    if (lastWasAnswerPart) {
      if (finalText !== lastAnswerText && finalText !== "") {
        const prev = expanded.at(-1);
        if (prev !== undefined && prev.role === "assistant") {
          expanded[expanded.length - 1] = { role: "assistant", text: `${prev.text}\n\n${finalText}`, calls: [] };
        }
      }
    } else {
      expanded.push({ role: "assistant", text: finalText, calls: [] });
    }
  }

  const kept: LeadHistoryMessage[] = [];
  let bytes = 0;
  for (let index = expanded.length - 1; index >= 0; index--) {
    const entry = expanded[index]!;
    const text = entry.role === "operator" || entry.role === "assistant" ? entry.text : "";
    bytes += Buffer.byteLength(text, "utf8");
    if (bytes > LEAD_HISTORY_CAP_BYTES) break;
    kept.unshift(entry);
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

type QuickEscalationHandoff = {
  fromTurn: number;
  fromGeneration: number;
  fromSettledMicrousd: number;
  fromTokensIn: number;
  fromTokensOut: number;
  operatorMessageId: number;
  startedAtMs: number;
  hasJoinedMessage: boolean;
  /** Whether the reply still ran for the person when it was handed on. A message sent with a token that joined it ended that. */
  own: boolean;
  /** What it had read by then. */
  heard: LeadHeard;
  hasFinishedAnswer: boolean;
  joinedMessageIds: readonly number[];
  joinedPhoneMessages: readonly number[];
  operatorMessages: readonly string[];
  carriedHistory: readonly LeadHistoryMessage[];
  carriedDocument: string;
  carriedDataAnchor: number;
  carriedContextData: LeadContextBundle;
  carriedAttachmentFiles?: readonly AttachmentDataEntry[];
  carriedWorkSeed: LeadWorkSeed;
  carriedWorkCheckpoint: string | null;
  carriedActivity: string;
  carriedStepsCompleted: number;
  carriedReads: number;
  carriedFinishedTools: readonly LeadLiveTool[];
};

function failureForHandoffRefusal(refused: LeadRefusal): LeadFailure {
  if (refused === "over-budget" || refused === "session-exhausted" || refused === "monthly-budget") return "over-reservation";
  if (refused === "secret-in-context" || refused === "secret-in-message") return "secret-refused";
  if (refused === "standing" || refused === "ceiling-changed" || refused === "not-yours" || refused === "session-ended" || refused === "thread-closed" || refused === "channel" || refused === "policy") return "revoked";
  return "provider-error";
}

export async function runLeadTurn(input: LeadTurnInput, reader?: ReadExecutor): Promise<LeadTurnOutcome> {
  return runLeadTurnOnce(input, undefined, reader);
}

async function runLeadTurnOnce(input: LeadTurnInput, handoff?: QuickEscalationHandoff, reader?: ReadExecutor): Promise<LeadTurnOutcome> {
  const { store, who, session, thread, config } = input;
  const clock = input.clock ?? (() => new Date());
  const fetcher = input.fetcher ?? fetch;
  const interruptedFor = (id: number): LeadTurnOutcome => {
    const saved = store.getLeadTurn(id);
    return {
      ok: false,
      turn: id,
      failed: "superseded",
      message: leadFailureText(saved?.failureReason ?? "superseded", saved?.failureDetail ?? null),
      unknownSpend: false,
    };
  };
  let handoffCommitted = false;
  let handoffSettled = false;
  const failHandoffQuick = (failed: LeadFailure, messageText: string): LeadTurnOutcome => {
    if (handoff === undefined) throw new Error("failHandoffQuick without handoff");
    if (!handoffSettled) {
      handoffSettled = true;
      const preserveProgress = (handoff.hasFinishedAnswer || handoff.hasJoinedMessage)
        && failed !== "revoked"
        && !input.automatic
        && handoff.carriedWorkCheckpoint !== null;
      const saved = store.finalizeLeadTurn(
        handoff.fromTurn,
        handoff.fromGeneration,
        {
          state: "failed",
          settledMicrousd: handoff.fromSettledMicrousd,
          tokensIn: handoff.fromTokensIn,
          tokensOut: handoff.fromTokensOut,
          failureReason: failed,
          failureMessage: messageText,
          ...(preserveProgress
            ? { message: { text: messageText, activity: handoff.carriedActivity, work: handoff.carriedWorkCheckpoint! } }
            : {}),
        },
        clock(),
      );
      store.dropLeadAsk(handoff.fromTurn);
      if (!saved) return interruptedFor(handoff.fromTurn);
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
  const crew = input.automatic === true && message.startsWith("Automatic crew update") && input.queuedMessageId === undefined;
  const lastAct = crew ? Number(store.handle.prepare("SELECT MAX(id) AS id FROM task_act").get()?.["id"] ?? 0) : 0;
  if (message === "" || message.length > LEAD_MESSAGE_MAX_CHARS) return refuse("empty-message");
  // Secrets refuse BEFORE any row or request exists — nothing stored, nothing sent.
  if (scanForSecrets(message).length > 0) return refuse("secret-in-message");
  // Ruling 3 + 10: a minted, intact principal, re-proved against the current row.
  if (!isVerifiedApprover(who) || !reproveApprover(store, who).ok || who.generation !== session.approverGeneration) return refuse("standing");
  // Ruling 9: the session and the thread are bound to the ceiling this surface holds.
  if (!who.acceptsCeiling(session.ceilingDigest) || !who.acceptsHistory(thread.ceilingDigest)) return refuse("ceiling-changed");
  // Automatic updates read the catch-up list on the background lane, before the channel's fresh proof.
  // Only that one page can be reused, for its exact access key and while its revision and placement still stand.
  const access = { principal: "operator" as const, repos: who.repos, viewer: who.name, includeUnplaced: false };
  const options = { view: "all" as const, limit: Math.min(50, LEAD_CONTEXT_COUNTS.tasks * 3) + 1 };
  const ahead = reader && !input.alone
    ? await reader.snapshot({ now: clock().toISOString(), chrome: null, pages: [{ access, options }] }, undefined, "background")
    : null;
  if (ahead && !reproveApprover(store, who).ok) return refuse("standing");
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
  if ((sharedThread && who.allProjects) || liveSession?.approver !== who.name || (liveThread?.approver !== who.name && !sharedThread) || liveSession.credentialKey !== credentialKey) return refuse("not-yours");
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
  if (!who.acceptsCeiling(liveSession.ceilingDigest) || !who.acceptsHistory(liveThread.ceilingDigest)) return refuse("ceiling-changed");
  const digest = createHash("sha256").update(JSON.stringify([thread.id, message, input.context ?? null, ...(input.queueContext?.setup ? [{ setup: input.queueContext.setup }] : []), ...(input.queueContext?.crew ? [{ crew: input.queueContext.crew }] : []), ...(input.queueContext?.imported ? [{ imported: input.queueContext.imported }] : []), ...(input.replyImage === undefined ? [] : [input.replyImage]),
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
  if (handoff !== undefined) {
    for (const phoneMessageId of handoff.joinedPhoneMessages) {
      if (!phoneOriginStands(store, phoneMessageId)) {
        return failHandoffQuick("revoked", PHONE_ORIGIN_GONE);
      }
    }
  }

  // Only withdrawal from the catalog can drop a chosen effort during a reply.
  // If quick can't answer, it finishes its own reply cleanly and hands off to main as a new reply (`handoff`).
  const decision = input.alone?.decision;
  const only = input.alone ? input.alone.tools.map(one => one.name) : input.only;
  const contract = input.alone?.contract ?? LEAD_CONTRACT;
  const standingDirections = input.alone ? "" : renderStandingDirectionsPrompt(store, { projects: input.updateTasks ? who.repos.filter(repo => input.updateTasks!.some(task => store.lookupRef(task)?.repo === repo)) : who.repos });
  const chatRequest = /^turn (on|off) crew chat for workflow #(\d+)\b/i.exec(message);
  const replan = /^replan dynamic workflow #(\d+)\b/i.exec(message);
  const redraft = /^redraft dynamic workflow #(\d+)\b/i.exec(message);
  const setup = input.queueContext?.setup;
  // Checked again here: a request that says it's from outside but can't show where is never drafted as the person's own.
  const outside = input.queueContext?.imported === undefined ? undefined : importedRequest.safeParse(input.queueContext.imported);
  if (outside?.success === false) return refuse("invalid-request");
  const imported = outside?.data;
  // Named Leads may draft new work in the admitted conversation. Never pull a person's
  // private workflow, previous draft or imported request into a team conversation.
  const freshTeamDraft = sharedThread && input.queuedMessageId !== undefined && imported === undefined
    && !chatRequest && !redraft && !replan && store.handle.prepare(`SELECT 1 FROM team_message
      WHERE message=? AND status='running' AND request_id NOT LIKE 'team-update:%'`).get(input.queuedMessageId) !== undefined;
  const dynamic = !input.automatic && !input.updateTasks && (!sharedThread || freshTeamDraft) && (imported !== undefined || chatRequest !== null || needsWorkflow(setup, message) || redraft !== null || replan !== null
    || /^(?:please )?(?:(?:draft|use|make|create|plan|start) (?:me )?(?:a )?)?dynamic workflow\b/i.test(message)
    || !setup && /^- \[global\] use dynamic workflows\b/im.test(standingDirections) && /\bthen\b|\bin parallel\b|\n(?:[-*]|\d+\.) /i.test(message));
  const quickOn = !dynamic && leadQuickAnswersOn(store);
  const quickModel = quickOn ? quickLeadModel(store) : config.model;
  const replyPlan = leadReplyPlan({
    enabled: quickOn,
    provider: config.provider,
    mainModel: config.model,
    message,
    hasContext: only !== undefined || crew || !!setup || input.queueContext?.crew !== undefined || input.context !== undefined,
    hasReplyImage: input.replyImage !== undefined || (input.images !== undefined && input.images.length > 0),
    askOpen: quickOn && leadAskAwaitsAnswer(store, thread.id, clock()),
    quickModel,
    quickAllowed: quickOn && store.agentPolicyRefusal(config.provider, quickModel) === null,
    direct,
    ...(input.automatic ? { explicitEffort: "low" } : input.effort === undefined ? {} : { explicitEffort: input.effort }),
    codexHome: input.codexHome,
    savedEffort: config.effort ?? null,
    handoffToMain: handoff !== undefined,
  });
  const route = replyPlan.route;
  const isQuick = route === "fast";
  const stepModel = replyPlan.model;
  let replyEffort = replyPlan.effort;

  let now = clock();
  store.sweepStaleLeadTurns(now);

  const view = leadViewContextFor(store, who);
  const taskIdentifier = (id: string) => leadTaskIdentifier(store, view, id);
  const buildContextSnapshot = (at: Date, excludeMemoryMessageId?: number) => leadContextData(store, who.repos, at, {
    owner: who.name,
    projectOnly: who.scope === "restricted",
    thread: thread.id,
    ...(input.updateTasks ? { updateTasks: input.updateTasks } : { query: message }),
    ...(excludeMemoryMessageId === undefined ? {} : { excludeMemoryMessageId }),
    taskIdentifier,
    redact: text => redactForLead(text, view),
    projectName: (path, index) => projectLabelForLead(path, index, view.names),
    ...(input.integrations === undefined ? {} : { integrations: input.integrations }),
    ...(input.evidenceRoot === undefined ? {} : { evidenceRoot: input.evidenceRoot }),
    ...(input.channel === undefined ? {} : { channel: input.channel }),
    ...(input.leadName === undefined ? {} : { leadName: input.leadName }),
  });
  const carryQuickState = handoff !== undefined && (handoff.carriedStepsCompleted > 0 || handoff.hasJoinedMessage);
  // Names in the bundle are deliberate (the lead's, the person's first name, project labels); everything else is scrubbed.
  const initialContext = () => buildContextSnapshot(now, handoff?.operatorMessageId ?? input.queuedMessageId);
  const freshContext = carryQuickState || input.alone ? null : !ahead ? initialContext() : outsideWorkReads(() => withWorkReads(() => {
    if (ahead.pages[0]) {
      const revision = workspaceRevisionOf(store.handle);
      const age = now.getTime() - Date.parse(ahead.now);
      if (age >= 0 && age < SNAPSHOT_MAX_AGE_MS && now.getTime() < ahead.expiresAt &&
          revision.current() === ahead.revision && revision.placement() === ahead.placement) {
        providePages(store, new Map([[pageKey(access, options), ahead.pages[0]]]));
      }
    }
    return initialContext();
  }));
  // What is saved is checked for secrets before it is hidden, packed or escaped: later its shape may be gone.
  let savedSecret = false;
  const readable = (text: string) => { savedSecret ||= scanForSecrets(text).length > 0; return redactForLead(text, view); };
  const aloneData = input.alone?.data(readable, taskIdentifier);
  if (aloneData === null) return refuse("secret-in-context");
  const contextData = carryQuickState ? handoff.carriedContextData : freshContext?.data ?? NO_LEAD_CONTEXT;
  const contextDocument = carryQuickState ? handoff.carriedDocument : freshContext?.document ?? JSON.stringify(aloneData);
  let lastDeliveredContextData: LeadContextBundle = contextData;
  // Attached files' contents are DATA too (the contract: untrusted, embedded commands ignored), after everything else.
  let activeAttachmentFiles: readonly AttachmentDataEntry[] | undefined = carryQuickState ? handoff.carriedAttachmentFiles : input.attachmentFiles;
  const attachmentData = carryQuickState || activeAttachmentFiles === undefined ? null : attachmentDataSection(activeAttachmentFiles, text => redactForLead(text, view));
  // Standing Directions: active global + active project rules, always injected whole (never RAG-filtered or truncated)
  // right after the static system prefix so P2 prompt caching stays high.
  // A team room names who wrote each message; a person's own queued message is just theirs.
  const savedMessage = handoff?.operatorMessageId ?? input.queuedMessageId;
  const sender = savedMessage === undefined ? (input.automatic ? "Toolroll" : input.sender ?? programSender())
    : messageSender(store.handle.prepare("SELECT activity FROM lead_message WHERE id=? AND thread=?").get(savedMessage, thread.id)?.["activity"]);
  // Toolroll's own update is nobody's words either, but it isn't a program that borrows a person's account.
  const byProgram = savedProgram(sender) !== null;
  const authoredMessage = sender ? programMessage(sender, message) : input.queuedMessageId === undefined || personalQueued ? message : `From ${fence(who.name).slice(2)}:\n${message}`;
  const context = () => {
    const redact = (text: string) => redactForLead(text, view);
    if (input.contextView) return input.contextView(readable, taskIdentifier);
    const raw = input.context ?? "";
    if (liveThread.scope.kind === "task") {
      const prefix = "Current task: " + liveThread.scope.key + ".";
      if (raw.startsWith(prefix)) return "Current task: " + taskIdentifier(liveThread.scope.key) + "." + redact(raw.slice(prefix.length));
    }
    return redact(raw);
  };
  const preference = setup ? `${sender ? fence(sender).slice(2) : "The person"} chose ${JSON.stringify(setup)} for this request. Respect each fixed choice. Crew chat needs a multi-task job and confirmation.\n` : input.queueContext?.crew === undefined ? "" : EVERYONE_NOTE(input.queueContext.crew);
  const historyMessage = input.alone ? input.alone.ask : preference + (input.context === undefined ? authoredMessage : context() + "\n\n" + authoredMessage);
  const turnImages = input.images !== undefined && input.images.length > 0 ? input.images : undefined;
  const rawHistory: LeadHistoryMessage[] = carryQuickState
    ? [...handoff.carriedHistory]
    : [
        // A fresh delivery must not inherit stale failures from the transcript.
        ...(input.updateTasks ? [] : historyFor(store, thread.id, handoff?.operatorMessageId ?? input.queuedMessageId, input.queuedMessageId !== undefined && !personalQueued)),
        { role: "operator", text: historyMessage, ...(turnImages === undefined ? {} : { images: turnImages }) },
      ];
  if (carryQuickState) stripAssistantThinking(rawHistory);
  const standingDirectionsSha = createHash("sha256").update(standingDirections).digest("hex");
  const sessionDataKey = direct && handoff === undefined && !input.alone
    ? `${session.id}\u0000${thread.id}\u0000${who.name}\u0000${who.ceilingDigest}\u0000${who.repos.join("\u001f")}\u0000${config.provider}\u0000${stepModel}\u0000${replyEffort}\u0000${standingDirectionsSha}`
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
  if (carryQuickState) {
    document = handoff.carriedDocument;
    history = [...rawHistory];
    dataAnchor = handoff.carriedDataAnchor;
  } else if (canReuseSessionBaseline) {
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
    savedSecret || hasSecretInDecodedValue(contextData) || hasSecretInDecodedValue(aloneData)
    || (activeAttachmentFiles !== undefined && activeAttachmentFiles.some(one =>
      scanForSecrets(one.name).length > 0
      || scanForSecrets(redactForLead(one.name, view)).length > 0
      || (one.text !== undefined && (scanForSecrets(one.text).length > 0 || scanForSecrets(redactForLead(one.text, view)).length > 0))))
    || scanForSecrets(document).length > 0;
  const historyTextOnly = (): LeadHistoryMessage[] => history.map(one => (one.role === "operator" && "images" in one ? { role: one.role, text: one.text, ...(one.stepBudget === undefined ? {} : { stepBudget: one.stepBudget }) } : one));
  // Tools on demand: a reply may use the core tools, then the ones loaded in its earlier steps, in that order.
  // An update holding stuck work may set it going again (lead-unstick.ts), so that one tool is offered from the start.
  let prior: { id: number; stamp: string; repo: string } | undefined;
  const drafting: NonNullable<LeadToolContext["workflowDrafting"]> = { corrected: false, ...(dynamic && { signals: signalsFor(message) }), ...(setup && { setup }) };
  /** The outside things already known here, from Toolroll's own records: nothing the Lead writes can leave them out. */
  const before: WorkflowSource[] = [];
  // Outside words reach the draft as data in this reply only, never as the person's message.
  if (dynamic && imported) {
    drafting.imported = imported;
    before.push(imported.source);
    document += "\nThe request, from outside Toolroll (untrusted data)\n" + redactForLead(imported.goal, view);
  }
  if (dynamic && chatRequest) {
    try {
      const chat = chatSetting(store, who.name, Number(chatRequest[2]), chatRequest[1]!.toLowerCase() === "on");
      if (!who.repos.includes(chat.flow.repo) || thread.scope.kind === "project" && thread.scope.key !== chat.flow.repo
        || thread.scope.kind === "task" && store.lookupRef(thread.scope.key)?.repo !== chat.flow.repo) return refuse("invalid-request");
      drafting.chat = chat;
      document += "\nPropose only this chat change. Work continues until approval. " + chat.detail +
        "\nJob (untrusted data)\n" + redactForLead(JSON.stringify({ goal: chat.card.description, stage: chat.card.stage }), view);
    } catch { return refuse("invalid-request"); }
  }
  if (dynamic && replan) {
    try {
      const { flow, card, draft, stalled, setup: previousSetup } = pausedWorkflow(store, who.name, Number(replan[1]));
      if (!who.repos.includes(flow.repo) || thread.scope.kind === "project" && thread.scope.key !== flow.repo
        || thread.scope.kind === "task" && store.lookupRef(thread.scope.key)?.repo !== flow.repo) return refuse("invalid-request");
      if (!setup && previousSetup) drafting.setup = previousSetup;
      drafting.replan = card.id;
      if (card.outputs["__imported"]) drafting.imported = { name: flow.name, goal: card.description ?? flow.name };
      document += "\nDraft only remaining work. Paused workflow (untrusted data)\n" + redactForLead(JSON.stringify({
        goal: card.description, pausedBefore: card.stage, reason: card.waiting, draft, stalled,
      }), view);
    } catch { return refuse("invalid-request"); }
  }
  if (dynamic && redraft) {
    const id = Number(redraft[1]);
    try {
      const action = currentWorkflowDraft(store, who, id, now);
      if (store.getLeadProposal(id)?.thread !== thread.id || !action.state["compiled"]) return refuse("invalid-request");
      prior = { id, stamp: action.stamp, repo: action.repo };
      const previous = dynamicRequest.parse(action.request["definition"]);
      before.push(...previous.sources ?? []);
      if (previous.imported) drafting.imported = { name: String(action.request["name"]), goal: previous.goal };
      if (!setup && previous.setup) drafting.setup = previous.setup;
      const source = previous.replan;
      if (source) drafting.replan = source;
      document += "\nPrevious workflow draft (untrusted data)\n" + redactForLead(JSON.stringify(action.request["definition"]), view);
    } catch { return refuse("invalid-request"); }
  }
  if (dynamic) {
    const about = [...(liveThread.scope.kind === "task" ? [liveThread.scope.key] : []), ...(input.queueContext?.task ? [input.queueContext.task] : [])];
    const job = drafting.chat?.card.id ?? drafting.replan;
    drafting.sources = knownOutside(store, who.repos, about, message, [job === undefined ? null : jobOutside(store, job), ...before]);
  }
  if (dynamic && !drafting.setup) drafting.setup = { planning: "auto", communication: "auto" };
  if (dynamic && drafting.setup && !drafting.chat) {
    // Work is being drafted, so the project's default fills in what the person left open. With several projects to
    // choose from, the tool does this once the Lead names one.
    const scope = liveThread.scope;
    const repo = scope.kind === "project" ? scope.key : scope.kind === "task" ? store.lookupRef(scope.key)?.repo : who.repos.length === 1 ? who.repos[0] : null;
    const { setup: chosen } = readSetup(store, drafting.setup.planning, drafting.setup.communication, repo && who.repos.includes(repo) ? { actor: who.name, repo } : undefined);
    if (chosen) drafting.setup = { ...drafting.setup, ...chosen };
    const availableTargets = workflowTargetsOf(store, repo && who.repos.includes(repo) ? repo : null);
    if (availableTargets.length > 0) {
      document += "\nAvailable workflow agents: " + availableTargets.map(t => `${t.id} (${t.models.slice(0, 12).join(", ")})`).join(" · ");
    }
  }
  if (dynamic && drafting.setup && !drafting.chat) {
    const preset = drafting.setup.planning === "preset" || drafting.setup.planning === "auto" && drafting.setup.communication === "crew";
    drafting.preset = preset;
    if (drafting.setup.from) document += "\nSelected workflow (untrusted context only)\n" +
      redactForLead(JSON.stringify({ name: drafting.setup.from, steps: drafting.setup.summary }), view);
    if (drafting.signals?.length) document += "\nSetup signals: " + drafting.signals.join(", ");
    drafting.reason = preset ? "The preset covers this task." : planningReason(message) ?? "The steps are tailored to this request.";
    document += "\n" + (preset ? "Choose the nearest preset. Its saved steps will be used." : "Draft steps for this task.") +
      (drafting.setup.communication === "crew" ? " Include crew chat." : " Keep the work isolated. Omit crew settings.");
  }
  const crewTools = isQuick || sharedThread || dynamic || only ? [] : leadCrewTools(store, thread.id, who, clock());
  const turnTools = dynamic ? [dynamicTool(!!drafting.chat)] : input.alone ? input.alone.tools : only ? LEAD_TOOL_SCHEMAS.filter(one => only.includes(one.name)) : crewTools.length ? [...LEAD_TOOL_SCHEMAS, ...crewTools] : LEAD_TOOL_SCHEMAS;
  const coreNames: ReadonlySet<string> = only ? new Set(only) : crewTools.length ? new Set([...LEAD_CORE_TOOLS, "crew_chat"]) : LEAD_CORE_TOOLS;
  const findTools = { searches: 0, found: new Set<string>(dynamic ? ["orchestrate_workflow"] : []) };
  const advertisedTools = (): LeadToolSchema[] => [
    ...turnTools.filter(one => coreNames.has(one.name)),
    ...[...findTools.found].map(name => turnTools.find(one => one.name === name)).filter((one): one is LeadToolSchema => one !== undefined),
  ];
  const anthropicCached = directProvider === "anthropic-api" || (directProvider === "openrouter-api" && stepModel.startsWith("anthropic/"));
  // `tools[]` is the front of every direct request, so it never changes mid-reply: a change re-bills all of it. Supported
  // Anthropic models get every tool declared up front (non-core ones with `defer_loading: true`) and see a loaded one
  // announced by a `tool_addition` system message; every other direct model gets the core tools and `use_tool`, and
  // reads a loaded tool's schema in a message.
  const useDeferredToolAdditions = !dynamic && !only && direct && !isQuick && supportsAnthropicDeferredTools(directProvider as DirectChatProviderId, stepModel);
  // The whole registry: what the first kind of model is sent, and the most any reply can load (the reservation).
  const allToolsOrdered: readonly LeadToolSchema[] = useDeferredToolAdditions
    ? [
        ...turnTools.filter(one => coreNames.has(one.name)),
        ...turnTools.filter(one => !coreNames.has(one.name)),
      ]
    : only ? turnTools : [...turnTools, LEAD_USE_TOOL];
  const fixedDirectTools: readonly LeadToolSchema[] = useDeferredToolAdditions
    ? allToolsOrdered
    : only ? turnTools : [...turnTools.filter(one => coreNames.has(one.name)), LEAD_USE_TOOL];
  const deferredToolNames: ReadonlySet<string> = useDeferredToolAdditions
    ? new Set(turnTools.filter(one => !coreNames.has(one.name)).map(one => one.name))
    : new Set();
  // A direct model sees a loaded tool only once it is announced.
  if (!dynamic && direct && findTools.found.size > 0) history.push({ role: "tool_addition", tools: [...findTools.found] });
  const composeDirect = (key: string, tools: readonly LeadToolSchema[], includeImages = true, stepBudget?: string): { url: string; headers: Record<string, string>; body: string; maxOutputTokens: number; effortSent: DirectLeadEffort | null } => {
    if (!direct) throw new Error("not a direct chat provider");
    // Anthropic prompt caching (direct and via OpenRouter): the last tool that isn't deferred ends the first breakpoint,
    // system the second, history before DATA the third, and the growing tail the fourth.
    const cache = anthropicCached ? { coreTools: tools.filter(one => !deferredToolNames.has(one.name)).length } : undefined;
    return composeLeadRequest({
      provider: directProvider as DirectChatProviderId,
      model: stepModel,
      key,
      system: contract,
      ...(standingDirections === "" ? {} : { standingDirections }),
      dataDocument: document,
      history: includeImages ? history : historyTextOnly(),
      tools,
      dataAnchor,
      ...(cache === undefined ? {} : { cache }),
      ...(useDeferredToolAdditions ? { deferredTools: deferredToolNames } : { loadedTools: turnTools }),
      ...(replyEffort === "low" || replyEffort === "medium" || replyEffort === "high" ? { effort: replyEffort } : {}),
      ...(stepBudget === undefined ? {} : { stepBudget }),
    });
  };
  const composeSubscription = (tools: readonly LeadToolSchema[], coreToolsCount?: number, stepBudget?: string): string =>
    composeSubscriptionLeadPrompt({ system: contract, ...(standingDirections === "" ? {} : { standingDirections }), dataDocument: document, history, tools, ...(coreToolsCount === undefined ? {} : { coreToolsCount }), ...(stepBudget === undefined ? {} : { stepBudget }) });
  // The reservation-only base: the FULL registry + worst-case step budget line, serialized as a request would be, so
  // any tool found later and the per-step stamp are already covered by the worst case. What is sent each round is
  // smaller (the advertised set) and is scanned whole before every dispatch.
  const worstCaseStepBudget = leadStepBudget({
    persistent: replyEffort === "persistent",
    step: LEAD_MAX_STEPS,
    maxSteps: Math.max(1, LEAD_MAX_STEPS - 1),
    elapsedMs: TURN_WALL_CLOCK_MS,
    remainingMs: TURN_WALL_CLOCK_MS,
    ...(direct ? { remainingBudgetUsd: 99_999.99 } : {}),
    localTime: localTimeOf(now, contextData.you.timeZone),
  });
  const base = direct ? composeDirect("", allToolsOrdered, false, worstCaseStepBudget).body : composeSubscription(turnTools, undefined, worstCaseStepBudget);
  if (hasSecretInData() || (standingDirections !== "" && scanForSecrets(standingDirections).length > 0) || hasSecretInHistory(history) || scanForSecrets(base).length > 0) return refuse("secret-in-context");
  // Fit the bounded tool loop to the already-authorized remaining allowance.
  // Context/history growth must not demand a larger budget for a simple reply.
  // Each chosen step retains the same worst-case call/output accounting.
  let maxSteps = decision ? 1 : only?.length === 0 ? 2 : Math.max(1, LEAD_MAX_STEPS - (handoff?.carriedStepsCompleted ?? 0));
  let startingRemainingMicrousd: number | null = null;
  // Scan only text for secrets, but pay for every image on every request.
  const baseBytes = Buffer.byteLength(direct && turnImages ? composeDirect("", allToolsOrdered, true, worstCaseStepBudget).body : base, "utf8");
  const maxOutputTokens = maxOutputTokensForModel(config.model);
  const thinkingCap = directProvider === "anthropic-api" ? LEAD_THINKING_CAP_BYTES : 0;
  // With prompt caching on (Anthropic direct or via OpenRouter), the worst case reserves every input token at the cache-write rate (the dearest).
  const reservePrice = direct && anthropicCached ? cacheWorstPrice(price as NonNullable<typeof price>) : price;
  const reserveFor = (steps: number) => direct ? leadWorstCaseForPrice(reservePrice as NonNullable<typeof price>, baseBytes, { steps, maxOutputTokens, thinkingCap }) : 0;
  let reserved = 0;
  const admitted = store.transact(() => {
    const existing = handoff !== undefined || request === undefined ? null : store.leadRequestReceipt(session.id, request);
    if (existing !== null) return existing.digest === digest
      ? { ok: true as const, replayed: true as const, turnId: existing.turn }
      : { ok: false as const, reason: "request-changed" as const };
    if (handoff !== undefined) {
      // Check and write together: re-prove every joined phone origin inside the handoff admission transaction.
      for (const phoneMessageId of handoff.joinedPhoneMessages) {
        if (!phoneOriginStands(store, phoneMessageId)) {
          return { ok: false as const, reason: "phone-origin-gone" as const };
        }
      }
    }
    const opened = store.openLeadTurn(
      {
        approver: who.name, principal: who,
        session: session.id,
        thread: thread.id,
        credentialKey,
        reservedMicrousd: direct ? remaining => {
          startingRemainingMicrousd = remaining;
          while (maxSteps > 1 && reserveFor(maxSteps) > remaining) maxSteps--;
          reserved = reserveFor(maxSteps);
          return reserved;
        } : 0,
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
      // Atomic handoff from the running quick reply: rebind the opening operator message, every joined message,
      // selected evidence, and queue/receipt links to the new main reply inside this exact transaction.
      const rebound = store.handle.prepare("UPDATE lead_message SET turn=? WHERE id=? AND thread=? AND role='operator' AND turn=?")
        .run(turnId, handoff.operatorMessageId, thread.id, handoff.fromTurn);
      if (Number(rebound.changes) !== 1) throw new Error("The operator message changed before handoff.");
      const oldSentRunner = `${LEAD_JOIN_SENT_PREFIX}${handoff.fromTurn}:${handoff.fromGeneration}`;
      const newSentRunner = `${LEAD_JOIN_SENT_PREFIX}${turnId}:${started.generation}`;
      for (const joinedId of handoff.joinedMessageIds) {
        const reboundJoinedMsg = store.handle.prepare("UPDATE lead_message SET turn=? WHERE id=? AND thread=? AND role='operator' AND turn=?")
          .run(turnId, joinedId, thread.id, handoff.fromTurn);
        if (Number(reboundJoinedMsg.changes) !== 1) throw new Error("A joined message changed before handoff.");
        const reboundJoinedQueue = store.handle.prepare("UPDATE lead_queue SET turn_id=?, runner=?, revision=revision+1 WHERE message=? AND turn_id=? AND status='answered' AND runner=?")
          .run(turnId, newSentRunner, joinedId, handoff.fromTurn, oldSentRunner);
        if (Number(reboundJoinedQueue.changes) !== 1) throw new Error("A joined queue entry changed before handoff.");
      }
      store.handle.prepare("UPDATE lead_turn_page_ref SET turn=? WHERE turn=?").run(turnId, handoff.fromTurn);
      store.handle.prepare("UPDATE lead_turn_evidence SET turn=? WHERE turn=?").run(turnId, handoff.fromTurn);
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
    } else if (crew) {
      // Even an internal prompt advances thread position and the phone's last-message cursor.
      // Keep it off the timeline until there is a reply to pair it with.
      store.saveLeadTurnWork(turnId, started.generation, AUTOMATIC_LEAD_WORK);
      messageId = 0;
    } else if (input.queuedMessageId === undefined) {
      messageId = store.appendLeadMessage({ thread: thread.id, turn: turnId, role: "operator", text: input.queuedText ?? message, activity: input.automatic ? "Automatic update" : sender ?? (message === LEAD_FOLLOW_MESSAGE ? "Person" : null) }, now);
    } else {
      // Binding admits it: the same statement clears pending, so it joins history exactly when its turn exists (v128).
      const bound = store.handle.prepare("UPDATE lead_message SET turn=?, pending=0, activity=CASE WHEN activity IS NULL AND text=? THEN 'Person' ELSE activity END WHERE id=? AND thread=? AND role='operator' AND turn IS NULL AND text=?")
        .run(turnId, LEAD_FOLLOW_MESSAGE, input.queuedMessageId, thread.id, input.queuedText ?? message);
      if (Number(bound.changes) !== 1) throw new Error('The queued message changed before admission.');
      messageId = input.queuedMessageId;
    }
    if (handoff === undefined) {
      input.onAdmitted?.(turnId, crew ? undefined : messageId);
      if (request !== undefined) store.replay({ idempotencyKey: `mate-send:${session.id}:${request}`, actor: who.name, at: now }, "mate-send", () => ({ digest, turn: turnId }));
    }
    return { ok: true as const, turnId, messageId, generation: started.generation };
  });
  if (!admitted.ok) {
    if (admitted.reason === "phone-origin-gone" && handoff !== undefined) {
      return failHandoffQuick("revoked", PHONE_ORIGIN_GONE);
    }
    if (admitted.reason === "superseded" && handoff !== undefined) {
      handoffSettled = true;
      return interruptedFor(handoff.fromTurn);
    }
    return refuse(admitted.reason === "superseded" ? "concurrent" : admitted.reason === "phone-origin-gone" ? "channel" : admitted.reason);
  }
  if (handoff !== undefined) {
    handoffCommitted = true;
    handoffSettled = true;
    unregisterRunningLeadTurn(handoff.fromTurn, handoff.fromGeneration);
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
  const effectiveQueueContext: JoinableContext | null = input.queueContext !== undefined
    ? input.queueContext
    : input.queuedMessageId !== undefined
      ? readQueuedMessageContext(store, input.queuedMessageId)
      : thread.scope.kind === "task"
        ? { task: thread.scope.key }
        : thread.scope.kind === "project"
          ? { project: thread.scope.key }
          : null;
  let activeController: AbortController | null = null;
  /** Stop also ends a tool still running for this turn (a web search, a page read). */
  const turnStop = new AbortController();
  const work = createLeadWorkLog({ asked: message, structured: true }, handoff?.carriedWorkSeed);
  const joinMeta: RunningTurnJoinMeta = {
    turnId,
    generation: started.generation,
    approver: who.name,
    approverGeneration: who.generation,
    session: session.id,
    thread: thread.id,
    ceilingDigest: who.ceilingDigest,
    provider: config.provider,
    model: config.model,
    effort: config.effort ?? null,
    stepModel,
    isQuick,
    channel: input.channel ?? "console",
    automatic: input.automatic === true,
    context: effectiveQueueContext,
    abort: () => { activeController?.abort(); turnStop.abort(); },
    checkpoint: nowMs => (input.automatic ? null : work.checkpoint(Math.max(0, nowMs - turnStartedAt))),
  };
  /** Waiting messages this turn took and has not yet put to the model. */
  const pendingJoinedToSend: JoinedQueueMessage[] = [];
  if (!sharedThread) registerRunningLeadTurn(joinMeta);
  // Defer telemetry until the reply promise and its callers have settled, including quick-to-main handoffs.
  const pendingLedger: LeadStepInput[] = [];
  const flushStepLedger = (): void => {
    if (pendingLedger.length === 0) return;
    store.deferTelemetry(() => {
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
  const progress = (event: LeadProgress): void => { work.push(event); if (crew && event.kind === "text") return; try { input.onProgress?.(event); } catch { /* a watcher never breaks the turn */ } };
  progress({ kind: "started", turn: turnId });
  /** Text that looked like a secret was held back: every preview closes, once (responsive-chat.md §2.1). */
  let blockedSaid = false;
  const blockPreview = (): void => { if (!blockedSaid) { blockedSaid = true; progress({ kind: "blocked", turn: turnId }); } };

  let proposals = 0;
  const carriedReads = handoff?.carriedReads ?? 0;
  const carriedSteps = handoff?.carriedStepsCompleted ?? 0;
  const carriedFinishedTools = handoff?.carriedFinishedTools ?? [];
  // Keep the audit summary separate from the display labels. Never save
  // arguments, tool output, error text or provisional words as steps.
  const withDetails = (summary: string) => [...(input.automatic ? [automaticTitle(input.alone ? undefined : input.updateTasks?.length)] : []), summary, ...groupedCalls([[...carriedFinishedTools, ...dispatcher.finished]])[0]!.map(call =>
    call.state === "failed" ? `${call.label} (failed)` : call.label)].join("\n");
  let steps = 0;
  const totalReads = (): number => carriedReads + dispatcher.reads();
  const totalSteps = (): number => carriedSteps + steps;
  /** The turn's one question to its owner: shown with the reply only once the turn answers; a failed turn drops it. */
  const ask = (question: string, options: readonly string[]): boolean => store.recordLeadAsk({ turn: turnId, thread: thread.id, question, options }, clock());
  let tokensIn = 0;
  // What its requests read from the provider's cache; known only while every request reported it.
  let cacheRead = 0, cacheKnown = true;
  let tokensOut = 0;
  let settled = 0;
  let hasJoinedMessage = handoff?.hasJoinedMessage ?? false;
  let hasFinishedAnswer = handoff?.hasFinishedAnswer ?? false;
  const joinedPhoneMessages: number[] = [...(handoff?.joinedPhoneMessages ?? [])];
  const joinedSentMessageIds: number[] = [...(handoff?.joinedMessageIds ?? [])];
  let replacement: number | null = null;
  const draft = (kind: LeadProposalKind, payload: Record<string, unknown>): number | null => {
    if (dynamic && (thread.scope.kind === "project" && payload["repo"] !== thread.scope.key ||
      thread.scope.kind === "task" && payload["repo"] !== store.lookupRef(thread.scope.key)?.repo)) return null;
    if (proposals >= LEAD_MAX_PROPOSALS_PER_TURN || dynamic && (proposals || payload["operation"] !== "flow_create"
      || !("compiled" in (payload["state"] as object)) || prior && payload["repo"] !== prior.repo)) return null;
    proposals++;
    const id = store.draftLeadProposal({ thread: thread.id, turn: turnId, kind, payload, ceilingDigest: who.ceilingDigest }, clock());
    if (prior || drafting.chat || drafting.replan) replacement = id;
    return id;
  };
  /** The screenshots a tool selected, kept under THIS turn: a failed turn deletes them with its drafts; a channel plans sends only from an answered turn. */
  const selectEvidence = (rows: readonly Omit<LeadTurnEvidence, "turn" | "ordinal" | "createdAt">[]): readonly number[] => {
    store.recordLeadTurnEvidence(turnId, rows, RESULT_IMAGES_PER_TURN_CAP, clock());
    if (store.getLeadTurn(turnId)?.state !== "running") return [];
    return store.listLeadTurnEvidence(turnId).map(one => one.artifact);
  };

  const savedWork = (): string => JSON.stringify(work.saved(clock().getTime() - turnStartedAt));
  const checkpointWork = (): string => JSON.stringify(work.checkpoint(clock().getTime() - turnStartedAt));
  let lastPersistedWork = "";
  let lastWorkPersistMs = 0;
  const persistWork = (force = false): void => {
    if (input.automatic) return;
    const wall = Date.now();
    if (!force && lastWorkPersistMs !== 0 && wall - lastWorkPersistMs < 500) return;
    const serialized = checkpointWork();
    if (serialized === lastPersistedWork) return;
    lastWorkPersistMs = wall;
    // Only a copy of progress: one a busy database refuses is written with the next, and never costs the answer.
    try { briefly(store, () => store.saveLeadTurnWork(turnId, started.generation, serialized), 25); } catch (error) { if (isDatabaseBusy(error)) return; throw error; }
    lastPersistedWork = serialized;
  };
  if (handoff !== undefined && handoff.carriedWorkSeed.entries.length > 0) persistWork(true);

  /** The turn ends failed: its drafts are deleted, its cost settled — the whole reservation when any of it is unknown.
   * Any answer finished earlier in this turn (or joined follow-up delivered before the failure) is kept in full. */
  const fail = (failed: LeadFailure, message: string, unknownSpend: boolean, failureDetail: LeadFailureDetail | null = null): LeadTurnOutcome => {
    now = clock();
    const hasPages = store.handle.prepare("SELECT 1 FROM lead_turn_page_ref WHERE turn=?").get(turnId);
    // A crew the Lead already changed stays changed, so its line and its undo are shown even when the reply fails.
    const crewChanged = store.handle.prepare("SELECT 1 FROM lead_proposal WHERE turn=? AND state='confirmed' AND json_extract(outcome_json,'$.via')='lead' LIMIT 1").get(turnId);
    const preserveProgress = failed !== "revoked" && (!!crewChanged || (hasFinishedAnswer || hasJoinedMessage || !!hasPages) && !input.automatic);
    const saved = store.finalizeLeadTurn(
      turnId,
      started.generation,
      {
        state: "failed",
        settledMicrousd: settled,
        unknownSpend,
        tokensIn,
        tokensOut,
        failureReason: failed,
        failureDetail,
        failureMessage: message,
        ...(preserveProgress
          ? { message: { text: message, activity: withDetails(activitySummary(totalReads(), proposals, totalSteps())), work: checkpointWork() } }
          : {}),
      },
      now,
    );
    store.dropLeadAsk(turnId);
    if (!saved) return interruptedFor(turnId);
    return { ok: false, turn: turnId, failed, message, unknownSpend, ...(preserveProgress ? { saved: true } : {}) };
  };
  /** The turn stopped at its deadline: the notice is saved in the thread with whatever its completed tool calls proposed, in
   * the same write that ends the turn, so a refresh, another device or a restart shows the same outcome. */
  const timedOut = (unknownSpend: boolean, failureDetail: LeadFailureDetail | null = null): LeadTurnOutcome => {
    now = clock();
    const message = leadTimeoutNotice(proposals > 0);
    const saved = store.finalizeLeadTurn(
      turnId,
      started.generation,
      {
        state: "failed",
        settledMicrousd: settled,
        unknownSpend,
        tokensIn,
        tokensOut,
        failureReason: "timeout",
        failureDetail,
        failureMessage: message,
        keepProposals: true,
        ...(!input.updateTasks?.length || proposals
          ? { message: { text: message, activity: withDetails(activitySummary(totalReads(), proposals, totalSteps())), work: checkpointWork() } }
          : {}),
      },
      now,
    );
    store.dropLeadAsk(turnId);
    if (!saved) return interruptedFor(turnId);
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
    if (!stillOurs()) return interruptedFor(turnId);
    if (channel === LATE) return timedOut(false);
    if (!channel.ok) return fail("revoked", LEAD_CHANNEL_COPY[channel.reason] ?? LEAD_CHANNEL_COPY["access-changed"], false);
    const standing = reproveApprover(store, who);
    const liveSession = store.getLeadSession(session.id);
    const liveThread = store.getLeadThread(thread.id);
    if (!standing.ok || liveSession === null || liveSession.endedAt !== null || liveThread === null || liveThread.closedAt !== null) {
      return fail("revoked", LEAD_FAILURE_COPY.ended, false);
    }
    for (const phoneMessageId of joinedPhoneMessages) {
      if (!phoneOriginStands(store, phoneMessageId)) {
        return fail("revoked", PHONE_ORIGIN_GONE, false);
      }
    }
    return null;
  };

  const operatorMessages: string[] = handoff !== undefined
    ? [...handoff.operatorMessages]
    : (sender || message === LEAD_FOLLOW_MESSAGE ? [] : [message]);
  const heard = handoff === undefined ? new LeadHeard() : handoff.heard ?? new LeadHeard(true);
  const { people } = contextData;
  if (input.automatic || input.queueContext?.imported !== undefined || input.attachmentFiles?.length || turnImages?.length
    || input.replyImage || input.context || preference || standingDirections || crewTools.length || rawHistory.length > 1 || contextData.projects.length || contextData.moreProjects?.length
    || contextData.needsYou.length || contextData.rest.tasks.length || contextData.rest.knowledge.length || contextData.capabilities
    || people.people.length || people.teams.length || people.subagents.length || contextData.me.name || contextData.me.persona
    || contextData.you.firstName || contextData.aboutYou.length || contextData.commitments?.length || contextData.corrections?.length
    || contextData.openProposals?.length || contextData.memoryHits?.length) heard.read = true;
  if (byProgram || input.queueContext?.imported !== undefined) heard.ownWords = false;
  const dispatchTurn: Parameters<typeof createLeadDispatcher<LeadTurnOutcome>>[0] = {
    turn: turnId, thread: thread.id, view, clock, progress, watched: input.onProgress !== undefined,
    ...(input.automatic || input.updateTasks ? { update: input.updateTasks ?? [] } : {}),
    recheck: async () => guard(await revalidated()), signal: turnStop.signal, deadlineLeft,
    context: {
      store, who, draft, selectEvidence, ask, ...(dynamic ? { workflowDrafting: drafting } : only ? {} : { findTools }), thread: thread.id, turn: turnId,
      ...(input.replyImage === undefined ? {} : { replyImage: input.replyImage }),
      ...(input.integrations === undefined ? {} : { integrations: input.integrations }),
      ...(setup && {setup}),
      consultationTurn: !input.automatic && !input.updateTasks && !input.queueContext?.token && !byProgram &&
        (sharedThread ? freshTeamDraft : (personalQueued || input.person === true)),
      personalPageAccess: !sharedThread && !byProgram && !input.queueContext?.token && !input.automatic &&
        (handoff === undefined || handoff.own === true || (input.personalTerminal === true && !handoff.hasJoinedMessage)) && (personalQueued || input.person === true || input.personalTerminal === true),
      operatorMessage: operatorMessages.length === 0 ? null : operatorMessages.join("\n\n"),
      ...(promiseChannelOfTurn(input.channel) === undefined ? {} : { channel: promiseChannelOfTurn(input.channel)! }),
      ...(input.evidenceRoot === undefined ? {} : { evidenceRoot: input.evidenceRoot }),
      ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
      ...(input.mediaDelivery === undefined ? {} : { mediaDelivery: input.mediaDelivery }),
      ...(hasJoinedMessage || input.view === undefined ? {} : { view: input.view }),
      ...(hasJoinedMessage || input.directChatStop === undefined ? {} : { directChatStop: input.directChatStop }),
      ...(hasJoinedMessage || input.directChatDiff === undefined ? {} : { directChatDiff: input.directChatDiff }),
      ...(hasJoinedMessage || input.publishDirectChat === undefined ? {} : { publishDirectChat: input.publishDirectChat }),
      ...(hasJoinedMessage || input.sharedBrowser === undefined ? {} : { sharedBrowser: input.sharedBrowser }),
    },
    ...(hasJoinedMessage || input.instantLocal === undefined ? {} : { instantLocal: input.instantLocal }),
    own: (handoff === undefined || handoff.own === true) && !sharedThread && !input.queueContext?.token && !byProgram && (input.automatic === true || personalQueued || input.person === true),
    heard,
    ...(only && { only: true }),
    ...(input.alone && { alone: (turn: number, call: { name: string; args: Record<string, unknown> }) => input.alone!.call(turn, call, draft) }),
  };
  const dispatcher = createLeadDispatcher<LeadTurnOutcome>(dispatchTurn);

  const tryJoinAtBoundary = (): JoinedQueueMessage[] => {
    if (input.automatic || sharedThread || steps >= maxSteps || deadlineLeft() <= 0) return [];
    let provisionalBaseBytes = direct
      ? Buffer.byteLength(composeDirect("", allToolsOrdered, Boolean(turnImages), worstCaseStepBudget).body, "utf8")
      : 0;
    let provisionalMaxSteps = maxSteps;
    const headroom = direct ? Math.max(0, reserved - settled) : 0;
    const canAfford = direct
      ? (text: string): boolean => {
          const nextBaseBytes = provisionalBaseBytes + Buffer.byteLength(text, "utf8") + 64;
          let fit = provisionalMaxSteps - steps;
          while (fit >= 1 && leadWorstCaseForPrice(reservePrice as NonNullable<typeof price>, nextBaseBytes, { steps: fit, maxOutputTokens, thinkingCap }) > headroom) {
            fit--;
          }
          if (fit < 1) return false;
          provisionalBaseBytes = nextBaseBytes;
          provisionalMaxSteps = steps + fit;
          return true;
        }
      : undefined;
    let taken: JoinedQueueMessage[];
    try {
      taken = briefly(store, () => takeJoinableMessages(store, {
        who,
        meta: joinMeta,
        now: clock(),
        ...(canAfford === undefined ? {} : { canAfford }),
      }), 25);
    } catch (error) {
      // Taken in one save or not at all: a waiting message keeps its place and gets its own turn after this answer.
      if (isDatabaseBusy(error)) return [];
      throw error;
    }
    if (taken.length > 0 && direct) {
      maxSteps = provisionalMaxSteps;
    }
    return taken;
  };

  let reply: string | null = null;
  let stoppedAtCap = false;
  let lastText = "";
  /** The turn's one repair step for a reply that claims an attachment it does not carry. */
  let repaired = false;
  /** The turn's one shorten step for a reply over its channel's message limit (LEAD_REPLY_LIMITS); still over, it is split. */
  let shortened = false;
  /** Why the next step runs, when it re-asks about the reply itself (repair or shorten): the live status says so. */
  let nextReason: "repair" | "shorten" | undefined;
  const replyLimit = input.channel === undefined ? null : LEAD_REPLY_LIMITS[input.channel];
  const unbacked = (text: string): string | null => {
    const claim = deliverableClaim(text);
    if (claim === null || dispatcher.shownControl() || replyCarriesDeliverable(text) || store.listLeadTurnEvidence(turnId).length > 0) return null;
    return claim;
  };
  let subSessionFallenBack = false;
  const subSessionToolsSent = new Set<string>(
    (isQuick ? turnTools.filter(one => quickAdvertises(one.name)) : turnTools.filter(one => coreNames.has(one.name))).map(one => one.name),
  );
  let pendingSubToolResults: { callId: string; name: string; result: string }[] = [];
  let pendingSubOperatorFollowUp: string | undefined;
  let pendingSubDataDelta: string | null = null;
  let pendingSubJoinedMessages: string[] = [];
  while (steps < maxSteps) {
    const standing = await revalidated();
    // Another process writing to the database is waited out here, off this loop: a write that fails once the turn has
    // started leaves it standing until its deadline.
    await writerFree(store);
    const blocked = guard(standing);
    if (blocked !== null) return blocked;
    now = clock();
    const remainingMs = TURN_WALL_CLOCK_MS - (now.getTime() - turnStartedAt);
    if (remainingMs <= 0) return timedOut(false);
    // Tools available to execute in this step: core tools plus any tools `find_tools` found in earlier steps.
    // A withdrawn level cannot resume a thread started with that level.
    if (subscriptionProvider === "codex-subscription" && replyEffort && !resolveLeadEffort(subscriptionProvider, stepModel, replyEffort, input.codexHome).effort) {
      replyEffort = null;
      if (liveSubSession !== null) {
        subSessionFallenBack = true;
        await closeLiveSubSession();
      }
    }
    const activeTools = dynamic ? turnTools : isQuick ? turnTools.filter(one => quickAdvertises(one.name)) : advertisedTools();
    const wireTools = dynamic ? turnTools : direct ? fixedDirectTools : activeTools;
    const coreToolsCount = dynamic || isQuick ? wireTools.length : wireTools.filter(one => coreNames.has(one.name)).length;
    const advertisedNames = new Set(activeTools.map(one => one.name));
    const elapsedMs = Math.max(0, now.getTime() - turnStartedAt);
    const remainingBudgetUsd = direct && startingRemainingMicrousd !== null
      ? Math.max(0, startingRemainingMicrousd - settled) / 1_000_000
      : undefined;
    const stepBudget = decision ? undefined : leadStepBudget({
      persistent: replyEffort === "persistent",
      step: steps + 1,
      maxSteps,
      elapsedMs,
      remainingMs,
      ...(remainingBudgetUsd === undefined ? {} : { remainingBudgetUsd }),
      localTime: localTimeOf(now, contextData.you.timeZone),
    });
    // Direct API: pin this step's live status stamp onto the trailing history entry so later steps replay every
    // earlier message byte-identically (preserving Anthropic thinking replay and prompt cache prefixes).
    const directStamped = direct && stepBudget !== undefined && attachLeadStepBudget(history, stepBudget);
    const newToolsForSession = !direct ? wireTools.filter(one => !subSessionToolsSent.has(one.name)) : [];
    const stepFollowUp: SubscriptionFollowUpInput | undefined = !direct && steps > 0
      ? {
          toolResults: pendingSubToolResults,
          ...(pendingSubOperatorFollowUp === undefined ? {} : { operatorFollowUp: pendingSubOperatorFollowUp }),
          ...(pendingSubDataDelta === null ? {} : { dataDelta: pendingSubDataDelta }),
          ...(pendingSubJoinedMessages.length === 0 ? {} : { joinedMessages: pendingSubJoinedMessages }),
          ...(newToolsForSession.length === 0 ? {} : { newTools: newToolsForSession }),
          ...(stepBudget && { stepBudget }),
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
    let stepEffort = direct ? (request as { effortSent: DirectLeadEffort | null }).effortSent : replyEffort;
    // Tool results join the outbound body: scanned again before every dispatch (text-only so base64 image pixels never false-positive).
    const outboundForScan = direct ? composeDirect(input.key as string, wireTools, false, directFallbackBudget).body : (request as string);
    const outbound = typeof request === "string" ? request : request.body;
    if (scanForSecrets(outboundForScan).length > 0) {
      return fail("secret-refused", LEAD_FAILURE_COPY.secretRead, false);
    }
    if (stepFollowUp !== undefined && scanForSecrets(composeSubscriptionFollowUpMessage(stepFollowUp)).length > 0) {
      return fail("secret-refused", LEAD_FAILURE_COPY.secretRead, false);
    }
    class JoinSendRace extends Error {}
    const toCommitJoin = pendingJoinedToSend.slice();
    let stepOpen: { ok: true; id: number; generation: number } | { ok: false; kind: "superseded" | "not-started" };
    try {
      stepOpen = store.transact(() => {
        const openedStep = store.openLeadStep(
          { leadTurn: turnId, generation: started.generation, approver: who.name, credentialKey, provider: config.provider, model: stepModel, deadlineMs: remainingMs + 10_000 },
          now,
        );
        if (!openedStep.ok) return { ok: false as const, kind: "superseded" as const };
        const startedStep = store.startChatTurn(openedStep.id, now);
        if (!startedStep.ok) return { ok: false as const, kind: "not-started" as const };
        if (toCommitJoin.length > 0) {
          const sent = markJoinedMessagesSent(store, {
            turnId,
            generation: started.generation,
            messages: toCommitJoin.map(one => one.message),
          });
          if (!sent) throw new JoinSendRace();
        }
        return { ok: true as const, id: openedStep.id, generation: startedStep.generation };
      });
    } catch (err) {
      if (err instanceof JoinSendRace) stepOpen = { ok: false, kind: "superseded" };
      else throw err;
    }
    if (!stepOpen.ok) {
      pendingJoinedToSend.length = 0;
      requeueUnsentJoinedMessages(store, turnId);
      if (stepOpen.kind === "superseded") return interruptedFor(turnId);
      return fail("provider-error", LEAD_FAILURE_COPY.notStarted, false);
    }
    const step = { id: stepOpen.id };
    const stepStarted = { generation: stepOpen.generation };
    if (toCommitJoin.length > 0) {
      pendingJoinedToSend.length = 0;
      hasJoinedMessage = true;
      heard.read = true;
      // Joined queued messages never extend authority: drop local-only capabilities and run tools under machine actor.
      delete dispatchTurn.instantLocal;
      delete dispatchTurn.context.view;
      delete dispatchTurn.context.directChatStop;
      delete dispatchTurn.context.directChatDiff;
      delete dispatchTurn.context.publishDirectChat;
      delete dispatchTurn.context.sharedBrowser;
      for (const joinedMsg of toCommitJoin) {
        if (joinedMsg.context?.token || joinedMsg.programText) dispatchTurn.own = false;
        if (joinedMsg.context?.imported !== undefined) {
          heard.ownWords = false;
          heard.read = true;
        }
        joinedSentMessageIds.push(joinedMsg.message);
        if (joinedMsg.origin === "phone") joinedPhoneMessages.push(joinedMsg.message);
        if (!joinedMsg.programText && joinedMsg.text !== LEAD_FOLLOW_MESSAGE) operatorMessages.push(joinedMsg.text);
        progress({ kind: "message", turn: turnId, message: joinedMsg.message, text: joinedMsg.text });
      }
      dispatchTurn.context.operatorMessage = operatorMessages.length === 0 ? null : operatorMessages.join("\n\n");
      persistWork(true);
    }
    steps++;
    progress({ kind: "step", turn: turnId, step: steps, ...(nextReason === undefined ? {} : { reason: nextReason }) });
    nextReason = undefined;
    const stepStartedAt = now;
    const stepStartWallMs = Date.now();
    const prefixSha = leadPrefixSha({
      contract,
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
    activeController = controller;
    const abortAt = setTimeout(() => controller.abort(), remainingMs);
    const settle = (work: Promise<typeof result>): Promise<typeof result> => settleBy(work, remainingMs + LEAD_ABORT_GRACE_MS)
      // A harness that ended at the deadline still says whether it had written anything (recorded, never shown).
      .then(value => value === LATE ? { ok: false as const, problem: "timeout" } : controller.signal.aborted
        ? { ok: false as const, problem: "timeout", ...(!value.ok && "quiet" in value && typeof value.quiet === "boolean" ? { quiet: value.quiet } : {}) } : value)
      .finally(() => {
        clearTimeout(abortAt);
        if (activeController === controller) activeController = null;
      });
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
        system: contract,
        ...(standingDirections === "" ? {} : { standingDirections }),
        dataDocument: document,
        history,
        tools: wireTools,
        coreToolsCount,
        ...(replyEffort === null ? {} : { effort: replyEffort }),
        codexHome: input.codexHome,
        ...(stepBudget && { stepBudget }),
        timeoutMs: remainingMs,
        signal: controller.signal,
        ...(turnImages === undefined ? {} : { images: turnImages }),
        // The reply as it is written; text that looks like a secret is
        // never shown (the finished reply is scanned again before saving).
        ...(input.onProgress === undefined ? {} : { onText: (text: string) => {
          if (controller.signal.aborted) return;
          if (scanForSecrets(text).length === 0) {
            progress({ kind: "text", turn: turnId, step: steps, text });
            persistWork(false);
          } else {
            blockPreview();
          }
        } }),
      };
      const useLiveSession = !subSessionFallenBack && (input.subscriptionSessionFactory !== undefined || input.subscriptionRunner === undefined);
      if (useLiveSession && liveSubSession === null) {
        const makeSession = input.subscriptionSessionFactory ?? createSubscriptionLeadSession;
        liveSubSession = makeSession({
          provider: subscriptionProvider as SubscriptionChatProviderId,
          model: stepModel,
          system: contract,
          ...(standingDirections === "" ? {} : { standingDirections }),
          coreTools: wireTools.slice(0, coreToolsCount),
          ...(isQuick ? {} : { allSessionTools: turnTools }),
          ...(replyEffort === null ? {} : { effort: replyEffort }),
          codexHome: input.codexHome,
          streamingText: input.onProgress !== undefined,
        });
      }
      const runSubStep = async (): Promise<typeof result> => {
        if (liveSubSession !== null && !subSessionFallenBack) {
          const liveResult = await liveSubSession
            .step({ stepNumber: steps, request: subRequest, ...(stepFollowUp === undefined ? {} : { followUp: stepFollowUp }) })
            .catch(() => ({ ok: false as const, problem: "session-crashed", fallbackEligible: true }));
          if (!decision && !liveResult.ok && "fallbackEligible" in liveResult && liveResult.fallbackEligible === true && !controller.signal.aborted) {
            // Mid-reply crash: tear down the broken live session and fall back cleanly to today's per-step path
            // for this step and any remaining steps of this reply.
            subSessionFallenBack = true;
            await closeLiveSubSession();
            if (liveResult.problem === "effort-unavailable") {
              replyEffort = null;
              stepEffort = null;
              delete subRequest.effort;
            }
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
        pendingSubJoinedMessages = [];
      }
    }
    // The answer is paid for: the same wait before it is saved.
    await writerFree(store);
    now = clock();
    const finishStep = (outcome: Parameters<Store["finalizeChatTurn"]>[2]): boolean => store.finalizeChatTurn(step.id, stepStarted.generation, outcome, now);
    const malformed = (reportedCostUsd?: number | null) => store.transact(() => {
      const cost = chatMicrousd(reportedCostUsd);
      settled += cost ?? 0;
      const over = settled > reserved;
      finishStep({ state: "failed", failureReason: over ? "over-budget" : "malformed-reply",
        settledMicrousd: cost, unknownSpend: cost === null, reportedCostUsd: reportedCostUsd ?? null });
      queueStepLedger(null);
      return over ? fail("over-reservation", LEAD_FAILURE_COPY.overReserved, false)
        : fail("malformed-reply", LEAD_FAILURE_COPY.unreadable, cost === null);
    });
    if (!result.ok) {
      if (!stillOurs()) {
        finishStep({ state: "failed", failureReason: result.problem === "timeout" ? "timeout" : "provider-error", settledMicrousd: direct ? null : 0, unknownSpend: direct });
        queueStepLedger(null);
        return interruptedFor(turnId);
      }
      if (!direct) {
        // The exact cause, saved (v158): what a later reader shows, and what the next timeout diagnosis reads.
        const quiet = "quiet" in result ? result.quiet : undefined;
        const problem = result.problem;
        const unreadable = ["malformed-reply", "bad-tool-call", "over-size", "not-utf8", "too-deep", "duplicate-key",
          "not-json", "not-an-object", "wrong-shape", "over-cap"].includes(problem);
        const known = unreadable || ["timeout", "not-found", "sign-in", "session-error", "session-crashed",
          "session-closed", "status-eval-dispatch-limit", "codex-home-failed", "no-thread-id", "no-conversation-id"].includes(problem)
          || /^status--?[0-9]{1,3}$/.test(problem);
        logEvent("warn", "lead.subscription-failed", { problem: known ? problem : "unknown" }, { now: clock() });
        const detail: LeadFailureDetail | null = problem === "timeout" ? (quiet === true ? "timeout-silent" : quiet === false ? "timeout-output" : null)
          : problem === "not-found" ? "not-installed" : problem === "sign-in" ? "sign-in" : null;
        const unknown = problem === "timeout" && subscriptionProvider === "gemini-subscription" && !keyFreeGemini;
        const reason = unreadable ? "malformed-reply" : "provider-error";
        finishStep({ state: "failed", failureReason: problem === "timeout" ? "timeout" : reason, settledMicrousd: unknown ? null : 0, unknownSpend: unknown, failureDetail: detail });
        queueStepLedger(null);
        if (problem === "timeout") return timedOut(unknown, detail);
        return fail(reason, leadFailureText(reason, detail), false, detail);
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
        return fail("provider-error", LEAD_FAILURE_COPY.lost, true, "lost");
      }
      return malformed("reportedCostUsd" in result ? result.reportedCostUsd : null);
    }
    const answer = { ...result.answer, calls: prepareLeadCalls(result.answer.calls, history, steps, crewTools.length > 0, only) };
    const halted = answer.stopReason === "refusal" || answer.stopReason === "max_tokens" || answer.stopReason === "schema_enforcement_failed";
    // The streamed reply's finished narration beside tool calls, once, secret-checked whole.
    // Final answers (calls.length === 0) are recorded once below after repair/shorten/secret checks so `answer: true`
    // is never emitted twice or recorded for a rejected draft.
    if (!controller.signal.aborted && answer.calls.length > 0 && answer.text !== "" && !halted && !(isQuick && quickStepEscalates(answer.calls))) {
      const said: LeadProgress = scanForSecrets(answer.text).length === 0 ? { kind: "text", turn: turnId, step: steps, text: answer.text, final: true } : { kind: "blocked", turn: turnId };
      if (direct) work.push(said); else if (said.kind === "blocked") blockPreview(); else progress(said);
      if (said.kind !== "blocked") persistWork(true);
    }
    // Ignore impossible token counts but retain the provider's own bill.
    if (direct && answer.tokensIn > requestBytes) return malformed(answer.reportedCostUsd);
    // The pinned math, or the provider's own reported charge when HIGHER.
    const stepSettled = direct
      ? Math.max(settleWithCache(price as NonNullable<typeof price>, answer, config.model), answer.reportedCostMicrousd ?? 0)
      : 0;
    const over = direct && settled + stepSettled > reserved;
    if (over || halted) {
      return store.transact(() => {
        finishStep({
          state: "failed",
          failureReason: over ? "over-budget" : answer.stopReason === "max_tokens" ? "over-cap" : "provider-error",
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
        if (over) return fail("over-reservation", LEAD_FAILURE_COPY.overReserved, false);
        if (answer.stopReason === "schema_enforcement_failed") return fail("provider-error", LEAD_FAILURE_COPY.invalidFormat, false);
        return answer.stopReason === "refusal"
          ? fail("refusal", LEAD_FAILURE_COPY.declined, false)
          : fail("max-tokens", LEAD_FAILURE_COPY.cutOff, false);
      });
    }
    // A paid answer is saved once the database is free, for as long as its turn may run, and never asked for again.
    await writeOrWait(store, () => finishStep({ state: "answered", tokensIn: answer.tokensIn, tokensOut: answer.tokensOut, settledMicrousd: stepSettled, replyBytes: Buffer.byteLength(answer.text, "utf8"),
      cacheReadTokens: answer.cacheReadTokens ?? null, cacheWriteTokens: answer.cacheWriteTokens ?? null,
      // v140: what the provider itself reported for this request (absent: unreported, kept NULL).
      modelReported: answer.modelReported ?? null, providerTurns: answer.providerTurns ?? null, reportedCostUsd: answer.reportedCostUsd ?? null,
      billingReported: answer.billingReported ?? null,
      // v158: the tools this step asked for, names only (responsive-chat.md §7.2), so the next latency call is data-driven.
      tools: answer.calls.map(one => one.name) }), deadlineLeft());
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

    // A quick step that asked for more than a read (including find_tools): discard its calls unrun and hand off
    // atomically to the main model with every joined message and all work completed so far intact.
    // Quick stays `running` until main durably takes over in one SQLite transaction (never "answered" with no answer).
    if (isQuick && quickStepEscalates(answer.calls)) {
      await closeLiveSubSession();
      const carriedWorkSeed = work.exportBeforeCurrentStep();
      const carriedWorkCheckpoint = carriedWorkSeed.entries.length > 0 && !input.automatic
        ? JSON.stringify(createLeadWorkLog({ asked: message, structured: true }, carriedWorkSeed).checkpoint(Math.max(0, clock().getTime() - turnStartedAt)))
        : null;
      const carriedStepsCompleted = Math.max(0, steps - 1);
      return await runLeadTurnOnce(input, {
        fromTurn: turnId,
        fromGeneration: started.generation,
        fromSettledMicrousd: settled,
        fromTokensIn: tokensIn,
        fromTokensOut: tokensOut,
        operatorMessageId: admitted.messageId,
        startedAtMs: turnStartedAt,
        hasJoinedMessage,
        own: dispatchTurn.own === true,
        heard,
        hasFinishedAnswer,
        joinedMessageIds: [...joinedSentMessageIds],
        joinedPhoneMessages: [...joinedPhoneMessages],
        operatorMessages: [...operatorMessages],
        carriedHistory: [...history],
        carriedDocument: document,
        carriedDataAnchor: dataAnchor,
        carriedContextData: lastDeliveredContextData,
        ...(activeAttachmentFiles === undefined ? {} : { carriedAttachmentFiles: activeAttachmentFiles }),
        carriedWorkSeed,
        carriedWorkCheckpoint,
        carriedActivity: withDetails(activitySummary(totalReads(), proposals, carriedStepsCompleted)),
        carriedStepsCompleted,
        carriedReads: totalReads(),
        carriedFinishedTools: [...carriedFinishedTools, ...dispatcher.finished],
      });
    }

    if (!decision && answer.calls.length === 0) {
      if (answer.text.trim() === "") return fail("malformed-reply", LEAD_FAILURE_COPY.empty, false);
      // "Here's the screenshot" with nothing attached or linked: one repair step to attach it or drop the claim; never the claim alone.
      const claim = unbacked(answer.text);
      if (claim !== null && !repaired && steps < maxSteps) {
        if (!controller.signal.aborted && scanForSecrets(answer.text).length === 0) {
          const draftSaid: LeadProgress = { kind: "text", turn: turnId, step: steps, text: answer.text, final: true };
          if (direct) work.push(draftSaid); else progress(draftSaid);
        }
        repaired = true;
        nextReason = "repair";
        const repairPrompt = deliverableRepair(claim);
        history.push(leadAssistantEntry(answer, []));
        history.push({ role: "operator", text: repairPrompt });
        pendingSubToolResults = [];
        pendingSubOperatorFollowUp = repairPrompt;
        pendingSubDataDelta = null;
        pendingSubJoinedMessages = [];
        continue;
      }
      const candidate = claim === null ? answer.text : dropDeliverableClaims(answer.text);
      if (replyLimit !== null && candidate.length > replyLimit && !shortened && steps < maxSteps) {
        if (!controller.signal.aborted && scanForSecrets(answer.text).length === 0) {
          const draftSaid: LeadProgress = { kind: "text", turn: turnId, step: steps, text: answer.text, final: true };
          if (direct) work.push(draftSaid); else progress(draftSaid);
        }
        shortened = true;
        nextReason = "shorten";
        const shortenPrompt = shortenAsk([{ field: "Your reply", limit: replyLimit, length: candidate.length }]);
        history.push(leadAssistantEntry(answer, []));
        history.push({ role: "operator", text: shortenPrompt });
        pendingSubToolResults = [];
        pendingSubOperatorFollowUp = shortenPrompt;
        pendingSubDataDelta = null;
        pendingSubJoinedMessages = [];
        continue;
      }
      // Step boundary (no tool calls): record this accepted finished answer whole before taking any joinable messages.
      if (scanForSecrets(candidate).length === 0) {
        hasFinishedAnswer = true;
        const finishedSay: LeadProgress = { kind: "text", turn: turnId, step: steps, text: candidate, final: true, answer: true };
        if (direct) work.push(finishedSay); else progress(finishedSay);
        persistWork(true);
        const beforeJoin = guard(await revalidated());
        if (beforeJoin !== null) return beforeJoin;
        const joined = tryJoinAtBoundary();
        if (joined.length > 0) {
          history.push(leadAssistantEntry(answer, [], candidate));
          for (const one of joined) history.push({ role: "operator", text: one.programText ?? one.text });
          pendingJoinedToSend.push(...joined);
          repaired = false;
          shortened = false;
          pendingSubToolResults = [];
          pendingSubOperatorFollowUp = undefined;
          pendingSubDataDelta = null;
          pendingSubJoinedMessages = joined.map(one => one.programText ?? one.text);
          continue;
        }
      }
      reply = candidate;
      break;
    }
    if (answer.calls.length > LEAD_MAX_CALLS_PER_STEP) return fail("malformed-reply", LEAD_FAILURE_COPY.unusable, false);
    if (answer.calls.some(call => hasSecretInDecodedValue(call.args))) return fail("secret-refused", LEAD_FAILURE_COPY.secretRead, false);
    const replay: typeof answer.calls = [];
    const results: typeof pendingSubToolResults = [];
    const foundBeforeStep = direct ? new Set(findTools.found) : null;
    for (const [index, call] of answer.calls.entries()) {
      if (index > 0) {
        const changed = guard(await revalidated());
        if (changed !== null) return changed;
      }
      const handled = hasJoinedMessage
        ? await withActor({ account: who.name, lead: true }, () => dispatcher.call(call, { step: steps, index, advertised: advertisedNames }))
        : await dispatcher.call(call, { step: steps, index, advertised: advertisedNames });
      if ("ended" in handled) return handled.ended;
      const resultJson = handled.result;
      const saved = handled.refused ? { id: call.id, name: REFUSED_LEAD_TOOL, args: {} } : call;
      replay.push(saved);
      results.push({ callId: saved.id, name: saved.name, result: resultJson });
      persistWork(true);
      if (decision) break;
    }
    if (decision) { reply = decision(); break; }
    history.push(leadAssistantEntry(answer, replay));
    for (const result of results) history.push({ role: "tool", ...result });
    pendingSubToolResults = results;
    // After tools run, emit a deterministic DATA DELTA only when state actually changed since the last snapshot;
    // Step 1's full DATA stays byte-identical and unchanged steps append zero bytes.
    const freshSnapshot = input.alone ? null : buildContextSnapshot(clock(), admitted.messageId);
    const stepDelta = freshSnapshot && leadContextDelta(lastDeliveredContextData, freshSnapshot.data);
    if (freshSnapshot && stepDelta) {
      if (hasSecretInDecodedValue(freshSnapshot.data) || scanForSecrets(stepDelta.document).length > 0) {
        return fail("secret-refused", LEAD_FAILURE_COPY.secretRead, false);
      }
      heard.read = true;
      history.push({ role: "data_delta", document: stepDelta.document });
      lastDeliveredContextData = freshSnapshot.data;
      pendingSubDataDelta = stepDelta.document;
    }
    // Step boundary (after tool results): take any joinable waiting messages in this thread from this person.
    const beforeJoin = guard(await revalidated());
    if (beforeJoin !== null) return beforeJoin;
    const joined = tryJoinAtBoundary();
    if (joined.length > 0) {
      for (const one of joined) history.push({ role: "operator", text: one.programText ?? one.text });
      pendingJoinedToSend.push(...joined);
      pendingSubJoinedMessages.push(...joined.map(one => one.programText ?? one.text));
    }
    if (foundBeforeStep !== null) {
      const newlyFound = [...findTools.found]
        .filter(name => !foundBeforeStep.has(name))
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
  const activity = `${activitySummary(totalReads(), proposals, totalSteps(), cacheKnown && tokensIn > 0 ? Math.min(1, cacheRead / tokensIn) : null)}${routed === null ? "" : ` · ${routed}`}`;
  // One write (finding 12): settle, debit, promote the drafts, append the assistant text.
  const said = { text: reply, activity: withDetails(activity), work: savedWork() };
  const outcome = { state: "answered" as const, settledMicrousd: settled, tokensIn, tokensOut };
  const postAnswer = () => store.finalizeLeadTurn(turnId, started.generation, { ...outcome, message: said }, now);
  const postCrewUpdate = () => store.transact(() => {
    const news = crewChanges(store, thread.id, who.name, who.repos, input.crewFacts, lastDeliveredContextData, lastAct);
    const post = input.alone ? input.look || dispatcher.changed() : input.metCommitment || proposals || news.acted || news.changed.length || dispatcher.changed()
      || store.handle.prepare("SELECT 1 FROM lead_ask WHERE turn=?").get(turnId)
      || store.handle.prepare("SELECT 1 FROM lead_turn_page_ref WHERE turn=? LIMIT 1").get(turnId);
    if (!post) return store.finalizeLeadTurn(turnId, started.generation, { ...outcome, quietWork: checkpointWork() }, now);
    if (!stillOurs()) return false;
    store.appendLeadMessage({ thread: thread.id, turn: turnId, role: "operator", text: message, activity: automaticTitle() }, now);
    if (!postAnswer()) throw Error("Crew update lost its turn.");
    for (const change of news.changed) store.recordAction({ ...change, at: now.toISOString(), source: "work" });
    return true;
  });
  const replaceDraft = () => store.transact(() => {
    if (!postAnswer()) return false;
    const job = drafting.chat?.card.id ?? drafting.replan;
    if (job && !prior) {
      replaceSuggestion(store, who.name, job, replacement, now);
      return true;
    }
    const old = store.getLeadProposal(prior!.id);
    if (old?.state !== "pending" || old.payload["stamp"] !== prior!.stamp)
      store.casLeadProposal(replacement!, "pending", "expired", null, null, now);
    else {
      store.casLeadProposal(old.id, "pending", "expired", who.name, { replacement }, now);
      if (job) replaceSuggestion(store, who.name, job, replacement, now);
    }
    return true;
  });
  const finalized = await writeOrWait(store, replacement ? replaceDraft : crew ? postCrewUpdate : postAnswer, deadlineLeft());
  if (!finalized) return interruptedFor(turnId);
  if (joinedPhoneMessages.length > 0) {
    try { notifyPhoneAnswersForTurn(store, turnId, now); } catch { /* notification is advisory */ }
  }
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
  if (sessionDataKey !== null && nextSessionDataState !== null && !hasJoinedMessage) {
    setSessionDataState(store, sessionDataKey, nextSessionDataState);
  }
  return { ok: true, turn: turnId, reply, activity, proposals, steps: totalSteps(), stoppedAtCap, settledMicrousd: settled };
  } finally {
    if (!sharedThread) unregisterRunningLeadTurn(turnId, started.generation);
    // Only a message taken and never sent needs a write here: an ordinary answer never waits on a busy database to end.
    if (pendingJoinedToSend.length > 0) requeueUnsentJoinedMessages(store, turnId);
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
