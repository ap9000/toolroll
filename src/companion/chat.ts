import { z } from "zod";
import { personSetup, readSetup } from "../task-setup.js";
import { workflowCardData } from "../workflow-card-data.js";
import { visibleProposal } from "../chat-task-actions.js";
import { pendingAdvice, confirmAndDispatchConsultation, declineConsultation } from "../lead-consultation.js";
import { authorizePhoneCard, authorizePhoneChange, taskNeedsLive, protectedProject } from "./phone-policy.js";
import { planApprovalFor, PLAN_UNAVAILABLE } from "../plan-approval.js";
/**
 * Lead chat from a paired iPhone (ADR 0006, Slice 1): read a thread, send a message, watch a reply being written.
 *
 * Every call runs for one paired device's account, in this process (never a loopback HTTP request, never as this
 * computer's local owner), and is admitted explicitly here:
 *  - the device still stands (daemon + `stands`), and the account is an approver — a viewer gets `not_approver`, never a
 *    read of anyone's conversation;
 *  - a thread is the central conversation, one admitted project or one task's family thread, keyed by the family's root, exactly the thread
 *    the console's task chat speaks in; a task the account can't see is `not_found`; a read never opens a thread;
 *  - a send is validated in a fixed order before anything is written (text and secrets; the durable receipt; the
 *    per-device and per-account minute and hour limits; then the conversation is resolved — which may start a session —
 *    and the message, its origin and receipt and a ledger line are one queue transaction), and always waits in the
 *    person's queue: the queue runs it as the lead's own work (no person's authority, no workbench look, no instant
 *    actions), and re-proves the iPhone before every step;
 *  - every watch record and every read fits its frame budget whole, the RPC envelope included.
 *
 * Attachments (Slice 2, companion/attachments.ts): an iPhone uploads each file first (resumable, checked on the Mac), then
 * names the finished ones in `chat.send`; a send's identity includes them (by id, in order), its durable receipt is
 * looked up before their readiness (a replay after they were consumed still answers with the same message), and they
 * become the message's in the same transaction as its queue row. `chat.read` lists each message's attachments and the
 * lead's result images; `chat.attachment.read` returns one in pieces only through a row this account may see now (its
 * own live thread, the task still visible), result images re-verified from their saved record on every read.
 *
 * Nothing here confirms a card, approves, accepts, lands or ships: cards are read-only in Slice 1, and those acts stay on
 * the passkey verbs (daemon.ts Gate 2) and the Mac.
 */
import { conversation as crewConversation, crewPage, type CrewPageOptions } from "../crew/conversation.js";
import { leadOpening } from "../thread-opening.js";
import { phoneProjects } from "./projects.js";
import { TeamLeads } from "../team-leads.js";
import { LEAD_STARTER_PRESETS, type TeamExecute } from "../team-contract.js";
import { leadConfigFor } from "../project-lead.js";
import { createHash } from "node:crypto";
import { sipsThumbnail, ThumbnailPool } from "../canvas-reads.js";
import { verifyResultImage } from "../chat-evidence.js";
import { resolveChannelLead } from "../chat-channel.js";
import { isDirectChatProvider } from "../converse.js";
import { taskResultOf } from "../engine-reads.js";
import { effectiveCheckLevel } from "../check-levels.js";
import { publicChatText } from "../chat-display.js";
import { sharedActionPayload, workflowOperation } from "../chat-actions.js";
import { projectReplyPages } from "../lead-pages.js";
import { crewLines } from "../crew/change.js";
import { crewSwitchNeedsLive } from "../crew/passkey.js";
import { newTaskSent } from "../lead-sent.js";
import { CrewShareError, takesEveryone } from "../crew/everyone.js";
import { prepareReplyWindow, REPLY_CARDS, REPLY_TASK_FINGERPRINT, replyTaskStatus } from "../lead-reply-status.js";
import { APP_CARD_BYTES, leadChatOf, phoneCardDisplay, type PhoneCardDisplay } from "../engine-chat.js";
import { scanForSecrets } from "../evidence.js";
import { leadNameOf } from "../lead-identity.js";
import { abortRunningLeadTurn, flushRunningTurnWorkForStop, livePersonalTurnFor, waitingDetailForRow } from "../lead-join.js";
import { leadFailureText } from "../lead-failure-copy.js";
import { fitWork, WAITING_FOR_ANSWER, type LeadWork } from "../lead-work.js";
import { CARD_SUPERSEDED, confirmLeadProposal, dismissLeadProposal, phoneCardActOf, phoneCardSuperseded, phoneConfirmable, provedCardOf, settleProvedCard, type PhoneCardAct } from "../lead-doors.js";
import { LEAD_MESSAGE_MAX_CHARS } from "../lead.js";
import type { LeadQueueContext, LeadQueueRow, PersonalQueue } from "../lead-queue.js";
import type { VerifiedApprover } from "../principal.js";
import { ActLimits, CHAT_SEND_LIMITS, deviceActors, deviceReceipts, EngineError, idempotencyKeyOf, onlyKeys, refuse, resultRunOf, TASK_ID } from "../engine-service.js";
import { chatSnapshot } from "../server/live.js";
import { chatRecovery, decisionsFor, type LiveTurn } from "../server/chat-projection.js";
import type { ServerRuntime } from "../server/runtime.js";
import type { DemoLead } from "../demo.js";
import { LEAD_JOIN_PENDING_PREFIX, LEAD_JOIN_SENT_PREFIX, LEAD_STOPPED_NOTICE, LEAD_THREAD, type LeadProposal, type LeadThread, type LeadThreadScope, type LeadTurn, type Store, type TaskFamily } from "../store.js";
import { changeReadableOnPhone } from "../workflow-terms.js";
import { chatDestinations, type PhoneDestination } from "./chat-destinations.js";
import { chatKeysOf, chatReceiptOf } from "./chat-origin.js";
import type { PairedDevicePrincipal } from "./daemon.js";
import { deviceAccountStands, getPairedDevice } from "./store.js";
import { ATTACHMENT_CHUNK_BYTES, ATTACHMENT_LIMITS, AttachmentError, AttachmentFiles, attachmentRow, attachmentsOfMessages, createChatAttachments, isAttachmentId,
  phoneAttachmentOf, sanitizeAttachmentName, sweepChatAttachments, uploadPromiseOf, type ChatAttachments, type PhoneAttachment } from "./attachments.js";

/** A refusal the phone sees as an RPC error code (daemon.ts sends `{code, message}`). */
export const CompanionChatError = EngineError;
export type CompanionChatError = EngineError;

export interface CompanionChatHandlers {
  chatRead: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => Promise<unknown> | unknown;
  chatReorder: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => boolean;
  /** Removes the person's own message while it still waits: false once the lead has read it. */
  chatQueuedRemove: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => boolean;
  chatStop: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => boolean;
  /** New conversation: this place's conversation moves to Earlier, words kept; the next message starts a fresh one. */
  chatNew: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => { ok: true; past: number | null };
  /** Leads on this server (team.leads.v1), present only when it runs them. */
  teamLeads?: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => Promise<unknown>;
  teamLeadCreate?: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => Promise<unknown>;
  chatSend: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => Promise<unknown> | unknown;
  chatCardConfirm: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => Promise<unknown> | unknown;
  chatCardDismiss: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => Promise<unknown> | unknown;
  chatWatchSubscribe: (
    principal: PairedDevicePrincipal,
    params: Record<string, unknown>,
    emit: (record: Buffer) => void,
    end?: (reason?: "denied") => void,
  ) => { ok: true; unsubscribe: () => void } | { ok: false; code: string; message: string };
  /** Attachments (Slice 2): present only when this Mac keeps them (a file database); device.hello then says chat.attach.v1. */
  attachments?: {
    uploadBegin: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown;
    uploadPart: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown;
    uploadFinish: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown;
    uploadCancel: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown;
    attachmentRead: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => Promise<unknown>;
  };
}

type CompanionChatRuntime = Pick<ServerRuntime, "store" | "clock" | "familyOf" | "visible" | "managedRepos" | "chatEnablement"> & Partial<Pick<ServerRuntime, "runVisible">>;

export interface CompanionChatDeps {
  directChat?: import("./direct-chat.js").CompanionDirectChat;
  runtime: CompanionChatRuntime;
  /** The personal queue every send waits in, and a way to have it look now. */
  queue: { queue: PersonalQueue; kick: () => void };
  /** The console's running replies, by thread (render-chat.ts LiveTurn): a watch follows the one in its thread. */
  liveTurns: Map<number, LiveTurn>;
  /** The workspace's live bus: a wake-up when anything is written; a watch re-reads its thread on it. */
  subscribeBus?: (listener: () => void) => () => void;
  /** `toolroll demo`'s scripted lead (central thread), when this is a demo database. */
  demoLead?: () => DemoLead | null;
  nowMs?: () => number;
  /** How often a watch re-reads with no wake-up (ms). */
  watchPollMs?: number;
  /** A demo reply's pace, one word per this many ms. */
  demoWordMs?: number;
  /** Where attachment bytes are kept (beside the database), or null: no attachments here (an in-memory database). */
  attachmentsRoot?: string | null;
  /** Where results' saved images live (the lead's own images, re-verified on every read). */
  evidenceRoot?: string;
  /** Test seam: the thumbnail maker (sips on macOS). */
  thumbnail?: (image: Buffer) => Promise<{ bytes: Buffer; mime: "image/png" | "image/jpeg" }>;
  /** Called after a card confirmation or dismissal commits so live console/watches refresh immediately. */
  onMutated?: () => void;
  /** Leads (team-leads.ts), when this server runs them: the phone lists them and adds one through the same operations. */
  team?: TeamExecute;
}

/** Each watch record, whole, must fit one frame with room to spare (framing.ts LiveWatchBuffer drops a bigger one). */
export const CHAT_WATCH_RECORD_BYTES = 56_000;
/** A whole chat.read response, the RPC envelope included. */
export const CHAT_READ_BYTES = 512 * 1024;
/** What a viewer sees instead of a conversation. */
export const CHAT_NOT_APPROVER = "The lead talks with approvers. Ask an approver to change your role.";

const MESSAGES_READ = 40;
const CARD_LINES = 40;
const CARD_LINE_CHARS = 2_000;
const CARD_WORDS_CHARS = 1_000;
const WATCH_STEPS = 8;
const WATCH_TOOLS = 12;
const WATCH_LABEL_CHARS = 120;
const WATCH_STATUS_CHARS = 160;
const WATCH_TEXT_CHARS = 40_000;
/** A chat watch re-reads with no wake-up this often: only a missed signal waits for it. */
/** The rows of one saved answer, and of the running one (lead-work.ts): the oldest go first. */
const READ_WORK_BYTES = 8 * 1024, READ_TRANSCRIPT_WORK_BYTES = 64 * 1024, WATCH_WORK_BYTES = 24 * 1024;
const hasTranscriptParts = (work: LeadWork): boolean =>
  work.parts.some(part => part.kind === "message" || (part.kind === "say" && part.answer === true));
const CHAT_WATCH_SAFETY_NET_MS = 15_000;

type ThreadAsked = { kind: "lead" } | { kind: "project"; project: string } | { kind: "task"; task: string };
type ThreadResolved = { project?: { id: string; name: string }; scope: LeadThreadScope; key: string; family: TaskFamily | null };
type Delivery = { state: "saved" | "waiting" | "replying" | "answered" | "stopped" | "no_answer" | "not_sent" | "uncertain"; detail: string | null };

const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");
const clip = (text: string, chars: number): string => (text.length <= chars ? text : text.slice(0, chars));

/** `{ thread: { kind: "past", id } }`: an earlier conversation's id (chat.read only), or null for any other thread. */
function pastParam(params: Record<string, unknown>): number | null {
  const thread = params["thread"];
  if (thread === null || typeof thread !== "object" || Array.isArray(thread) || (thread as Record<string, unknown>)["kind"] !== "past") return null;
  const id = (thread as Record<string, unknown>)["id"];
  if (Object.keys(thread).length !== 2 || typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) throw new CompanionChatError("invalid_params", "thread must name an earlier conversation");
  return id;
}

function threadParam(params: Record<string, unknown>): ThreadAsked {
  const thread = params["thread"];
  if (thread === null || typeof thread !== "object" || Array.isArray(thread)) throw new CompanionChatError("invalid_params", "thread is required");
  const asked = thread as Record<string, unknown>;
  if (asked["kind"] === "lead" && Object.keys(asked).length === 1) return { kind: "lead" };
  if (asked["kind"] === "project" && typeof asked["project"] === "string" && /^p[0-9a-f]{16}$/.test(asked["project"]) && Object.keys(asked).length === 2)
    return { kind: "project", project: asked["project"] };
  if (asked["kind"] === "task" && typeof asked["task"] === "string" && TASK_ID.test(asked["task"]) && Object.keys(asked).length === 2) return { kind: "task", task: asked["task"] };
  throw new CompanionChatError("invalid_params", "thread must be the lead conversation, a project or one task");
}

/** The canonical identity of one send (F5): what was asked, where, with what. The same key with another hash conflicts. */
/** The crew couldn't have its copy, so nothing was sent. */
function shared<T>(send: () => T): T {
  try { return send(); } catch (error) { throw error instanceof CrewShareError ? new CompanionChatError("refused", error.message) : error; }
}

function chatRequestHash(thread: LeadThreadScope, text: string, context: LeadQueueContext | null, attachments: readonly string[] = []): string {
  return createHash("sha256").update(JSON.stringify({ v: 1, thread: thread.kind, family: thread.kind === "lead" ? null : thread.key, text, attachments, context })).digest("hex");
}

/** A send's `attachments`: absent, or 1 to 19 distinct attachment ids (4 photos, 3 files and their PDFs' pages). */
function attachmentsParam(params: Record<string, unknown>): string[] {
  const raw = params["attachments"];
  if (raw === undefined) return [];
  const most = ATTACHMENT_LIMITS.imagesPerMessage + ATTACHMENT_LIMITS.filesPerMessage * (1 + ATTACHMENT_LIMITS.pagesPerPdf);
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > most || !raw.every(isAttachmentId) || new Set(raw).size !== raw.length) {
    throw new CompanionChatError("invalid_params", `attachments must be 1 to ${most} distinct attachment ids`);
  }
  return raw as string[];
}

/** How a queued operator message reads on the phone. */
function deliveryOf(
  store: Store,
  row: LeadQueueRow,
  ahead: boolean,
  liveTurn: LeadTurn | null = null,
  threadWaitingRows?: readonly LeadQueueRow[],
): Delivery {
  switch (row.status) {
    case "queued": {
      const detail = waitingDetailForRow(store, row, liveTurn, threadWaitingRows);
      if (detail !== null) return { state: "waiting", detail };
      return ahead ? { state: "waiting", detail: WAITING_FOR_ANSWER } : { state: "saved", detail: null };
    }
    case "running": return { state: "replying", detail: null };
    case "answered":
      if (
        liveTurn !== null
        && row.turnId === liveTurn.id
        && (row.runner?.startsWith(LEAD_JOIN_PENDING_PREFIX) === true || row.runner?.startsWith(LEAD_JOIN_SENT_PREFIX) === true)
      ) {
        return { state: "replying", detail: null };
      }
      return { state: "answered", detail: null };
    case "uncertain": return { state: "uncertain", detail: row.error ?? "Delivery could not be confirmed. Nothing was sent again." };
    default:
      // "Not sent" is reserved strictly for messages that never reached a turn (`turnId === null`).
      if (row.status === "failed" && row.turnId !== null) {
        const turn = store.getLeadTurn(row.turnId);
        if (turn?.failureReason === "stopped") {
          return { state: "stopped", detail: row.error ?? LEAD_STOPPED_NOTICE };
        }
        return {
          state: "no_answer",
          detail: row.error ?? leadFailureText(turn?.failureReason ?? null, turn?.failureDetail ?? null),
        };
      }
      return { state: "not_sent", detail: row.error ?? "It was not sent." };
  }
}

/**
 * A running reply as one bounded watch record: every collection and field capped, then the text cut until the whole
 * record fits. A record that still can't fit is a `changed` (the phone reads the thread again).
 */
export function chatTurnRecord(key: string, seq: number, turn: number, snapshot: ReturnType<typeof chatSnapshot>): Record<string, unknown> {
  const steps = snapshot.steps.slice(-WATCH_STEPS).map(step => ({
    tools: step.toolCalls.slice(-WATCH_TOOLS).map(tool => ({ label: clip(tool.label, WATCH_LABEL_CHARS), state: tool.state })),
  }));
  const record: Record<string, unknown> = {
    ...(snapshot.stepStartedAt === undefined ? {} : { stepStartedAt: snapshot.stepStartedAt }),
    ...(snapshot.automatic ? { automatic: true } : {}),
    k: "turn", thread: key, turn, seq, phase: snapshot.phase, status: clip(snapshot.status, WATCH_STATUS_CHARS),
    text: clip(snapshot.text, WATCH_TEXT_CHARS), steps, done: snapshot.done, ok: snapshot.ok,
    ...(snapshot.work === undefined ? {} : { work: fitWork(snapshot.work, WATCH_WORK_BYTES) }), ...(snapshot.startedAt === undefined ? {} : { startedAt: snapshot.startedAt }),
  };
  if (snapshot.text.length > WATCH_TEXT_CHARS) record["truncated"] = true;
  let text = record["text"] as string;
  while (bytesOf(record) > CHAT_WATCH_RECORD_BYTES && text.length > 0) {
    text = text.slice(0, Math.floor(text.length / 2));
    record["text"] = text;
    record["truncated"] = true;
  }
  if (bytesOf(record) > CHAT_WATCH_RECORD_BYTES) record["steps"] = [];
  return bytesOf(record) <= CHAT_WATCH_RECORD_BYTES ? record : { k: "changed", thread: key, seq };
}

/** An approval card's road on the phone (lead-doors.ts phoneCardActOf): the passkey verb, bound to the card's own terms. */
type PhoneApprovalAct = Extract<PhoneCardAct, { kind: "approve" | "accept" | "resume" }>;
type PhoneCard = { workflowDraft?: ReturnType<typeof workflowCardData>; setup?: import("../contracts/engine-api.js").LeadChatCard["setup"]; crew?: import("../contracts/engine-api.js").LeadChatCard["crew"]; sent?: import("../contracts/engine-api.js").LeadChatCard["sent"]; destination?: PhoneDestination; targets?: PhoneDestination[]; card?: import("../contracts/chat-card.js").ChatCard; data?: true; workflow?: boolean; taskPath?: string; taskCurrent?: string; taskHeadline?: string; taskNeed?: LeadProposal["taskNeed"]; display?: PhoneCardDisplay; direct?: { receipt?: string; message?: string; agent?: string; reply: boolean; queued?: boolean; held?: boolean; stamp?: string; threadId?: string }; id: number; kind: string; label: string; state: string; lines: string[]; said: string | null; note: string | null; task: string | null; truncated?: true; canConfirm?: boolean; actionLabel?: string;
  /** An approval card: which passkey verb and exactly what it binds (task and plan digest; task, run and receipt; task and
   * stopped attempt). The card settles on the Mac once a proof for exactly that exists. */
  act?: PhoneApprovalAct;
  /** A tap card that also needs this phone's approvals unlocked (a steer Resume). */
  unlock?: true };
/** An attachment as a read lists it: one of the person's files (`id` its attachment id) or one of the lead's result
 * images (`id` = `evidence:<turn>:<ordinal>`). */
type PhoneFile = PhoneAttachment & { caption?: string };
type PhoneMessage = { crew?: { board: number; job: string }; setup?: import("../contracts/task-setup.js").TaskSetup; pageRefs?: import("../contracts/engine-api.js").LeadPageRef[]; work?: LeadWork; automatic?: true; updateTitle?: string; earlierUpdate?: true; details?: string[]; id: number; role: "operator" | "assistant"; text: string; truncated?: true; createdAt: string; activity: string | null; key?: string; delivery?: Delivery; cards: PhoneCard[];
  attachments?: PhoneFile[]; ask?: PhoneAsk };
/** The question a reply asks its owner; its choices are tappable only while it is open. */
type PhoneAsk = { turn: number; question: string; options: string[]; open: boolean };

/** Every field a read keeps has a ceiling, so no single field can carry a response past its budget. */
const READ_LIMITS = { cards: 8, cardBytes: APP_CARD_BYTES, label: 200, kind: 40, state: 20, task: 200, activity: 200, detail: 300, key: 64, createdAt: 40,
  leadName: 80, problem: 500, title: 300, threadKey: 220, attachments: 24, askOptions: 8, askOption: 300, filename: 120, caption: 300 } as const;

/** One listed attachment, every field capped. */
const boundedFile = (file: PhoneFile): PhoneFile => ({
  id: clip(file.id, 64), kind: file.kind, mime: clip(file.mime, 40), bytes: file.bytes, sha256: clip(file.sha256, 64), filename: clip(file.filename, READ_LIMITS.filename),
  ...(file.caption === undefined ? {} : { caption: clip(file.caption, READ_LIMITS.caption) }), ...(file.unavailable === true ? { unavailable: true as const } : {}),
});
/** What a card that can't be shown here whole says instead of its terms (it never has an action on the phone). */
const CARD_OPEN_PLAN = "Open the task to read the whole plan and approve it.";
const CARD_OPEN_RESULT = "Open the task to read the whole result and accept it.";
export const CARD_UNAVAILABLE = "Too long to show here.";

/** A card, bounded: every field capped. A card cut anywhere says so and loses its actions; a
 * card still too big after that is replaced whole by an unavailable card — never terms in part beside an action. */
function boundedCard(card: PhoneCard): PhoneCard {
  const head = {
    ...(card.destination ? { destination: card.destination } : {}),
    ...(card.taskPath && card.taskPath.length <= READ_LIMITS.detail ? { taskPath: card.taskPath } : {}),
    ...(card.taskCurrent && card.taskCurrent.length <= READ_LIMITS.task ? { taskCurrent: card.taskCurrent } : {}),
    ...(card.taskHeadline === "Needs you" && card.taskNeed ? {
      taskNeed: { ...card.taskNeed, sentence: clip(card.taskNeed.sentence, 300), action: clip(card.taskNeed.action, 60) },
    } : {}),
    ...(card.taskHeadline ? { taskHeadline: clip(card.taskHeadline, 24) } : {}),
    id: card.id, kind: clip(card.kind, READ_LIMITS.kind), label: clip(card.label, READ_LIMITS.label), state: clip(card.state, READ_LIMITS.state),
    task: card.task === null ? null : clip(card.task, READ_LIMITS.task), ...(card.setup && { setup: card.setup }), ...(card.crew && { crew: card.crew }), ...(card.sent && { sent: { ...card.sent, name: clip(card.sent.name, READ_LIMITS.label), task: clip(card.sent.task, READ_LIMITS.task) } }) };
  // The engine already fitted the larger envelope. Never turn a view or its saved words into a task shortcut.
  if (card.data) {
    const info = { ...head, data: true as const, lines: card.lines, said: null, note: null, ...(card.card ? { card: card.card, targets: card.targets } : {}) };
    return bytesOf(info) <= READ_LIMITS.cardBytes ? info : { ...head, data: true, lines: ["This view is too long."], said: null, note: null };
  }
  const unavailable: PhoneCard = { ...head, lines: [], said: null, note: CARD_UNAVAILABLE, truncated: true };
  // A layout too long to show whole is left out, never cut, and an action never stands without the words it acts on: the
  // approval sheet names the task and digest only, so a plan or result whose terms aren't on the card opens its task
  // instead, where they're all shown. A one-tap card loses its action the same way.
  if (card.workflow) return { ...head, ...(card.workflowDraft && { workflowDraft: card.workflowDraft }), workflow: true, lines: [], said: null, note: null };
  const wanted = card.display;
  const display = wanted !== undefined && wanted.title.length <= CARD_LINE_CHARS && (wanted.context?.length ?? 0) <= CARD_LINE_CHARS
    && wanted.lines.length <= CARD_LINES && wanted.lines.every(line => line.length <= CARD_LINE_CHARS) ? wanted : undefined;
  const oneTap = card.canConfirm === true;
  const cut = (oneTap && wanted !== undefined && display === undefined) || card.kind.length > READ_LIMITS.kind || card.label.length > READ_LIMITS.label || card.state.length > READ_LIMITS.state
    || (card.task?.length ?? 0) > READ_LIMITS.task || card.lines.length > CARD_LINES || card.lines.some(line => line.length > (card.direct ? 4000 : CARD_LINE_CHARS))
    || (card.said?.length ?? 0) > CARD_WORDS_CHARS || (card.note?.length ?? 0) > CARD_WORDS_CHARS;
  const unread = (shown: PhoneCard["display"]) => (card.act?.kind === "approve" || card.act?.kind === "accept") && !shown?.lines.length;
  const opensTask = (kept: PhoneCard): PhoneCard => {
    const { display: _display, act: _act, ...rest } = kept;
    return { ...rest, note: card.act?.kind === "accept" ? CARD_OPEN_RESULT : CARD_OPEN_PLAN };
  };
  const actionLabel = typeof card.actionLabel === "string" && card.actionLabel.trim() !== "" ? clip(card.actionLabel.trim(), 60) : undefined;
  // ADR 0006 F7: a cut/truncated card NEVER carries an action on the phone.
  const bounded: PhoneCard = cut || card.truncated === true
    ? { ...head, lines: card.lines.slice(0, CARD_LINES).map(line => clip(line, CARD_LINE_CHARS)), said: card.said === null ? null : clip(card.said, CARD_WORDS_CHARS),
      note: card.note === null ? null : clip(card.note, CARD_WORDS_CHARS), truncated: true }
    : { ...head, lines: card.lines, said: card.said, note: card.note,
      ...(display ? { display } : {}),
      ...(card.direct ? { direct: card.direct } : {}),
      ...(card.canConfirm === true ? { canConfirm: true } : {}),
      ...(actionLabel === undefined ? {} : { actionLabel }),
      // An approval act carries ids and digests only: one too long to be what the Mac makes is left off (never cut).
      ...(card.act !== undefined && card.act.task.length <= READ_LIMITS.task && (card.act.kind !== "approve" || card.act.digest.length <= 128)
        && (card.act.kind !== "accept" || card.act.receiptDigest.length <= 128) ? { act: card.act } : {}),
      ...(card.unlock === true && card.canConfirm === true ? { unlock: true as const } : {}) };
  if (!cut && card.truncated !== true && unread(display)) return boundedCard(opensTask(bounded));
  if (bytesOf(bounded) <= READ_LIMITS.cardBytes) return bounded;
  if (unread(undefined) && bounded.display !== undefined) return boundedCard(opensTask(bounded));
  if (bounded.display === undefined || oneTap) return unavailable;
  const { display: _extra, ...plain } = bounded;
  return bytesOf(plain) <= READ_LIMITS.cardBytes ? plain : unavailable;
}

/** A message with every field but its text capped (the text is cut, last, only when one message alone is too big). */
/** A choice is sent back as the person's own words, so one cut short could not be answered with: it shows, closed. */
function boundedAsk(ask: PhoneAsk): PhoneAsk {
  const options = ask.options.slice(0, READ_LIMITS.askOptions).map(one => clip(one, READ_LIMITS.askOption));
  return { turn: ask.turn, question: clip(ask.question, READ_LIMITS.problem), options, open: ask.open && options.every((one, at) => one === ask.options[at]) };
}

function boundedMessage(message: PhoneMessage): PhoneMessage {
  return {
    id: message.id, role: message.role, text: message.text, ...(message.truncated === true ? { truncated: true as const } : {}),
    ...(message.pageRefs ? { pageRefs: message.pageRefs.slice(0, 48).map(({ id, latest, options, revision }) => ({ id, latest, options, revision })) } : {}),
    ...(message.automatic ? { automatic: true } : {}),
    ...(message.setup ? { setup: message.setup } : {}), ...(message.crew ? { crew: { board: message.crew.board, job: clip(message.crew.job, READ_LIMITS.title) } } : {}),
    ...(message.updateTitle ? { updateTitle: clip(message.updateTitle, READ_LIMITS.label) } : {}),
    ...(message.earlierUpdate ? { earlierUpdate: true } : {}),
    ...(message.work === undefined ? {} : { work: fitWork(message.work, hasTranscriptParts(message.work) ? READ_TRANSCRIPT_WORK_BYTES : READ_WORK_BYTES) }),
    ...(message.details?.length ? { details: message.details.slice(-WATCH_STEPS * WATCH_TOOLS).map(line => clip(line, WATCH_LABEL_CHARS)) } : {}),
    createdAt: clip(message.createdAt, READ_LIMITS.createdAt), activity: message.activity === null ? null : clip(message.activity, READ_LIMITS.activity),
    ...(message.key === undefined ? {} : { key: clip(message.key, READ_LIMITS.key) }),
    ...(message.delivery === undefined ? {} : { delivery: { state: message.delivery.state, detail: message.delivery.detail === null ? null : clip(message.delivery.detail, READ_LIMITS.detail) } }),
    cards: message.cards.slice(0, READ_LIMITS.cards).map(boundedCard),
    ...(message.ask === undefined ? {} : { ask: boundedAsk(message.ask) }),
    ...(message.attachments === undefined || message.attachments.length === 0 ? {} : { attachments: message.attachments.slice(0, READ_LIMITS.attachments).map(boundedFile) }),
  };
}

/** The thread's own fields, capped. */
function boundedHead(head: Record<string, unknown>): Record<string, unknown> {
  const text = (value: unknown, chars: number): unknown => (typeof value === "string" ? clip(value, chars) : value);
  const thread = head["thread"] !== null && typeof head["thread"] === "object" ? head["thread"] as Record<string, unknown> : null;
  return {
    ...head,
    ...(head["key"] === undefined ? {} : { key: text(head["key"], READ_LIMITS.threadKey) }),
    ...(head["leadName"] === undefined ? {} : { leadName: text(head["leadName"], READ_LIMITS.leadName) }),
    ...(head["problem"] === undefined ? {} : { problem: text(head["problem"], READ_LIMITS.problem) }),
    ...(thread === null ? {} : { thread: { ...thread, ...(thread["task"] === undefined ? {} : { task: text(thread["task"], READ_LIMITS.task) }),
      ...(thread["title"] === undefined ? {} : { title: text(thread["title"], READ_LIMITS.title) }) } }),
  };
}

/**
 * The read, bounded by bytes with its RPC envelope (≤ CHAT_READ_BYTES): every field capped first; then whole oldest
 * messages go (`earlier`); one message that alone is still too big has its text cut (`truncated`) and its cards
 * replaced by unavailable cards; and a final whole-envelope check falls back to the thread's head alone, every field
 * cut short, with no messages — always a valid read, never past the budget.
 */
export function boundedRead(head: Record<string, unknown>, messages: PhoneMessage[], earlier: boolean): Record<string, unknown> {
  const top = boundedHead(head);
  let kept = messages.map(boundedMessage);
  let older = earlier;
  const envelope = (list: PhoneMessage[]) => ({ ok: true, result: { ...top, earlier: older, messages: list } });
  while (kept.length > 1 && bytesOf(envelope(kept)) > CHAT_READ_BYTES) { kept = kept.slice(1); older = true; }
  if (kept.length === 1 && bytesOf(envelope(kept)) > CHAT_READ_BYTES) {
    const only: PhoneMessage = { ...kept[0]!, cards: kept[0]!.cards.map(card => ({ id: card.id, kind: card.kind, label: card.label, state: card.state, lines: [], said: null,
      note: CARD_UNAVAILABLE, task: card.task, truncated: true as const })), truncated: true as const };
    let text = only.text;
    while (bytesOf(envelope([{ ...only, text }])) > CHAT_READ_BYTES && text.length > 0) text = text.slice(0, Math.floor(text.length * 0.75));
    kept = [{ ...only, text }];
  }
  if (bytesOf(envelope(kept)) <= CHAT_READ_BYTES) return { ...top, earlier: older, messages: kept };
  // Unreachable with the ceilings above, and kept as the guarantee: the head alone, cut hard.
  const thread = top["thread"] !== null && typeof top["thread"] === "object" ? top["thread"] as Record<string, unknown> : { kind: "lead" };
  return {
    v: 1, key: clip(String(top["key"] ?? "lead"), READ_LIMITS.threadKey),
    thread: { kind: thread["kind"] === "task" ? "task" : "lead", ...(typeof thread["task"] === "string" ? { task: clip(thread["task"], READ_LIMITS.task) } : {}),
      ...(typeof thread["title"] === "string" ? { title: clip(thread["title"], 80) } : {}) },
    leadName: clip(String(top["leadName"] ?? "Lead"), READ_LIMITS.leadName), canSend: top["canSend"] === true,
    problem: typeof top["problem"] === "string" ? clip(top["problem"], 200) : null, busy: top["busy"] === true, earlier: true, messages: [],
  };
}

export function createCompanionChat(deps: CompanionChatDeps): CompanionChatHandlers & { turnStarted: (thread: number) => void; close: () => void;
  sendWorkflow: (principal: PairedDevicePrincipal, params: Record<string, unknown>, defer: (run: () => void) => void, setup?: import("../contracts/workflow-draft.js").ResolvedSetup) => Record<string, unknown>;
  liveRoomOf: (principal: PairedDevicePrincipal, task: string | null) => { key: string; fingerprint: () => string | null; valid: () => boolean } | null } {
  const { runtime } = deps;
  const store: Store = runtime.store;
  const nowMs = deps.nowMs ?? (() => runtime.clock().getTime());
  const limits = new ActLimits(CHAT_SEND_LIMITS);
  const watchers = new Set<() => void>();
  /** `toolroll demo`: the phone's own sends to the scripted lead, by device and key (a replay returns the same one). */
  const demoReceipts = new Map<string, { hash: string; message: number }>();
  /** Demo replies still being written, by thread key: the read holds the reply back until its last word went out. */
  const demoWriting = new Map<string, { turn: number; text: string; shown: number; exchange: number | null }>();
  /** Watches told when a demo reply writes a word. */
  const demoListeners = new Set<(threadKey: string) => void>();
  let demoTurn = 0;
  /** `toolroll demo`: the attachments each scripted exchange was sent with. */
  const demoAttachments = new Map<number, string[]>();

  // Attachments (Slice 2): the folder and the engine, made on first use; a sweep at most every 10 minutes.
  const attachmentsRoot = deps.attachmentsRoot ?? null;
  let files: AttachmentFiles | null = null;
  let engine: ChatAttachments | null = null;
  let sweptAt = 0;
  const thumbnails = new ThumbnailPool({ maxRunning: 2, maxPending: 4, perOwner: 2 });
  const thumbCache = new Map<string, { bytes: Buffer; mime: "image/png" | "image/jpeg" }>();
  function attachmentEngine(): { files: AttachmentFiles; engine: ChatAttachments } {
    if (attachmentsRoot === null) throw new CompanionChatError("unsupported", "Attachments aren't kept on this Mac.");
    if (files === null || engine === null) {
      files = new AttachmentFiles(attachmentsRoot, line => console.error(line));
      engine = createChatAttachments({ store, files, nowMs });
    }
    return { files, engine };
  }
  function sweep(force = false): void {
    if (attachmentsRoot === null || (!force && nowMs() - sweptAt < 10 * 60_000)) return;
    sweptAt = nowMs();
    try {
      const { files: kept } = attachmentEngine();
      sweepChatAttachments(store, kept, runtime.clock(), deviceId => {
        const device = getPairedDevice(store.handle, deviceId);
        return device !== null && device.revokedAt === null && device.activatedAt !== null && deviceAccountStands(device, store.accountOf(device.accountName));
      });
    } catch { /* the next pass tries again */ }
  }
  const sweeper = attachmentsRoot === null ? null : setInterval(() => sweep(), 10 * 60_000);
  sweeper?.unref?.();

  const gate = deviceActors(runtime, { sameWorkspace: true });
  const { admit } = gate;
  const asAccount = gate.as;
  // Reuse task.result's family and run checks. Never substitute the newest attempt for the one on the card.
  function resultSummary(principal: PairedDevicePrincipal, task: string, runId: number): string | undefined {
    return asAccount(principal, () => {
      const { runVisible } = runtime;
      if (!deps.evidenceRoot || !runVisible) return;
      const family = runtime.familyOf(task);
      if (!family || family.problem !== null || !runtime.visible(family.current.repo) || !runtime.visible(family.root.repo)) return;
      const run = resultRunOf(store, family, runVisible, runId)?.run;
      if (!run) return;
      const summary = taskResultOf(store, deps.evidenceRoot, family, run, runtime.clock()).summary;
      return summary ? publicChatText(summary, 300) : undefined;
    });
  }

  /** The account as an approver over the projects the console admits for it now, or `not_approver`. */
  const approverOf = (principal: PairedDevicePrincipal): VerifiedApprover => gate.approver(principal, CHAT_NOT_APPROVER);
  const receipts = deviceReceipts(store, runtime.clock, admit, {
    conflict: "This action was already sent with different details.",
    unknown: "An earlier attempt didn't finish cleanly. Refresh to check the card.",
    full: "This iPhone has acted as many times as Toolroll keeps for one phone. Remove it in Settings → Phone on your Mac and pair it again.",
  }, () => { deps.onMutated?.(); for (const watcher of watchers) watcher(); });

  /** The thread asked for, as the console keys it (task-views.ts taskChatFocus: the family's root). */
  function resolveThread(principal: PairedDevicePrincipal, asked: ThreadAsked): ThreadResolved {
    if (asked.kind === "lead") return { scope: LEAD_THREAD, key: "lead", family: null };
    if (asked.kind === "project") {
      const project = phoneProjects(runtime, principal).find(one => one.id === asked.project);
      if (store.isDemo() || !project) throw new CompanionChatError("not_found", "No such project.");
      return { scope: { kind: "project", key: project.repo }, key: `project:${project.id}`, family: null,
        project: { id: project.id, name: project.name } };
    }
    const family = asAccount(principal, () => runtime.familyOf(asked.task));
    const visible = family !== null && family.problem === null && asAccount(principal, () => runtime.visible(family.current.repo) && runtime.visible(family.root.repo));
    if (family === null || !visible) throw new CompanionChatError("not_found", "No such task.");
    return { scope: { kind: "task", key: family.root.id }, key: `task:${family.root.id}`, family };
  }

  /** Why sending is off right now (plain words), or null. Phone chat is membership chat, as a paired chat app's is. */
  function sendProblem(who: VerifiedApprover, scope: LeadThreadScope): { problem: string; recovery?: string } | null {
    if (store.isDemo()) return deps.demoLead?.() == null ? { problem: "Chat is unavailable in this demo.", recovery: "demo" } : null;
    const personal = !who.repos.length && scope.kind === "lead" && who.allProjects &&
      !store.listProjects().length && store.isInstanceOperator(who.name);
    if (!who.repos.length && !personal) return chatRecovery("empty", "No projects are available.", who.allProjects);
    const repo = scope.kind === "project" ? scope.key : null;
    const config = leadConfigFor(store, repo);
    if (config === null) return chatRecovery("unconfigured", "Choose a Lead model to start chatting.", who.allProjects);
    if (isDirectChatProvider(config.provider)) return chatRecovery("unconfigured", "Phone chat needs a membership model.", who.allProjects);
    const enabled = runtime.chatEnablement(repo, () => personal);
    return enabled.ok ? null : chatRecovery(enabled.code, enabled.why, who.allProjects);
  }

  function chatFingerprint(principal: PairedDevicePrincipal, who: VerifiedApprover, scope: LeadThreadScope, thread: number | null) {
    const lead = leadConfigFor(store, scope.kind === "project" ? scope.key : null);
    const repos = who.repos.filter(repo => gate.canSee(principal, repo));
    return JSON.stringify([thread === null ? null : threadFingerprint(thread, who.name, repos), lead?.provider, lead?.model, who.ceilingDigest, sendProblem(who, scope)]);
  }

  // ---- read --------------------------------------------------------------------------------------------------------

  function threadHead(resolved: ThreadResolved, who: VerifiedApprover, busy: boolean): Record<string, unknown> {
    const problem = sendProblem(who, resolved.scope);
    return {
      v: 1, key: resolved.key,
      thread: resolved.project ? { kind: "project", project: resolved.project.id, title: resolved.project.name }
        : resolved.family === null ? { kind: "lead" } : { kind: "task", task: resolved.family.root.id, title: resolved.family.root.title },
      leadName: leadNameOf(store, who.name), canSend: problem === null, ...(problem ?? { problem: null }), busy,
    };
  }

  /** The person's earlier conversations (New conversation) this phone may see, newest first: the lead's always; a
   * project's or task's only while this phone could open that place now. */
  function earlierConversations(principal: PairedDevicePrincipal, who: VerifiedApprover): { id: number; title: string; place: string | null; at: string }[] {
    if (store.isDemo()) return [];
    const out: { id: number; title: string; place: string | null; at: string }[] = [];
    for (const thread of store.pastLeadThreads(who.name, 30)) {
      const place = pastPlace(principal, who, thread);
      if (place === false) continue;
      out.push({ id: thread.id, title: thread.title, place: place === null ? null : clip(place, 120), at: thread.lastMessageAt });
      if (out.length >= 10) break;
    }
    return out;
  }

  /** Where an earlier conversation belongs, as this phone may see it now: null for the lead's, false when hidden. */
  function pastPlace(principal: PairedDevicePrincipal, who: VerifiedApprover, thread: LeadThread): string | null | false {
    if (!who.acceptsHistory(thread.ceilingDigest)) return false;
    if (thread.scope.kind === "lead") return null;
    try {
      if (thread.scope.kind === "project") {
        const repo = thread.scope.key;
        const project = phoneProjects(runtime, principal).find(one => one.repo === repo);
        return project === undefined ? false : project.name;
      }
      const resolved = resolveThread(principal, { kind: "task", task: thread.scope.key });
      return resolved.family !== null && resolved.family.root.id === thread.scope.key ? resolved.family.root.title : false;
    } catch { return false; }
  }

  /** One earlier conversation, read only: its words and cards as they were, nothing to send or act on. */
  function readPast(principal: PairedDevicePrincipal, id: number, before?: number): Record<string, unknown> {
    const who = approverOf(principal);
    const thread = store.isDemo() ? null : store.pastLeadThreadFor(who.name, id);
    const place = thread === null ? false : pastPlace(principal, who, thread);
    if (thread === null || place === false) throw new CompanionChatError("not_found", "That conversation isn't available.");
    const head = { v: 1, key: `past:${thread.id}`, thread: { kind: "past", id: thread.id, title: place === null ? "Earlier conversation" : place, endedAt: thread.closedAt ?? "" },
      leadName: leadNameOf(store, who.name), canSend: false, problem: null, busy: false, conversations: earlierConversations(principal, who) };
    return threadRead(principal, who, head, thread, null, `past:${thread.id}`, true, before);
  }

  function readThread(principal: PairedDevicePrincipal, asked: ThreadAsked, page: CrewPageOptions = {}, before?: number): Record<string, unknown> {
    const who = approverOf(principal);
    const resolved = resolveThread(principal, asked);
    if (store.isDemo() && resolved.family === null) return demoRead(resolved, who);
    // Reading never opens a thread or replaces one outside the current access.
    const found = store.liveLeadThreadFor(who.name, resolved.scope);
    const thread = found !== null && who.acceptsHistory(found.ceilingDigest) ? found : null;
    const conversations = earlierConversations(principal, who);
    if (thread === null) return boundedRead({ ...threadHead(resolved, who, false), conversations }, [], false);
    const live = store.liveLeadTurnFor(who.name);
    const pending = live !== null && live.thread === thread.id ? live : null;
    // A page of earlier messages carries no crew chat: the page on show already has it.
    const crew = before !== undefined ? undefined : crewConversation(store, "lead:"+thread.id, who.name, page, runtime.clock(),
      repo => who.repos.includes(repo) && gate.canSee(principal, repo), run => asAccount(principal, () => runtime.runVisible?.(run) === true), true);
    return threadRead(principal, who, { ...threadHead(resolved, who, pending !== null), conversations, leadId:"lead:"+thread.id, ...(crew && {crew}) }, thread, pending, resolved.key, before !== undefined, before);
  }

  /** A thread's messages and cards as the phone shows them, under `head`; `pending` is its running reply, if any. */
  function threadRead(principal: PairedDevicePrincipal, who: VerifiedApprover, head: Record<string, unknown>, thread: LeadThread, pending: LeadTurn | null, room: string, readOnly = false, before?: number): Record<string, unknown> {
    if (before !== undefined && !store.handle.prepare("SELECT 1 FROM lead_message WHERE thread=? AND id=?").get(thread.id, before))
      throw new CompanionChatError("not_found", "This conversation changed. Reopen it.");
    const rows = store.listLeadMessages(thread.id, MESSAGES_READ + 1, before);
    const earlier = rows.length > MESSAGES_READ;
    const messages = earlier ? rows.slice(1) : rows;
    const repos = who.repos.filter(repo => gate.canSee(principal, repo));
    projectReplyPages(store, who.name, repos, messages, pending?.id);
    const proposals = store.listLeadProposals(thread.id).filter(p => visibleProposal(store, who.name, p));
    const asks = new Map(messages.flatMap(one => { const asked = one.role === "assistant" && one.turn !== null ? store.leadAsk(one.turn) : null; return asked === null ? [] : [[asked.turn, asked] as const]; }));
    crewLines(store, proposals, repos, readOnly);
    // The console's own projection (engine-chat.ts): the same shaped replies and the same cards as /chat.
    const projected = leadChatOf({ room, repos, session: null, leadName: leadNameOf(store, who.name), canSend: false, problem: null, project: null,
      messages, proposals, decisions: decisionsFor(store, proposals), pending, ask: null, asks });
    const queueRows = deps.queue.queue.forThread(thread.id);
    const queued = new Map(queueRows.map(row => [row.message, row] as const));
    const waitingRows = queueRows.filter(row => row.status === "queued");
    const liveTurn = readOnly ? null : (pending ?? livePersonalTurnFor(store, who.name, runtime.clock()));
    const keys = chatKeysOf(store.handle, principal.deviceId, thread.id);
    const files = filesOf(messages);
    const proposalById = new Map(proposals.map(p => [p.id, p] as const));
    // A message removed while it waited has no words left: it leaves the conversation.
    const removed = (id: number, text: string): boolean => text === "" && queued.get(id)?.status === "cancelled";
    const destinations = chatDestinations(store, repos, run => asAccount(principal, () => runtime.runVisible?.(run) === true), who.name);
    const statusOf = replyTaskStatus(store, repos, runtime.clock(), deps.evidenceRoot, {
      canCheckAgents: store.isInstanceOperator(who.name) && !store.isDemo(),
    });
    const phoneMessages: PhoneMessage[] = projected.messages.filter(message => !removed(message.id, message.text)).map(message => {
      const row = queued.get(message.id);
      const ahead = row !== undefined && queueRows.find(other => other.status === "queued" || other.status === "running") !== row;
      const key = keys.get(message.id);
      const attached = files.get(message.id);
      const [summary, ...details] = message.activity?.split("\n") ?? [];
      const setup = message.role === "operator" ? personSetup(row?.context?.setup) : undefined;
      return {
        ...(setup && { setup }), ...(message.crew && { crew: message.crew }),
        id: message.id, role: message.role, text: message.text, createdAt: message.createdAt, activity: summary ?? null,
        ...(message.pageRefs ? { pageRefs: message.pageRefs } : {}),
        ...(message.work === undefined ? {} : { work: message.work as LeadWork }),
        ...(message.updateTitle ? { updateTitle: message.updateTitle } : {}),
        ...(message.earlierUpdate ? { earlierUpdate: true as const } : {}),
        ...(message.automatic ? { automatic: true as const } : {}), ...(details.length ? { details } : {}),
        ...(key === undefined ? {} : { key }),
        ...(row === undefined ? {} : { delivery: deliveryOf(store, row, ahead, liveTurn, waitingRows) }),
        ...(attached === undefined ? {} : { attachments: attached }),
        ...(message.ask === null ? {} : { ask: { turn: message.ask.turn, question: message.ask.question, options: message.ask.options,
          open: !readOnly && store.leadAskState(message.ask.turn, runtime.clock()).state === "open" } }),
        cards: message.cards.map(card => {
          if (card.data) return { id: card.id, kind: card.kind, label: card.label, state: card.state, data: true as const,
            lines: card.lines, task: null, said: null, note: null, ...(card.card ? destinations.information(card.card) : {}) };
          const proposal = proposalById.get(card.id);
          const change = proposal?.kind === "action" ? sharedActionPayload(proposal.payload) : null;
          const named = card.kind === "control" ? null : change?.state["task"] ?? proposal?.payload["task"];
          const namedRef = destinations.taskRef(named);
          const unavailable = () => ({ id: card.id, kind: card.kind, state: "expired", label: "Task unavailable", lines: [], task: null, said: null, note: null });
          // Any project a card names, whatever its kind: a new task has no task to check yet, and a button may name only a project.
          const projects = [change?.repo, proposal?.payload["repo"], proposal?.payload["project"]].filter(one => one);
          if (projects.some(one => !repos.includes(String(one))) || (named && !namedRef)) return unavailable();
          if (card.state === "pending" && workflowOperation(change?.operation)) return {
            id: card.id, kind: card.kind, state: card.state, lines: [], task: null, said: null,
            ...(!!change.state["compiled"] && { workflowDraft: workflowCardData(change.request["definition"]) }),
            label: change.state["compiled"] ? "Review workflow" : change.operation === "flow_create" ? "Create workflow" : "Start workflow",
            ...(readOnly ? { note: "This conversation is read-only." } : { workflow: true, note: null }),
          };
          const review = { id: card.id, kind: card.kind, label: card.label, state: card.state,
            note: card.state === "pending" ? "Review this on your Mac." : null };
          if (change?.operation === "flow_edit" && !changeReadableOnPhone(store, who, change, card.lines)) return {
            ...review, lines: [], task: null, said: null,
            ...(card.state === "pending" ? { destination: { screen: { name: "workflows" as const } } } : {}) };
          const direct = proposal ? deps.directChat?.card(principal, proposal) : null;
          if (direct) return { id: card.id, kind: card.kind, label: direct.label, state: card.state, lines: direct.lines, task: null,
            said: null, note: direct.problem ?? null, direct: { reply: direct.reply,
              ...(direct.receipt ? { receipt: direct.receipt } : {}), ...(direct.message ? { message: direct.message } : {}), ...(direct.agent ? { agent: direct.agent } : {}), ...(direct.queued ? { queued: true } : {}), ...(direct.held ? { held: true } : {}), ...(direct.threadId ? { threadId: direct.threadId } : {}),
              ...(direct.stamp && !readOnly && !pending ? { stamp: direct.stamp } : {}) } };
          const act = proposal === undefined ? null : phoneCardActOf(proposal);
          const link = card.primary?.kind === "link" ? card.primary : card.links[0];
          const destination = link && destinations.resolve(link.href);
          const linked = destination && ("task" in destination ? destination.task.id : "result" in destination ? destination.result.task : undefined);
          const actionTask = act && "task" in act ? act.task : undefined;
          const target = actionTask ?? linked ?? named;
          const visible = target === named ? namedRef : destinations.taskRef(target);
          const task = visible?.externalId ?? null;
          if ((link?.task && !linked) || (actionTask && actionTask !== task)) return unavailable();
          const title = visible ? store.getTask(visible.externalId)?.title : undefined;
          const scope = act?.kind === "approve" && visible?.externalId === act.task ? store.getScope(act.task) : null;
          const exact = act?.kind === "approve" && scope?.digest === act.digest ? scope : undefined;
          const display = proposal ? phoneCardDisplay(proposal, card, {
            title: title && publicChatText(title, Number.MAX_SAFE_INTEGER),
            scope: exact,
            checksOff: !!exact && !!visible && effectiveCheckLevel(store, visible.repo, exact.taskId).level === "off",
            result: act?.kind === "accept" && visible?.externalId === act.task ? resultSummary(principal, act.task, act.runId) : undefined,
          }) : undefined;
          const { taskHeadline, taskNeed, taskCurrent, taskNeedTitle } = visible && task && !card.crew && !card.sent ? statusOf(task) ?? {} : {};
          const sent = card.sent ?? (proposal && newTaskSent({ ...proposal, taskHeadline, taskNeed, taskNeedTitle }));
          const taskPath = taskCurrent && card.kind === "control" && linked && link?.task === task ? link.href : undefined;
          const receiptTitle = card.kind === "control" || card.state === "confirmed" ? taskNeedTitle : undefined;
          const label = receiptTitle ? clip(receiptTitle, READ_LIMITS.label)
            : card.kind === "control" && title ? publicChatText(title, READ_LIMITS.label)
            : destination && "screen" in destination && destination.screen.name === "terminals" ? "Terminal access" : card.label;
          const base = {
            ...(destination ? { destination } : {}),
            ...(taskNeed ? { taskNeed } : {}), ...(taskHeadline ? { taskHeadline, taskCurrent } : {}), ...(taskPath ? { taskPath } : {}),
            ...(display ? { display } : {}), ...(card.setup && { setup: card.setup }), ...(card.crew && { crew: card.crew }), ...(sent && task && { sent }), id: card.id, kind: card.kind, label, state: card.state,
            lines: card.lines, said: card.said, note: card.note, task,
          };
          // An approval card whose exact act a passkey verb already did reads as done, before its settle reaches the Mac.
          if (act !== null && (act.kind === "approve" || act.kind === "accept" || act.kind === "resume")) {
            // A plan rewritten since the card: it says so, offers nothing, and never reads as Approved (Codex final #5).
            if (phoneCardSuperseded(store, act)) return { ...base, state: "expired", said: null, note: CARD_SUPERSEDED };
            let offered: PhoneCardAct = act;
            if (act.kind === "approve") {
              const digest = proposal && sharedActionPayload(proposal.payload)?.state["approvalDigest"];
              const live = exact && planApprovalFor(store, deps.evidenceRoot, act.task, runtime.clock());
              if (!live || live.digest !== digest) return { ...base, state: "expired", said: null, note: live ? CARD_SUPERSEDED : PLAN_UNAVAILABLE };
              offered = { ...act, digest: live.digest };
            }
            const done = provedCardOf(store, act);
            if (done !== null) return { ...base, state: "confirmed", said: done, note: null };
            return { ...base, ...(pending === null && !readOnly ? { act: offered } : {}) };
          }
          const canConfirm = !readOnly && card.state === "pending" && proposal !== undefined && phoneConfirmable(proposal.kind, proposal.payload);
          // A control only opens a page: its words ("Open result") name the row the phone opens the task from.
          const actionLabel = card.primary?.kind === "confirm" || (card.kind === "control" && task !== null) ? card.primary?.label : undefined;
          return {
            ...base,
            ...(!canConfirm && !destination && !task && card.primary && !card.note && (!readOnly || card.kind === "control") ? { note: review.note } : {}),
            ...(canConfirm ? { canConfirm: true } : {}),
            ...(actionLabel === undefined ? {} : { actionLabel }),
            ...(canConfirm && proposal!.kind === "steer" && proposal!.payload["mode"] === "resume" ? { unlock: true as const } : {}),
          };
        }),
      };
    });
    // Keep the phone's existing per-message limit. When several unread
    // replies carry more cards than fit, leave overflow with its original
    // reply under Earlier updates instead of silently slicing it away.
    const original = new Map(messages.flatMap(m => m.role === "assistant" && m.turn !== null ? [[m.turn, m.id] as const] : []));
    for (const message of phoneMessages) {
      if (!message.automatic || message.cards.length <= READ_LIMITS.cards) continue;
      for (const card of [...message.cards]) {
        if (message.cards.length <= READ_LIMITS.cards) break;
        const proposal = proposalById.get(card.id);
        if (proposal?.state !== "pending") continue;
        const source = phoneMessages.find(row => row.id === original.get(proposal.turn));
        if (!source?.earlierUpdate || source.cards.length >= READ_LIMITS.cards) continue;
        source.cards.push(card);
        message.cards.splice(message.cards.indexOf(card), 1);
      }
    }
    const waiting = queueRows.filter(row => row.status === "queued").map(row => row.message);
    return boundedRead({ ...head, ...(!readOnly ? leadOpening(store, who.name, runtime.clock(), phoneMessages.at(-1)) : {}), ...(waiting.length ? { waiting } : {}) }, phoneMessages, earlier);
  }

  /** Each message's files: the person's attachments (an operator message; PDF pages are the lead's copy, not listed) and
   * the lead's result images (an assistant message, by its turn's evidence). */
  function filesOf(messages: readonly { id: number; role: string; turn: number | null }[]): Map<number, PhoneFile[]> {
    const out = new Map<number, PhoneFile[]>();
    const operators = messages.filter(one => one.role === "operator").map(one => one.id);
    for (const [message, rows] of attachmentsOfMessages(store, operators)) {
      const shown = rows.filter(one => one.kind !== "page" && one.state === "attached").map(phoneAttachmentOf);
      if (shown.length > 0) out.set(message, shown);
    }
    for (const message of messages) {
      if (message.role !== "assistant" || message.turn === null) continue;
      const evidence = store.listLeadTurnEvidence(message.turn);
      if (evidence.length === 0) continue;
      out.set(message.id, evidence.map(one => ({ id: `evidence:${one.turn}:${one.ordinal}`, kind: "image" as const, mime: one.format === "png" ? "image/png" : "image/jpeg",
        bytes: one.bytes, sha256: one.sha256, filename: sanitizeAttachmentName(`result-${one.taskId}-${one.ordinal}.${one.format === "png" ? "png" : "jpg"}`), caption: one.caption })));
    }
    return out;
  }

  // ---- leads (team-leads.ts) ---------------------------------------------------------------------------------------

  /** The account as the leads' operations take it: this phone's approver, at the account's generation now. */
  function teamActor(principal: PairedDevicePrincipal): { name: string; generation: number } {
    admit(principal);
    const who = approverOf(principal);
    const account = store.accountOf(who.name);
    if (account === null || account.revokedAt !== null) throw new CompanionChatError("forbidden", "Sign in again on your Mac.");
    return { name: who.name, generation: who.generation };
  }

  /** The leads this phone may see (every project of each one is among the phone's), and the projects a new one may take. */
  async function teamLeads(principal: PairedDevicePrincipal, params: Record<string, unknown>, team: TeamExecute): Promise<unknown> {
    onlyKeys(params, []);
    const actor = teamActor(principal);
    if (store.isDemo()) return { leads: [], canCreate: false, projects: [] };
    const reply = await team(actor, { operation: "list", args: {} });
    teamActor(principal);
    const projects = phoneProjects(runtime, principal);
    const byRepo = new Map(projects.map(one => [one.repo, one] as const));
    const snapshot = reply.ok ? reply.snapshot : undefined;
    if (!snapshot) return refuse("unavailable", "Couldn’t load Leads.");
    const allowed = projects.filter(one => snapshot.projects.includes(one.repo));
    return {
      starters: LEAD_STARTER_PRESETS,
      leads: snapshot.leads.filter(lead => lead.projects.length && lead.projects.every(repo => byRepo.has(repo) && snapshot.projects.includes(repo)))
        .map(lead => ({ id: lead.id, name: clip(lead.name, 120), projects: lead.projects.map(repo => byRepo.get(repo)!.name) })),
      canCreate: snapshot.canCreateLead === true && allowed.length > 0,
      projects: allowed.map(one => ({ id: one.id, name: one.name })),
    };
  }

  /** Add a lead with a name and projects (team-leads.ts create-lead), as the browser's Add a lead does. */
  async function teamLeadCreate(principal: PairedDevicePrincipal, params: Record<string, unknown>, team: TeamExecute): Promise<unknown> {
    onlyKeys(params, ["name", "projects", "idempotencyKey", "preset", "focus", "instructions"]);
    const key = idempotencyKeyOf(params);
    const name = typeof params["name"] === "string" ? params["name"].trim() : "";
    if (name === "" || name.length > 100) throw new CompanionChatError("invalid_params", "Give the lead a name of up to 100 characters.");
    const asked = params["projects"];
    if (!Array.isArray(asked) || asked.length === 0 || asked.length > 50 || asked.some(one => typeof one !== "string")) throw new CompanionChatError("invalid_params", "Choose at least one project.");
    if (store.isDemo()) throw new CompanionChatError("unsupported", "The demo has one lead.");
    const actor = teamActor(principal);
    const projects = phoneProjects(runtime, principal);
    const repos = (asked as string[]).map(id => projects.find(one => one.id === id)?.repo);
    if (repos.some(repo => repo === undefined)) throw new CompanionChatError("not_found", "One of those projects isn't available.");
    const paths = [...new Set(repos as string[])];
    const args = { name, projects: paths, requestId: `phone:${principal.deviceId}:${key}`,
      ...(params.preset !== undefined && { preset: params.preset }),
      ...(params.focus !== undefined && { domain_summary: params.focus }),
      ...(params.instructions !== undefined && { instructions: params.instructions }) };
    let use: ReturnType<typeof authorizePhoneChange>;
    const reply = await team(actor, { operation: "create-lead", args }, () => {
      teamActor(principal);
      const allowed = phoneProjects(runtime, principal);
      if (paths.some(repo => !allowed.some(one => one.repo === repo))) refuse("not_found", "Project unavailable.");
      use = authorizePhoneChange(store, principal, "team.lead.create.v1", params, null, runtime.clock(),
        paths.some(repo => protectedProject(store, repo)));
    });
    teamActor(principal);
    if (reply.ok) use?.committed(runtime.clock());
    if (!reply.ok) throw new CompanionChatError(reply.code === "read-only" ? "forbidden" : "refused", reply.message);
    deps.onMutated?.();
    const id = z.object({ leadId: z.uuid() }).safeParse(reply.result).data?.leadId;
    if (!id || !phoneTeam(principal).domain.admitsLead(actor, id)) refuse("not_found", "Reload the Lead list.");
    return { ok: true, leadId: id, said: reply.message };
  }

  function phoneTeam(principal: PairedDevicePrincipal) {
    const actor = teamActor(principal);
    const projects = new Map(phoneProjects(runtime, principal).map(p => [p.repo, p.name]));
    const domain = new TeamLeads(store, () => [...projects.keys()]);
    return { actor, projects, domain };
  }

  async function domainChat(principal: PairedDevicePrincipal, params: Record<string, unknown>, send: boolean) {
    onlyKeys(params, send ? ["leadId", "conversationId", "text", "idempotencyKey"] : ["leadId", "conversationId"]);
    const { leadId, conversationId } = params;
    if (typeof leadId !== "string" || !z.uuid().safeParse(leadId).success ||
        ((send || conversationId !== undefined) && !z.uuid().safeParse(conversationId).success))
      return refuse("invalid_params", "Choose a Lead and conversation.");
    if (!deps.team || store.isDemo()) return refuse("unsupported", "Named Leads are unavailable.");
    const access = (room = conversationId) => {
      const { actor, projects, domain } = phoneTeam(principal);
      if ((room !== undefined && typeof room !== "string") || !domain.admitsLead(actor, leadId, room, send ? "contributor" : "viewer"))
        return refuse("not_found", "This conversation is unavailable.");
      return { actor, projects, domain };
    };
    const { actor } = access();
    if (send) {
      const requestId = `phone:${principal.deviceId}:${idempotencyKeyOf(params)}`;
      if (limits.take(principal.deviceId, actor.name, nowMs()) !== "ok") refuse("rate_limited", "Wait a moment and try again.");
      const reply = await deps.team(actor, { operation: "send", args: { conversationId, text: params.text, requestId } }, access);
      access();
      if (!reply.ok) return refuse(reply.code, reply.message);
      deps.onMutated?.();
      return reply.result;
    }
    const reply = await deps.team(actor, conversationId === undefined
      ? { operation: "list", args: { leadId } } : { operation: "show", args: { conversationId } });
    const view = reply.snapshot;
    const { projects, domain } = access(view?.selected?.id);
    if (!reply.ok || !view || (conversationId !== undefined && view.selected?.id !== conversationId))
      return refuse("not_found", "This conversation is unavailable.");
    const room = (c: NonNullable<typeof view.selected>) => {
      if (c.leadId !== leadId || !domain.admitsLead(actor, leadId, c.id) || !c.projects.length || c.projects.some(p => !projects.has(p)))
        return refuse("not_found", "This conversation is unavailable.");
      return { id: c.id, leadId, title: c.title, visibility: c.visibility, projects: c.projects.map(p => projects.get(p)) };
    };
    const result = {
      selected: view.selected && room(view.selected),
      conversations: view.conversations.filter(c => c.leadId === leadId).map(room),
      canSend: view.canSend, chatAuthorization: { enabled: view.chatAuthorization?.enabled === true, waitingReason: view.chatAuthorization?.waitingReason },
      truncated: view.truncated,
      messages: view.messages.map(({ id, author, role, text, status, error }) => ({ id, author, role, text, status, error })),
    };
    while (bytesOf({ ok: true, result }) > CHAT_READ_BYTES) {
      if (result.messages.length <= 1) return refuse("too_large", "This conversation is too large to display.");
      result.messages.splice(0, Math.ceil(result.messages.length / 4));
      result.truncated = true;
    }
    return result;
  }

  function phoneAdvice(principal: PairedDevicePrincipal) {
    const { actor, projects, domain } = phoneTeam(principal);
    return pendingAdvice(store, approverOf(principal), runtime.clock()).filter(row => {
      if (!row.projectIds.every(repo => projects.has(repo))) return false;
      return [row.source, row.destination].every(endpoint => {
        if (endpoint.kind === "task" || !endpoint.conversationId) return true;
        try { domain.access(actor, endpoint.conversationId, "contributor"); return true; }
        catch { return false; }
      });
    });
  }

  // ---- send --------------------------------------------------------------------------------------------------------

  function sendMessage(principal: PairedDevicePrincipal, params: Record<string, unknown>, defer: (run: () => void) => void = run => run(), chosen?: import("../contracts/workflow-draft.js").ResolvedSetup): Record<string, unknown> {
    // 1. Parameters.
    const asked = threadParam(params);
    const raw = params["text"];
    idempotencyKeyOf(params);
    // Kept as sent: its receipt and request id are keyed by it.
    const key = params["idempotencyKey"] as string;
    if (typeof raw !== "string") throw new CompanionChatError("invalid_params", "text is required");
    onlyKeys(params, ["thread", "text", "idempotencyKey", "attachments", "planning", "communication", "crew"]);
    const attachmentIds = attachmentsParam(params);
    if (attachmentIds.length > 0 && attachmentsRoot === null && !store.isDemo()) throw new CompanionChatError("unsupported", "Attachments aren't kept on this Mac.");
    // 2. The words: up to 2,000 characters (none only beside an attachment), and nothing that looks like a password or
    // key — before anything is written.
    const text = raw.trim();
    if (text === "" && attachmentIds.length === 0) throw new CompanionChatError("empty_message", "Write a message first.");
    if (text.length > LEAD_MESSAGE_MAX_CHARS) throw new CompanionChatError("too_long", `That message is ${text.length.toLocaleString("en-US")} characters; the lead takes up to ${LEAD_MESSAGE_MAX_CHARS.toLocaleString("en-US")}. Nothing was sent.`);
    if (scanForSecrets(text).length > 0) throw new CompanionChatError("secret_in_message", "That message looks like it contains a password or key, so it wasn't sent or saved. Remove it and send again.");
    // Who and where, side-effect free (no thread opened, no session started).
    const who = approverOf(principal);
    const resolved = resolveThread(principal, asked);
    const scopeContext: LeadQueueContext | null = resolved.scope.kind === "project" ? { project: resolved.scope.key } : resolved.family === null ? null : { task: resolved.family.root.id };
    // Only what the person chose for this message. A project's default waits until work is drafted or filed (lead-tools.ts).
    const { setup, problem: invalid } = chosen ? { setup: chosen, problem: undefined } :
      readSetup(store, params["planning"], params["communication"]);
    if (invalid) throw new CompanionChatError("invalid_params", invalid);
    // One message for the Lead and every agent of a job's crew (crew/everyone.ts). Words only.
    const board = params["crew"], crew = typeof board === "number" && Number.isSafeInteger(board) && board > 0 ? board : undefined;
    if (board !== undefined && crew === undefined) throw new CompanionChatError("invalid_params", "Choose one job's crew.");
    if (crew !== undefined && (attachmentIds.length > 0 || setup)) throw new CompanionChatError("invalid_params", "Files and task setup go to the Lead only.");
    const context = setup || crew !== undefined ? { ...scopeContext, ...(setup && { setup }), ...(crew !== undefined && { crew }) } : scopeContext;
    // The request's identity names its attachments by id, in order: immutable, so a replay is recognised without reading
    // their state (they were consumed by the first send).
    const submitted = chosen ?? (params["planning"] === undefined && params["communication"] === undefined ? undefined :
      { planning: params["planning"] ?? "auto", communication: params["communication"] ?? "auto" });
    const hash = chatRequestHash(resolved.scope, text, submitted ? { ...scopeContext, setup: submitted as NonNullable<LeadQueueContext["setup"]> } : crew !== undefined ? { ...scopeContext, crew } : scopeContext, attachmentIds);
    if (store.isDemo()) return demoSend(principal, resolved, who, key, hash, text, attachmentIds);
    // 3. The durable receipt (F5): the same key and request is the same message, whatever session the person is in now,
    // and whatever became of its attachments since.
    const receipt = chatReceiptOf(store.handle, principal.deviceId, key);
    if (receipt !== null) {
      if (receipt.requestHash !== hash) throw new CompanionChatError("idempotency_key_conflict", "This message was already sent with different words. Check the conversation.");
      const row = deps.queue.queue.get(receipt.message);
      const liveTurn = livePersonalTurnFor(store, who.name, runtime.clock());
      const waitingRows = row === null ? undefined : deps.queue.queue.forThread(row.thread).filter(one => one.status === "queued");
      return { message: receipt.message, key, replayed: true, delivery: row === null ? { state: "not_sent", detail: "It was not sent." } : deliveryOf(store, row, false, liveTurn, waitingRows) };
    }
    // 4. A new send's attachments: this iPhone's own, finished and unsent, within a message's limits.
    const engineHere = attachmentIds.length === 0 ? null : attachmentEngine().engine;
    if (engineHere !== null) attempt(() => engineHere.readyForSend({ deviceId: principal.deviceId, account: principal.accountName }, attachmentIds));
    // 5. Limits on new sends only: per iPhone and per account, a minute and an hour each.
    const limited = limits.take(principal.deviceId, principal.accountName, nowMs());
    if (limited !== "ok") throw new CompanionChatError("rate_limited", limited === "minute" ? "You're sending quickly. Wait a moment, then send again." : "You've sent a lot this hour. Try again later, or use Toolroll on your Mac.");
    const problem = sendProblem(who, resolved.scope);
    if (problem !== null) throw new CompanionChatError("chat_unavailable", problem.problem);
    // 6 and 7, one transaction: the conversation (this may start a membership session and open the thread, as a paired
    // chat app's first message does), then the message, its queue row, its origin and receipt and a ledger line, under
    // the caps shared with the console. Any refusal in here (busy, a full queue, a racing conflict) rolls ALL of it back:
    // a refused send leaves no session, no thread and no row behind.
    const now = runtime.clock();
    const queued = store.transact(() => {
      admit(principal);
      resolveThread(principal, asked);
      const current = approverOf(principal);
      if (current.generation !== who.generation || current.ceilingDigest !== who.ceilingDigest)
        throw new CompanionChatError("standing_revoked", "Project access changed. Reload chat and try again.");
      const conversation = resolveChannelLead(store, { approver: current.name, approverGeneration: current.generation }, current.repos, now, resolved.scope, true);
      if (!conversation.ok) {
        throw new CompanionChatError(conversation.reason === "busy" ? "busy" : "chat_unavailable",
          conversation.said ?? (conversation.reason === "busy" ? "The lead is finishing a reply on your Mac. Send again in a moment." : "Chat isn't available right now."));
      }
      const identity = store.workspaceIdentity();
      const device = getPairedDevice(store.handle, principal.deviceId);
      if (device === null) throw new CompanionChatError("standing_revoked", "This iPhone is no longer paired.");
      const mayUse = (repo: string) => approverOf(principal).repos.includes(repo) && gate.canSee(principal, repo);
      if (crew !== undefined && !takesEveryone(store, who.name, crew, conversation.thread.id, true, mayUse)) throw new CompanionChatError("refused", "This job's crew chat isn't open here. Send your message to the Lead.");
      const decided = shared(() => deps.queue.queue.queueFromPhone({
        approver: conversation.who.name, approverGeneration: conversation.who.generation, session: conversation.session.id, ceilingDigest: conversation.who.ceilingDigest,
        thread: conversation.thread.id, text, requestId: createHash("sha256").update(`${principal.deviceId}\0${key}`).digest("hex").slice(0, 32), context, mayUse,
        ...(attachmentIds.length > 0 ? { hasAttachments: true } : {}),
        origin: { deviceId: principal.deviceId, account: principal.accountName, accountGeneration: device.accountGeneration, workspaceId: identity.id,
          recoveryGeneration: identity.recoveryGeneration, idempotencyKey: key, requestHash: hash, session: conversation.session.id, thread: conversation.thread.id, threadKey: resolved.key },
      }, now));
      if (decided.kind === "conflict") throw new CompanionChatError("idempotency_key_conflict", "This message was already sent with different words. Check the conversation.");
      if (decided.kind === "full") throw new CompanionChatError("queue_full", decided.message);
      // The attachments become this message's in the same transaction: a race for one loses the whole send.
      if (engineHere !== null && !decided.already) attempt(() => engineHere.attach({ deviceId: principal.deviceId, account: principal.accountName }, attachmentIds, decided.row.message, conversation.thread.id));
      return decided;
    });
    defer(() => { deps.queue.kick(); for (const watcher of watchers) watcher(); });
    const liveTurn = livePersonalTurnFor(store, who.name, runtime.clock());
    const waitingRows = deps.queue.queue.forThread(queued.row.thread).filter(one => one.status === "queued");
    return { message: queued.row.message, key, replayed: queued.already, delivery: deliveryOf(store, queued.row, false, liveTurn, waitingRows) };
  }

  // ---- watch -------------------------------------------------------------------------------------------------------

  function watch(principal: PairedDevicePrincipal, params: Record<string, unknown>, emit: (record: Buffer) => void, end?: (reason?: "denied") => void):
    { ok: true; unsubscribe: () => void } | { ok: false; code: string; message: string } {
    let resolved: ThreadResolved, who: VerifiedApprover;
    try {
      admit(principal);
      who = approverOf(principal);
      resolved = resolveThread(principal, threadParam(params));
    } catch (error) {
      return { ok: false, code: error instanceof CompanionChatError ? error.code : "invalid_params", message: error instanceof Error ? error.message : "Can't watch that conversation." };
    }
    let closed = false, seq = 0, fingerprint: string | null = null;
    let following: { thread: number; turn: LiveTurn; listener: () => void } | null = null;
    let pacing: ReturnType<typeof setTimeout> | null = null, owed = false, lastSentAt = 0;
    const send = (record: Record<string, unknown>): void => { if (!closed) emit(Buffer.from(JSON.stringify(record), "utf8")); };

    /** Still allowed to see this thread: the device, the approver, and (for a task) the task. */
    const allowed = (): boolean => {
      try {
        admit(principal);
        const current = approverOf(principal);
        resolveThread(principal, threadParam(params));
        if (current.name !== who.name || current.generation !== who.generation || !current.acceptsCeiling(who.ceilingDigest)) return false;
        who = current;
        return true;
      }
      catch { return false; }
    };
    const deny = (): void => { stop(); end?.("denied"); };

    const snapshotNow = (): void => {
      if (following === null || closed) return;
      // The pacing timer can outlive the standing checked by the listener.
      if (!allowed()) { deny(); return; }
      const turn = following.turn;
      const record = chatTurnRecord(resolved.key, ++seq, turn.turn ?? 0, chatSnapshot(turn));
      send(record);
      lastSentAt = nowMs();
      if (turn.done) { unfollow(); tick(); }
    };
    /** At most one snapshot every 120 ms while a reply runs; the last one always goes out. */
    const offer = (): void => {
      if (following === null || closed) return;
      if (following.turn.done) { if (pacing !== null) { clearTimeout(pacing); pacing = null; } snapshotNow(); return; }
      const wait = 120 - (nowMs() - lastSentAt);
      if (wait <= 0 && pacing === null) { snapshotNow(); return; }
      owed = true;
      if (pacing === null) {
        pacing = setTimeout(() => { pacing = null; if (owed) { owed = false; snapshotNow(); } }, Math.max(1, wait));
        pacing.unref?.();
      }
    };
    const unfollow = (): void => {
      if (following !== null) following.turn.listeners.delete(following.listener);
      following = null;
    };
    const follow = (thread: number): void => {
      const turn = deps.liveTurns.get(thread);
      if (turn === undefined || turn.done || (following !== null && following.turn === turn)) return;
      unfollow();
      const listener = (): void => { if (!allowed()) { deny(); return; } offer(); };
      turn.listeners.add(listener);
      following = { thread, turn, listener };
      offer();
    };

    const tick = (): void => {
      if (closed) return;
      if (!allowed()) { deny(); return; }
      if (store.isDemo() && resolved.family === null) {
        const now = demoFingerprint(resolved.key);
        if (now !== fingerprint) { fingerprint = now; send({ k: "changed", thread: resolved.key, seq: ++seq }); }
        return;
      }
      const found = store.liveLeadThreadFor(who.name, resolved.scope);
      const thread = found !== null && who.acceptsHistory(found.ceilingDigest) ? found : null;
      // A settings change can enable or disable sending without adding a message, even in an empty conversation.
      const now = chatFingerprint(principal, who, resolved.scope, thread?.id ?? null);
      // The first tick closes the gap between chat.read and attaching this watch.
      // A write in that gap would otherwise become the silent baseline forever.
      if (now !== fingerprint) send({ k: "changed", thread: resolved.key, seq: ++seq });
      fingerprint = now;
      if (thread !== null) follow(thread.id);
    };
    /** A demo reply being written in this thread: its words, as a running turn would show them. */
    const demoListener = (threadKey: string): void => {
      if (closed || threadKey !== resolved.key) return;
      const writing = demoWriting.get(threadKey);
      if (writing === undefined) { tick(); return; }
      const done = writing.shown >= writing.text.length;
      send({ k: "turn", thread: resolved.key, turn: writing.turn, seq: ++seq, phase: done ? "closed" : "writing", status: done ? "" : "Writing…",
        text: writing.text.slice(0, writing.shown), steps: [], done, ok: done });
    };
    const onWake = (): void => tick();
    watchers.add(onWake);
    demoListeners.add(demoListener);
    const unsubscribeBus = deps.subscribeBus?.(onWake) ?? (() => {});
    // Every write wakes it (the bus), a reply starting wakes it (turnStarted) and a running reply speaks through its own
    // listener: the timer is only a safety net for a missed signal.
    const timer = setInterval(tick, deps.watchPollMs ?? CHAT_WATCH_SAFETY_NET_MS);
    timer.unref?.();
    function stop(): void {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      if (pacing !== null) clearTimeout(pacing);
      unfollow();
      watchers.delete(onWake);
      demoListeners.delete(demoListener);
      unsubscribeBus();
    }
    queueMicrotask(tick);
    return { ok: true, unsubscribe: stop };
  }

  const replyWindow = prepareReplyWindow(store, thread => store.listLeadMessages(thread, MESSAGES_READ));
  const windowQuery = store.handle.prepare(`WITH ${REPLY_CARDS}
    SELECT (SELECT json_array(max(id), count(*), total(chars)) FROM visible) AS messages,
      (SELECT json_array(max(id), sum(revision)) FROM pages) AS pages,
      ${REPLY_TASK_FINGERPRINT} AS tasks,
      (SELECT json_group_array(json_array(id,state,
        CASE WHEN state='confirmed' AND kind='action' AND json_extract(payload_json, '$.operation')='direct_chat_reply'
          THEN json_extract(payload_json, '$.request.chat') END,
        CASE WHEN state='confirmed' AND kind='action' THEN json_extract(outcome_json, '$.request') END, crew) ORDER BY id)
        FROM cards) AS proposals`);
  const queueQuery = store.handle.prepare("SELECT message, status, revision FROM lead_queue WHERE thread = ? ORDER BY message");

  /** A reply card stays confirmed when its message leaves the queue or is held. */
  function threadFingerprint(thread: number, approver: string, repos: readonly string[]): string {
    const { messages, cards } = replyWindow(thread);
    const { proposals, ...window } = windowQuery.get(thread, messages, cards, JSON.stringify(repos))!;
    const statuses = (JSON.parse(String(proposals)) as unknown[][]).flatMap(([, , chat, request]) =>
      typeof chat === "string" && typeof request === "string" ? [deps.directChat?.replyStatus(chat, request)] : []);
    const live = store.liveLeadTurnFor(approver);
    return JSON.stringify([window, queueQuery.all(thread), proposals, statuses, live !== null && live.thread === thread ? [live.id, live.state] : null]);
  }

  // ---- attachments ---------------------------------------------------------------------------------------------------

  /** An attachment refusal keeps its own code and words. */
  function attempt<T>(work: () => T): T {
    try { return work(); } catch (error) {
      if (error instanceof AttachmentError) throw new CompanionChatError(error.code, error.message);
      throw error;
    }
  }

  /** Uploads are an approver's (a viewer can't send, so it has nothing to upload for); the device re-proved first. */
  function uploader(principal: PairedDevicePrincipal): { deviceId: string; account: string } {
    admit(principal);
    approverOf(principal);
    return { deviceId: principal.deviceId, account: principal.accountName };
  }

  /** Whether this account may see a lead thread now: its own, live, under its current ceiling — the central thread or a
   * project or task it can still see. */
  function threadReadable(principal: PairedDevicePrincipal, who: VerifiedApprover, threadId: number | null): boolean {
    if (threadId === null) return store.isDemo();
    const thread = store.getLeadThread(threadId);
    if (thread === null || thread.approver !== who.name || thread.closedAt !== null || !who.acceptsHistory(thread.ceilingDigest)) return false;
    if (thread.scope.kind === "lead") return true;
    if (thread.scope.kind === "project") {
      const repo = thread.scope.key;
      return phoneProjects(runtime, principal).some(one => one.repo === repo);
    }
    if (thread.scope.kind !== "task") return false;
    try { resolveThread(principal, { kind: "task", task: thread.scope.key }); return true; } catch { return false; }
  }

  const unavailable = (): CompanionChatError => new CompanionChatError("not_found", "That attachment isn't available.");

  /** The bytes one listed attachment id names, for this account now, or a refusal that says nothing about why. */
  function sourceOf(principal: PairedDevicePrincipal, who: VerifiedApprover, id: unknown): { bytes: Buffer; mime: string; sha256: string } {
    if (typeof id !== "string") throw new CompanionChatError("invalid_params", "id is required");
    const evidence = /^evidence:([0-9]{1,15}):([0-9]{1,4})$/.exec(id);
    if (evidence !== null) {
      // One of the lead's result images: its turn in a thread this account may see, then the saved record re-verified
      // (the result still in the account's projects, the run still the task's, the file's hash still the recorded one).
      const turn = store.getLeadTurn(Number(evidence[1]));
      if (turn === null || turn.approver !== who.name || !threadReadable(principal, who, turn.thread) || deps.evidenceRoot === undefined) throw unavailable();
      const row = store.listLeadTurnEvidence(turn.id).find(one => one.ordinal === Number(evidence[2]));
      if (row === undefined) throw unavailable();
      const verified = verifyResultImage(store, deps.evidenceRoot, who.repos, { taskId: row.taskId, run: row.run, artifact: row.artifact, sha256: row.sha256 }, true);
      if (!verified.ok) throw unavailable();
      return { bytes: verified.bytes, mime: verified.format === "png" ? "image/png" : "image/jpeg", sha256: row.sha256 };
    }
    if (!isAttachmentId(id)) throw new CompanionChatError("invalid_params", "id must be an attachment id");
    const row = attachmentRow(store, id);
    // An attachment is read through its row only: this account's, and either attached in a thread it may see now or this
    // very iPhone's own unsent upload. Never by its hash, never another device's unsent file, never another account's.
    if (row === null || row.account !== who.name || row.state === "retired") throw unavailable();
    if (row.state === "ready" ? row.deviceId !== principal.deviceId : !threadReadable(principal, who, row.thread)) throw unavailable();
    const bytes = attachmentEngine().files.readBlob(row.sha256, row.bytes);
    if (bytes === null) throw unavailable();
    return { bytes, mime: row.mime, sha256: row.sha256 };
  }

  async function attachmentRead(principal: PairedDevicePrincipal, params: Record<string, unknown>): Promise<unknown> {
    admit(principal);
    const who = approverOf(principal);
    onlyKeys(params, ["id", "offset", "length", "variant"]);
    const variant = params["variant"] ?? "full";
    if (variant !== "full" && variant !== "thumb") throw new CompanionChatError("invalid_params", "variant must be full or thumb");
    const offset = params["offset"] ?? 0, length = params["length"] ?? ATTACHMENT_CHUNK_BYTES;
    if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) throw new CompanionChatError("invalid_params", "offset must be a whole number");
    if (typeof length !== "number" || !Number.isInteger(length) || length < 1 || length > ATTACHMENT_CHUNK_BYTES) throw new CompanionChatError("invalid_params", `length must be 1 to ${ATTACHMENT_CHUNK_BYTES}`);
    const source = sourceOf(principal, who, params["id"]);
    let served = source;
    if (variant === "thumb") {
      if (source.mime !== "image/png" && source.mime !== "image/jpeg") throw new CompanionChatError("invalid_params", "only an image has a thumbnail");
      // Made from bytes just verified above (a cached thumbnail is served only after its source verified again).
      const cached = thumbCache.get(source.sha256);
      const made = cached ?? await thumbnails.run(principal.deviceId, source.sha256, () => (deps.thumbnail ?? sipsThumbnail)(source.bytes))
        .catch(() => ({ bytes: source.bytes, mime: source.mime as "image/png" | "image/jpeg" }));
      if (cached === undefined) {
        thumbCache.set(source.sha256, made);
        if (thumbCache.size > 64) thumbCache.delete(thumbCache.keys().next().value!);
      }
      served = { bytes: made.bytes, mime: made.mime, sha256: createHash("sha256").update(made.bytes).digest("hex") };
      // The conversion waited: everything is proved again before anything goes out — the device, the approver, the row or
      // evidence and the thread or task it lives in — and the source must still be the very bytes the thumbnail was made from.
      admit(principal);
      const again = sourceOf(principal, approverOf(principal), params["id"]);
      if (again.sha256 !== source.sha256) throw unavailable();
    }
    admit(principal);
    if (offset > served.bytes.length) throw new CompanionChatError("invalid_params", "offset is past the end");
    const piece = served.bytes.subarray(offset, Math.min(served.bytes.length, offset + length));
    return { sha256: served.sha256, bytes: served.bytes.length, mime: served.mime, offset, length: piece.length, data: piece.toString("base64") };
  }

  const attachmentHandlers: CompanionChatHandlers["attachments"] = attachmentsRoot === null ? undefined : {
    uploadBegin: (principal, params) => {
      const who = uploader(principal);
      onlyKeys(params, ["idempotencyKey", "kind", "mime", "filename", "sha256", "bytes", "source", "page"]);
      const key = idempotencyKeyOf(params);
      sweep();
      return attempt(() => attachmentEngine().engine.begin(who, key, uploadPromiseOf(params)));
    },
    uploadPart: (principal, params) => {
      const who = uploader(principal);
      onlyKeys(params, ["uploadId", "offset", "data"]);
      return attempt(() => attachmentEngine().engine.part(who, params["uploadId"], params["offset"], params["data"]));
    },
    uploadFinish: (principal, params) => {
      const who = uploader(principal);
      onlyKeys(params, ["uploadId"]);
      const done = attempt(() => attachmentEngine().engine.finish(who, params["uploadId"]));
      admit(principal);
      return done;
    },
    uploadCancel: (principal, params) => {
      const who = uploader(principal);
      onlyKeys(params, ["uploadId"]);
      return attempt(() => attachmentEngine().engine.cancel(who, params["uploadId"]));
    },
    attachmentRead,
  };

  // ---- toolroll demo --------------------------------------------------------------------------------------------------

  function demoFingerprint(threadKey: string): string {
    const lead = deps.demoLead?.() ?? null;
    const writing = demoWriting.get(threadKey);
    return JSON.stringify([lead?.version() ?? null, writing === undefined ? null : [writing.turn, writing.shown >= writing.text.length]]);
  }

  /** The scripted lead's exchanges as a phone thread: the visitor's words, then the reply and its plan as a read-only card. */
  function demoRead(resolved: ThreadResolved, who: VerifiedApprover): Record<string, unknown> {
    const lead = deps.demoLead?.() ?? null;
    const writing = demoWriting.get(resolved.key);
    const messages: PhoneMessage[] = [];
    for (const exchange of lead?.exchanges() ?? []) {
      const at = new Date(0).toISOString();
      const mine = [...demoReceipts.entries()].find(([, value]) => value.message === exchange.id)?.[0].split("\0")[1];
      const still = writing !== undefined && writing.exchange === exchange.id && writing.shown < writing.text.length;
      const attached = (demoAttachments.get(exchange.id) ?? []).map(id => attachmentRow(store, id)).filter(row => row !== null && row.state === "attached" && row.kind !== "page")
        .map(row => phoneAttachmentOf(row!));
      messages.push({ id: exchange.id * 2 - 1, role: "operator", text: exchange.asked, createdAt: at, activity: null, ...(mine === undefined ? {} : { key: mine }),
        delivery: still ? { state: "replying", detail: null } : { state: "answered", detail: null }, cards: [], ...(attached.length === 0 ? {} : { attachments: attached }) });
      if (still) continue;
      messages.push({ id: exchange.id * 2, role: "assistant", text: exchange.reply, createdAt: at, activity: null, cards: [{
        id: exchange.id, kind: "task", label: "New task", state: exchange.state === "proposed" ? "pending" : "confirmed",
        lines: [exchange.plan.title, exchange.plan.goal, ...exchange.plan.boundaries], said: exchange.taskId === null ? null : `Filed ${exchange.taskId}.`,
        note: exchange.state === "proposed" ? "Approve it in Toolroll on your Mac." : null, task: exchange.taskId,
      }] });
    }
    return boundedRead(threadHead(resolved, who, writing !== undefined && writing.shown < writing.text.length), messages, false);
  }

  /** A demo reply written word by word to whoever watches its thread, then `done`. */
  function demoWrite(threadKey: string, text: string, exchange: number | null, done: () => void): void {
    const writing = { turn: ++demoTurn, text, shown: 0, exchange };
    demoWriting.set(threadKey, writing);
    const words = text.split(/(?<=\s)/);
    let index = 0;
    const step = (): void => {
      if (demoWriting.get(threadKey) !== writing) return;
      index++;
      writing.shown = words.slice(0, index).join("").length;
      for (const listener of demoListeners) listener(threadKey);
      if (index < words.length) { const next = setTimeout(step, deps.demoWordMs ?? 70); next.unref?.(); return; }
      done();
      demoWriting.delete(threadKey);
      for (const listener of demoListeners) listener(threadKey);
    };
    const first = setTimeout(step, deps.demoWordMs ?? 70);
    first.unref?.();
  }

  function demoSend(principal: PairedDevicePrincipal, resolved: ThreadResolved, who: VerifiedApprover, key: string, hash: string, text: string, attachmentIds: readonly string[] = []): Record<string, unknown> {
    const receiptKey = `${principal.deviceId}\0${key}`;
    const seen = demoReceipts.get(receiptKey);
    if (seen !== undefined) {
      if (seen.hash !== hash) throw new CompanionChatError("idempotency_key_conflict", "This message was already sent with different words. Check the conversation.");
      return { message: resolved.family === null ? seen.message * 2 - 1 : seen.message, key, replayed: true, delivery: { state: "answered", detail: null } };
    }
    const limited = limits.take(principal.deviceId, principal.accountName, nowMs());
    if (limited !== "ok") throw new CompanionChatError("rate_limited", "You're sending quickly. Wait a moment, then send again.");
    const lead = deps.demoLead?.() ?? null;
    if (lead === null) throw new CompanionChatError("chat_unavailable", "The demo lead isn't running.");
    const demoEngine = attachmentIds.length === 0 ? null : attachmentEngine().engine;
    if (demoEngine !== null) attempt(() => demoEngine.readyForSend({ deviceId: principal.deviceId, account: principal.accountName }, attachmentIds));
    const now = runtime.clock();
    if (resolved.family === null) {
      const exchange = lead.ask(text === "" ? "(attachments)" : text, now);
      if (demoEngine !== null) { attempt(() => demoEngine.attach({ deviceId: principal.deviceId, account: principal.accountName }, attachmentIds, exchange.id * 2 - 1, null)); demoAttachments.set(exchange.id, [...attachmentIds]); }
      demoReceipts.set(receiptKey, { hash, message: exchange.id });
      demoWrite(resolved.key, exchange.reply, exchange.id, () => undefined);
      return { message: exchange.id * 2 - 1, key, replayed: false, delivery: { state: "replying", detail: null } };
    }
    // A task's thread in the demo: the words are kept in that task's own thread, with a short scripted answer.
    const thread = store.openLeadThread(who.name, who, now, resolved.scope).thread;
    const message = store.appendLeadMessage({ thread: thread.id, turn: null, role: "operator", text }, now);
    if (demoEngine !== null) attempt(() => demoEngine.attach({ deviceId: principal.deviceId, account: principal.accountName }, attachmentIds, message, thread.id));
    demoReceipts.set(receiptKey, { hash, message });
    const title = resolved.family.root.title;
    const reply = `This demo lead is scripted, so it can't read "${title}" for real. On your own Mac, the lead reads the task and answers here.`;
    demoWrite(resolved.key, reply, null, () => { store.appendLeadMessage({ thread: thread.id, turn: null, role: "assistant", text: reply }, runtime.clock()); });
    return { message, key, replayed: false, delivery: { state: "replying", detail: null } };
  }

  // ---- card confirm & dismiss (ADR 0006 Slice 3 / chat.cards.v1) ---------------------------------------------------

  function parseCardAct(params: Record<string, unknown>): { cardId: number; key: string } {
    onlyKeys(params, ["card", "idempotencyKey"]);
    const cardId = params["card"];
    if (typeof cardId !== "number" || !Number.isSafeInteger(cardId) || cardId < 1) refuse("invalid_params", "card must be a card id");
    return { cardId: cardId as number, key: idempotencyKeyOf(params) };
  }

  /** A card act's common road: the device and the approver, no demo, the receipt, the limits, then the act with its
   * receipt in one transaction (Codex Wave 2 #5, #6). */
  function cardAct(principal: PairedDevicePrincipal, params: Record<string, unknown>, method: string, act: (who: VerifiedApprover, cardId: number, defer: (signal: () => void) => void) => Record<string, unknown>): Record<string, unknown> {
    const { cardId, key } = parseCardAct(params);
    admit(principal);
    const who = approverOf(principal);
    if (store.isDemo()) refuse("refused", "The demo authorizes nothing.");
    const hash = createHash("sha256").update(JSON.stringify({ v: 1, method, card: cardId })).digest("hex");
    const replay = receipts.replay(principal, key, method, hash);
    if (replay !== null) return replay;
    // Rate-limited like any other act from this iPhone (Codex Wave 2 #6).
    if (limits.take(principal.deviceId, principal.accountName, nowMs()) !== "ok") refuse("rate_limited", "You're acting quickly. Wait a moment, then try again.");
    return receipts.claim(principal, key, method, hash, defer => act(who, cardId, defer));
  }

  function adviceAct(principal: PairedDevicePrincipal, params: Record<string, unknown>, send: boolean) {
    onlyKeys(params, ["advice", "idempotencyKey"]);
    const id = params["advice"];
    if (typeof id !== "string" || !z.uuid().safeParse(id).success) throw new CompanionChatError("invalid_params", "Choose a request.");
    const method = send ? "chat.card.confirm" : "chat.card.dismiss";
    const key = idempotencyKeyOf(params);
    const hash = createHash("sha256").update(JSON.stringify({ method, advice: id })).digest("hex");
    admit(principal);
    const replay = receipts.replay(principal, key, method, hash);
    if (replay !== null) return replay;
    if (limits.take(principal.deviceId, principal.accountName, nowMs()) !== "ok") refuse("rate_limited", "Wait a moment and try again.");
    return receipts.claim(principal, key, method, hash, defer => {
      admit(principal);
      const now = runtime.clock(), who = approverOf(principal);
      const use = authorizePhoneChange(store, principal, method, params, null, now);
      if (use) defer(() => use.committed(runtime.clock()));
      if (!phoneAdvice(principal).some(row => row.id === id)) refuse("not_found", "Request unavailable.");
      const decide = send ? confirmAndDispatchConsultation : declineConsultation;
      decide({ store, who, now }, id);
      return { ok: true };
    });
  }

  const cardConfirm = (principal: PairedDevicePrincipal, params: Record<string, unknown>): Record<string, unknown> => cardAct(principal, params, "chat.card.confirm", (who, cardId, defer) => {
    const now = runtime.clock();
    const proposal = store.getLeadProposal(cardId);
    const act = proposal === null ? null : phoneCardActOf(proposal);
    if (proposal && act?.kind === "approve") {
      const repo = store.lookupRef(act.task)?.repo;
      if (!repo || !who.repos.includes(repo) || !threadReadable(principal, who, proposal.thread)) refuse("not_found", "No such card.");
      const live = planApprovalFor(store, deps.evidenceRoot, act.task, now);
      if (!live || live.digest !== sharedActionPayload(proposal.payload)?.state["approvalDigest"]) refuse("refused", live ? CARD_SUPERSEDED : PLAN_UNAVAILABLE);
    }
    // An approval card is never confirmed by a tap: its passkey verb did it (bound to the card's own terms), and this
    // only settles a card whose exact proof exists.
    const shared = proposal?.kind === "action" ? sharedActionPayload(proposal.payload) : null;
    const ours = proposal && store.getLeadThread(proposal.thread)?.approver === who.name;
    const crewOn = shared?.operation === "crew_enable";
    const phoneChange = ours && act?.kind === "tap" && !crewOn
      ? authorizePhoneCard(store, principal, params, now, proposal.kind, proposal.payload, shared) : undefined;
    if (phoneChange) defer(() => phoneChange.committed(runtime.clock()));
    const outcome = act !== null && (act.kind === "approve" || act.kind === "accept" || act.kind === "resume")
      ? settleProvedCard(store, who, cardId, now)
      : confirmLeadProposal(store, who, cardId, now, {
        authority: "full", via: "phone", deviceId: principal.deviceId, deferSignal: defer, phoneChange,
        ...(deps.evidenceRoot === undefined ? {} : { evidenceRoot: deps.evidenceRoot }),
      });
    if (!outcome.ok) {
      const code = outcome.reason === "not-yours" ? "not_found"
        : outcome.reason === "standing" ? "standing_revoked"
        : outcome.reason === "needs-unlock" ? "passkey_step_up_required"
        : outcome.reason === "needs-confirm" && act !== null && act.kind !== "tap" && act.kind !== "mac" ? "needs_passkey"
        : outcome.reason === "not-confirmable" || outcome.reason === "needs-confirm" ? "not_confirmable"
        : outcome.reason === "not-pending" ? "already_acted"
        : "refused";
      refuse(code, outcome.said);
    }
    if (proposal && shared && crewOn) {
      const use = authorizePhoneCard(store, principal, params, now, proposal.kind, proposal.payload, shared, crewSwitchNeedsLive(store, String(shared.repo), { thread: proposal.thread, job: String(shared.state["job"]) }));
      if (use) defer(() => use.committed(runtime.clock()));
    }
    const done = outcome as Extract<typeof outcome, { ok: true }>;
    return { card: cardId, ok: true, state: done.awaiting === true ? "pending" : "confirmed", said: done.said, task: done.taskId ?? null };
  });

  const cardDismiss = (principal: PairedDevicePrincipal, params: Record<string, unknown>): Record<string, unknown> => cardAct(principal, params, "chat.card.dismiss", (who, cardId) => {
    if (!dismissLeadProposal(store, who, cardId, runtime.clock())) {
      const proposal = store.getLeadProposal(cardId);
      const thread = proposal === null ? null : store.getLeadThread(proposal.thread);
      if (proposal === null || thread === null || thread.approver !== who.name || !who.acceptsHistory(thread.ceilingDigest)) refuse("not_found", "No such card.");
      refuse("already_acted", "That card was already acted on.");
    }
    return { card: cardId, dismissed: true };
  });

  return {
    chatRead: (principal, params) => {
      if ("leadId" in params) return domainChat(principal, params, false);
      admit(principal);
      if (params["pendingAdvice"] === true) {
        onlyKeys(params, ["pendingAdvice", "after"]);
        const rows = phoneAdvice(principal);
        const start = params.after === undefined ? 0 : rows.findIndex(row => row.id === params.after) + 1;
        if (params.after !== undefined && !start) refuse("not_found", "Reload requests.");
        const result = rows.slice(start, start + 6);
        admit(principal);
        return { result, ...(start + result.length < rows.length && { after: result.at(-1)!.id }) };
      }
      const past = pastParam(params);
      const before = params["before"];
      if (before !== undefined && (typeof before !== "number" || !Number.isSafeInteger(before) || before < 1))
        throw new CompanionChatError("invalid_params", "Choose a message in this conversation.");
      const page = crewPage.safeParse({ crewCursor:params.crewCursor,crewBefore:params.crewBefore,jobCursor:params.jobCursor }).data;
      if (!page) throw new CompanionChatError("invalid_params","Check the conversation position.");
      const read = past === null ? readThread(principal, threadParam(params), page, before) : readPast(principal, past, before);
      admit(principal);
      return read;
    },
    chatNew: (principal, params) => {
      onlyKeys(params, ["thread"]);
      if (store.isDemo()) throw new CompanionChatError("unsupported", "The demo keeps one conversation.");
      const started = store.transact(() => {
        admit(principal);
        const who = approverOf(principal);
        const { scope } = resolveThread(principal, threadParam(params));
        const problem = sendProblem(who, scope);
        if (problem !== null) throw new CompanionChatError("chat_off", problem.problem);
        return store.startNewLeadThread(who.name, scope, runtime.clock());
      });
      if (!started.ok) throw new CompanionChatError("busy", "Wait for the reply to finish, or stop it, then start a new conversation.");
      deps.onMutated?.();
      return { ok: true, past: started.closed };
    },
    chatReorder: (principal, params) => {
      let use: ReturnType<typeof authorizePhoneChange> = undefined;
      const ok = store.transact(() => {
        admit(principal);
        const who = approverOf(principal);
        const { scope } = resolveThread(principal, threadParam(params));
        const repo = scope.kind === "project" ? scope.key : scope.kind === "task" ? store.lookupRef(scope.key)?.repo ?? null : null;
        use = authorizePhoneChange(store, principal, "chat.reorder", params, repo, runtime.clock(), scope.kind === "task" && taskNeedsLive(store, scope.key, repo));
        const thread = store.liveLeadThreadFor(who.name, scope);
        return !!thread && who.acceptsHistory(thread.ceilingDigest) && sendProblem(who, scope) === null &&
          deps.queue.queue.reorder(who, thread.id, params["expected"], params["order"]);
      });
      if (ok) (use as ReturnType<typeof authorizePhoneChange>)?.committed(runtime.clock());
      if (ok) deps.onMutated?.();
      return ok;
    },
    chatQueuedRemove: (principal, params) => {
      onlyKeys(params, ["thread", "message"]);
      const message = params["message"];
      let use: ReturnType<typeof authorizePhoneChange> = undefined;
      const ok = store.transact(() => {
        admit(principal);
        const who = approverOf(principal);
        const { scope } = resolveThread(principal, threadParam(params));
        const repo = scope.kind === "project" ? scope.key : scope.kind === "task" ? store.lookupRef(scope.key)?.repo ?? null : null;
        use = authorizePhoneChange(store, principal, "chat.queued.remove", params, repo, runtime.clock(), scope.kind === "task" && taskNeedsLive(store, scope.key, repo));
        const thread = store.liveLeadThreadFor(who.name, scope);
        return typeof message === "number" && Number.isSafeInteger(message) && !!thread && who.acceptsHistory(thread.ceilingDigest) &&
          deps.queue.queue.get(message)?.thread === thread.id && deps.queue.queue.remove(who.name, message, runtime.clock()) === "removed";
      });
      if (ok) (use as ReturnType<typeof authorizePhoneChange>)?.committed(runtime.clock());
      if (ok) deps.onMutated?.();
      return ok;
    },
    chatStop: (principal, params) => {
      let stoppedTurnId: number | null = null;
      const stopped = store.transact(() => {
        admit(principal);
        const who = approverOf(principal);
        const { scope } = resolveThread(principal, threadParam(params));
        const thread = store.liveLeadThreadFor(who.name, scope);
        const live = store.liveLeadTurnFor(who.name);
        if (!thread || !who.acceptsHistory(thread.ceilingDigest) || !live || live.thread !== thread.id ||
          live.id !== params["turn"] || sendProblem(who, scope) !== null) return false;
        const now = runtime.clock();
        const liveView = deps.liveTurns.get(thread.id);
        const screenCheckpoint = liveView !== undefined && liveView.turn === live.id && !liveView.automatic && liveView.work !== undefined
          ? liveView.work.checkpoint(now.getTime() - (liveView.startedAt ?? now.getTime()))
          : null;
        flushRunningTurnWorkForStop(store, live, now, screenCheckpoint);
        const ok = store.failLiveLeadTurnsFor(who.name, "stopped", now, true, live.id) === 1;
        if (ok) stoppedTurnId = live.id;
        return ok;
      });
      if (stopped) {
        if (stoppedTurnId !== null) abortRunningLeadTurn(stoppedTurnId);
        deps.queue.kick();
        deps.onMutated?.();
        for (const watcher of watchers) watcher();
      }
      return stopped;
    },
    sendWorkflow: sendMessage,
    chatSend: (principal, params) => {
      if ("leadId" in params) return domainChat(principal, params, true);
      admit(principal);
      return sendMessage(principal, params);
    },
    chatCardConfirm: (principal, params) => params["advice"] !== undefined ? adviceAct(principal, params, true) : cardConfirm(principal, params),
    chatCardDismiss: (principal, params) => params["advice"] !== undefined ? adviceAct(principal, params, false) : cardDismiss(principal, params),
    chatWatchSubscribe: watch,
    ...(attachmentHandlers === undefined ? {} : { attachments: attachmentHandlers }),
    ...(deps.team === undefined ? {} : { teamLeads: (principal, params) => teamLeads(principal, params, deps.team!),
      teamLeadCreate: (principal, params) => teamLeadCreate(principal, params, deps.team!) }),
    /** The phone's chat room on workspace.events (server/live.ts deviceStream): the lead conversation (null) or one task's,
     * if this approver may watch it now; it changes when the chat watch would say `changed` (threadFingerprint). */
    liveRoomOf: (principal, task) => {
      let who: VerifiedApprover, resolved: ThreadResolved;
      try {
        admit(principal);
        who = approverOf(principal);
        resolved = resolveThread(principal, task === null ? { kind: "lead" } : { kind: "task", task });
      } catch { return null; }
      const asked: ThreadAsked = resolved.family === null ? { kind: "lead" } : { kind: "task", task: resolved.family.root.id };
      return {
        key: resolved.key,
        fingerprint: () => {
          if (store.isDemo() && resolved.family === null) return demoFingerprint(resolved.key);
          const found = store.liveLeadThreadFor(who.name, resolved.scope);
          return chatFingerprint(principal, who, resolved.scope, found && who.acceptsHistory(found.ceilingDigest) ? found.id : null);
        },
        valid: () => {
          try {
            admit(principal);
            const current = approverOf(principal);
            if (!current.acceptsCeiling(who.ceilingDigest)) return false;
            resolveThread(principal, asked);
            who = current;
            return true;
          } catch { return false; }
        },
      };
    },
    /** A reply starts in some thread (server/chat.ts beginLiveTurn): every watch looks now. */
    turnStarted: () => { for (const watcher of watchers) watcher(); },
    close: () => { if (sweeper !== null) clearInterval(sweeper); },
  };
}
