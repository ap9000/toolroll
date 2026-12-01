/**
 * Lead chat from a paired iPhone (ADR 0006, Slice 1): read a thread, send a message, watch a reply being written.
 *
 * Every call runs for one paired device's account, in this process (never a loopback HTTP request, never as this
 * computer's local owner), and is admitted explicitly here:
 *  - the device still stands (daemon + `stands`), and the account is an approver — a viewer gets `not_approver`, never a
 *    read of anyone's conversation;
 *  - a thread is the central conversation or ONE task's family thread, keyed by the family's root, exactly the thread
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
import { createHash } from "node:crypto";
import { sipsThumbnail, ThumbnailPool } from "../canvas-reads.js";
import { verifyResultImage } from "../chat-evidence.js";
import { resolveChannelLead } from "../chat-channel.js";
import { isDirectChatProvider } from "../converse.js";
import { leadChatOf } from "../engine-chat.js";
import { scanForSecrets } from "../evidence.js";
import { leadNameOf } from "../lead-identity.js";
import { CARD_SUPERSEDED, confirmLeadProposal, dismissLeadProposal, phoneCardActOf, phoneCardSuperseded, phoneConfirmable, provedCardOf, settleProvedCard, type PhoneCardAct } from "../lead-doors.js";
import { LEAD_MESSAGE_MAX_CHARS } from "../lead.js";
import type { LeadQueueContext, LeadQueueRow, PersonalQueue } from "../lead-queue.js";
import { verifyApproverStanding, type VerifiedApprover } from "../principal.js";
import { chatSnapshot } from "../server/live.js";
import { decisionsFor, type LiveTurn } from "../server/chat-projection.js";
import { requestContext } from "../server/request-context.js";
import type { ServerRuntime } from "../server/runtime.js";
import type { DemoLead } from "../demo.js";
import { LEAD_THREAD, type LeadThreadScope, type Store, type TaskFamily } from "../store.js";
import { chatKeysOf, chatReceiptOf } from "./chat-origin.js";
import type { PairedDevicePrincipal } from "./daemon.js";
import { TokenBucket } from "./framing.js";
import { claimDeviceIdempotency, deviceAccountStands, DURABLE_RECEIPTS_PER_DEVICE, durableReceiptsOf, getDeviceIdempotency, getPairedDevice, settleDeviceIdempotency } from "./store.js";
import { ATTACHMENT_CHUNK_BYTES, ATTACHMENT_LIMITS, AttachmentError, AttachmentFiles, attachmentRow, attachmentsOfMessages, createChatAttachments, isAttachmentId,
  phoneAttachmentOf, sanitizeAttachmentName, sweepChatAttachments, uploadPromiseOf, type ChatAttachments, type PhoneAttachment } from "./attachments.js";

/** A refusal the phone sees as an RPC error code (daemon.ts sends `{code, message}`). */
export class CompanionChatError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export interface CompanionChatHandlers {
  chatRead: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => Promise<unknown> | unknown;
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

export type CompanionChatRuntime = Pick<ServerRuntime, "store" | "clock" | "familyOf" | "visible" | "managedRepos" | "chatEnablement">;

export interface CompanionChatDeps {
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
}

/** Each watch record, whole, must fit one frame with room to spare (framing.ts LiveWatchBuffer drops a bigger one). */
export const CHAT_WATCH_RECORD_BYTES = 56_000;
/** A whole chat.read response, the RPC envelope included. */
export const CHAT_READ_BYTES = 512 * 1024;
/** Send limits: per iPhone 6 a minute and 60 an hour; per account, across its phones, 10 a minute and 120 an hour. */
export const CHAT_SEND_LIMITS = { device: { perMinute: 6, perHour: 60 }, account: { perMinute: 10, perHour: 120 } } as const;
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
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const IDEMPOTENCY_KEY = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

type ThreadAsked = { kind: "lead" } | { kind: "task"; task: string };
type ThreadResolved = { scope: LeadThreadScope; key: string; family: TaskFamily | null };
type Delivery = { state: "saved" | "waiting" | "replying" | "answered" | "not_sent" | "uncertain"; detail: string | null };

const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");
const clip = (text: string, chars: number): string => (text.length <= chars ? text : text.slice(0, chars));

function threadParam(params: Record<string, unknown>): ThreadAsked {
  const thread = params["thread"];
  if (thread === null || typeof thread !== "object" || Array.isArray(thread)) throw new CompanionChatError("invalid_params", "thread is required");
  const asked = thread as Record<string, unknown>;
  if (asked["kind"] === "lead" && Object.keys(asked).length === 1) return { kind: "lead" };
  if (asked["kind"] === "task" && typeof asked["task"] === "string" && TASK_ID.test(asked["task"]) && Object.keys(asked).length === 2) return { kind: "task", task: asked["task"] };
  throw new CompanionChatError("invalid_params", "thread must be the lead conversation or one task");
}

/** The canonical identity of one send (F5): what was asked, where, with what. The same key with another hash conflicts. */
export function chatRequestHash(thread: { kind: "lead" } | { kind: "task"; key: string }, text: string, context: LeadQueueContext | null, attachments: readonly string[] = []): string {
  return createHash("sha256").update(JSON.stringify({ v: 1, thread: thread.kind, family: thread.kind === "task" ? thread.key : null, text, attachments, context })).digest("hex");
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
function deliveryOf(row: LeadQueueRow, ahead: boolean): Delivery {
  switch (row.status) {
    case "queued":
      if (row.error?.startsWith("Waiting: ") === true) return { state: "waiting", detail: row.error.slice("Waiting: ".length) };
      return ahead ? { state: "waiting", detail: "Waiting for your earlier messages…" } : { state: "saved", detail: null };
    case "running": return { state: "replying", detail: null };
    case "answered": return { state: "answered", detail: null };
    case "uncertain": return { state: "uncertain", detail: row.error ?? "Delivery could not be confirmed. Nothing was sent again." };
    default: return { state: "not_sent", detail: row.error ?? "It was not sent." };
  }
}

/** One send's limits: a minute bucket and an hour bucket per device and per account, each its own; a send takes from all
 * four or from none. */
class SendLimits {
  private readonly buckets = new Map<string, TokenBucket>();
  private bucket(key: string, perMin: number, burst: number, nowMs: number): TokenBucket {
    let bucket = this.buckets.get(key);
    if (bucket === undefined) {
      if (this.buckets.size > 4_096) this.buckets.clear();
      bucket = new TokenBucket(perMin, burst, nowMs);
      this.buckets.set(key, bucket);
    }
    return bucket;
  }
  take(deviceId: string, account: string, nowMs: number): "ok" | "minute" | "hour" {
    const { device, account: person } = CHAT_SEND_LIMITS;
    const minute = [this.bucket(`d:m:${deviceId}`, device.perMinute, device.perMinute, nowMs), this.bucket(`a:m:${account}`, person.perMinute, person.perMinute, nowMs)];
    const hour = [this.bucket(`d:h:${deviceId}`, device.perHour / 60, device.perHour, nowMs), this.bucket(`a:h:${account}`, person.perHour / 60, person.perHour, nowMs)];
    if (minute.some(one => one.available(nowMs) < 1)) return "minute";
    if (hour.some(one => one.available(nowMs) < 1)) return "hour";
    for (const one of [...minute, ...hour]) one.take(1, nowMs);
    return "ok";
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
    k: "turn", thread: key, turn, seq, phase: snapshot.phase, status: clip(snapshot.status, WATCH_STATUS_CHARS),
    text: clip(snapshot.text, WATCH_TEXT_CHARS), steps, done: snapshot.done, ok: snapshot.ok,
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
type PhoneCard = { id: number; kind: string; label: string; state: string; lines: string[]; said: string | null; note: string | null; task: string | null; truncated?: true; canConfirm?: boolean; actionLabel?: string;
  /** An approval card: which passkey verb and exactly what it binds (task and plan digest; task, run and receipt; task and
   * stopped attempt). The card settles on the Mac once a proof for exactly that exists. */
  act?: PhoneApprovalAct;
  /** A tap card that also needs this phone's approvals unlocked (a steer Resume). */
  unlock?: true };
/** An attachment as a read lists it: one of the person's files (`id` its attachment id) or one of the lead's result
 * images (`id` = `evidence:<turn>:<ordinal>`). */
type PhoneFile = PhoneAttachment & { caption?: string };
type PhoneMessage = { id: number; role: "operator" | "assistant"; text: string; truncated?: true; createdAt: string; activity: string | null; key?: string; delivery?: Delivery; cards: PhoneCard[];
  attachments?: PhoneFile[] };

/** Every field a read keeps has a ceiling, so no single field can carry a response past its budget. */
const READ_LIMITS = { cards: 8, cardBytes: 24 * 1024, label: 200, kind: 40, state: 20, task: 200, activity: 200, detail: 300, key: 64, createdAt: 40,
  leadName: 80, problem: 500, title: 300, threadKey: 220, attachments: 24, filename: 120, caption: 300 } as const;

/** One listed attachment, every field capped. */
const boundedFile = (file: PhoneFile): PhoneFile => ({
  id: clip(file.id, 64), kind: file.kind, mime: clip(file.mime, 40), bytes: file.bytes, sha256: clip(file.sha256, 64), filename: clip(file.filename, READ_LIMITS.filename),
  ...(file.caption === undefined ? {} : { caption: clip(file.caption, READ_LIMITS.caption) }), ...(file.unavailable === true ? { unavailable: true as const } : {}),
});
/** What a card that can't be shown here whole says instead of its terms (it never has an action on the phone). */
export const CARD_UNAVAILABLE = "Too long to show here. Open it on your Mac.";

/** A card, bounded: every field capped. A card cut anywhere says so (the phone then offers only "Open on your Mac"); a
 * card still too big after that is replaced whole by an unavailable card — never terms in part beside an action. */
function boundedCard(card: PhoneCard): PhoneCard {
  const head = { id: card.id, kind: clip(card.kind, READ_LIMITS.kind), label: clip(card.label, READ_LIMITS.label), state: clip(card.state, READ_LIMITS.state),
    task: card.task === null ? null : clip(card.task, READ_LIMITS.task) };
  const unavailable: PhoneCard = { ...head, lines: [], said: null, note: CARD_UNAVAILABLE, truncated: true };
  const cut = card.kind.length > READ_LIMITS.kind || card.label.length > READ_LIMITS.label || card.state.length > READ_LIMITS.state
    || (card.task?.length ?? 0) > READ_LIMITS.task || card.lines.length > CARD_LINES || card.lines.some(line => line.length > CARD_LINE_CHARS)
    || (card.said?.length ?? 0) > CARD_WORDS_CHARS || (card.note?.length ?? 0) > CARD_WORDS_CHARS;
  const actionLabel = typeof card.actionLabel === "string" && card.actionLabel.trim() !== "" ? clip(card.actionLabel.trim(), 60) : undefined;
  // ADR 0006 F7: a cut/truncated card NEVER carries an action on the phone.
  const bounded: PhoneCard = cut || card.truncated === true
    ? { ...head, lines: card.lines.slice(0, CARD_LINES).map(line => clip(line, CARD_LINE_CHARS)), said: card.said === null ? null : clip(card.said, CARD_WORDS_CHARS),
      note: card.note === null ? null : clip(card.note, CARD_WORDS_CHARS), truncated: true }
    : { ...head, lines: card.lines, said: card.said, note: card.note,
      ...(card.canConfirm === true ? { canConfirm: true } : {}),
      ...(actionLabel === undefined ? {} : { actionLabel }),
      // An approval act carries ids and digests only: one too long to be what the Mac makes is left off (never cut).
      ...(card.act !== undefined && card.act.task.length <= READ_LIMITS.task && (card.act.kind !== "approve" || card.act.digest.length <= 128)
        && (card.act.kind !== "accept" || card.act.receiptDigest.length <= 128) ? { act: card.act } : {}),
      ...(card.unlock === true && card.canConfirm === true ? { unlock: true as const } : {}) };
  return bytesOf(bounded) <= READ_LIMITS.cardBytes ? bounded : unavailable;
}

/** A message with every field but its text capped (the text is cut, last, only when one message alone is too big). */
function boundedMessage(message: PhoneMessage): PhoneMessage {
  return {
    id: message.id, role: message.role, text: message.text, ...(message.truncated === true ? { truncated: true as const } : {}),
    createdAt: clip(message.createdAt, READ_LIMITS.createdAt), activity: message.activity === null ? null : clip(message.activity, READ_LIMITS.activity),
    ...(message.key === undefined ? {} : { key: clip(message.key, READ_LIMITS.key) }),
    ...(message.delivery === undefined ? {} : { delivery: { state: message.delivery.state, detail: message.delivery.detail === null ? null : clip(message.delivery.detail, READ_LIMITS.detail) } }),
    cards: message.cards.slice(0, READ_LIMITS.cards).map(boundedCard),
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

export function createCompanionChat(deps: CompanionChatDeps): CompanionChatHandlers & { turnStarted: (thread: number) => void; close: () => void } {
  const { runtime } = deps;
  const store: Store = runtime.store;
  const nowMs = deps.nowMs ?? (() => runtime.clock().getTime());
  const limits = new SendLimits();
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

  function stands(principal: PairedDevicePrincipal): boolean {
    const device = getPairedDevice(store.handle, principal.deviceId);
    const identity = store.workspaceIdentity();
    if (device === null || device.revokedAt !== null || device.activatedAt === null || device.recoveryGeneration !== identity.recoveryGeneration
      || device.accountName !== principal.accountName || identity.recoveryGeneration !== principal.recoveryGeneration || identity.id !== principal.workspaceId) return false;
    return deviceAccountStands(device, store.accountOf(principal.accountName));
  }

  const asAccount = <T>(principal: PairedDevicePrincipal, work: () => T): T =>
    requestContext.run({ csrf: "", returnTo: "/", actor: principal.accountName }, work);

  /** The account as an approver over the projects the console admits for it now, or `not_approver`. */
  function approverOf(principal: PairedDevicePrincipal): VerifiedApprover {
    const account = store.accountOf(principal.accountName);
    if (account === null || account.revokedAt !== null) throw new CompanionChatError("standing_revoked", "This iPhone is no longer paired.");
    if (account.role !== "approver") throw new CompanionChatError("not_approver", CHAT_NOT_APPROVER);
    const repos = asAccount(principal, () => runtime.managedRepos());
    const verified = verifyApproverStanding(store, principal.accountName, account.generation, repos);
    if (!verified.ok) throw new CompanionChatError("not_approver", CHAT_NOT_APPROVER);
    return verified.who;
  }

  /** The thread asked for, as the console keys it (task-views.ts taskChatFocus: the family's root). */
  function resolveThread(principal: PairedDevicePrincipal, asked: ThreadAsked): ThreadResolved {
    if (asked.kind === "lead") return { scope: LEAD_THREAD, key: "lead", family: null };
    const family = asAccount(principal, () => runtime.familyOf(asked.task));
    const visible = family !== null && family.problem === null && asAccount(principal, () => runtime.visible(family.current.repo) && runtime.visible(family.root.repo));
    if (family === null || !visible) throw new CompanionChatError("not_found", "No such task.");
    return { scope: { kind: "task", key: family.root.id }, key: `task:${family.root.id}`, family };
  }

  function admit(principal: PairedDevicePrincipal): void {
    if (!stands(principal)) throw new CompanionChatError("standing_revoked", "This iPhone is no longer paired.");
  }

  /** Why sending is off right now (plain words), or null. Phone chat is membership chat, as a paired chat app's is. */
  function sendProblem(): string | null {
    if (store.isDemo()) return deps.demoLead?.() == null ? "The demo lead isn't running." : null;
    const config = store.getChatConfig();
    if (config === null) return "Chat isn't set up yet. Choose a chat provider in Toolroll settings on your Mac.";
    if (isDirectChatProvider(config.provider)) return "Chat from the iPhone uses your membership login. Direct API chat stays on your Mac.";
    const enabled = runtime.chatEnablement();
    return enabled.ok ? null : enabled.why;
  }

  // ---- read --------------------------------------------------------------------------------------------------------

  function threadHead(resolved: ThreadResolved, who: VerifiedApprover, busy: boolean): Record<string, unknown> {
    const problem = sendProblem();
    return {
      v: 1, key: resolved.key,
      thread: resolved.family === null ? { kind: "lead" } : { kind: "task", task: resolved.family.root.id, title: resolved.family.root.title },
      leadName: leadNameOf(store, who.name), canSend: problem === null, problem, busy,
    };
  }

  function readThread(principal: PairedDevicePrincipal, asked: ThreadAsked): Record<string, unknown> {
    const who = approverOf(principal);
    const resolved = resolveThread(principal, asked);
    if (store.isDemo() && resolved.family === null) return demoRead(resolved, who);
    // A read only reads: it opens no thread. A thread kept under another ceiling reads as empty (the next send replaces it).
    const found = store.liveLeadThreadFor(who.name, resolved.scope);
    const thread = found !== null && found.ceilingDigest === who.ceilingDigest ? found : null;
    if (thread === null) return boundedRead(threadHead(resolved, who, false), [], false);
    const rows = store.listLeadMessages(thread.id, MESSAGES_READ + 1);
    const earlier = rows.length > MESSAGES_READ;
    const messages = earlier ? rows.slice(1) : rows;
    const proposals = store.listLeadProposals(thread.id);
    const live = store.liveLeadTurnFor(who.name);
    const pending = live !== null && live.thread === thread.id ? live : null;
    const asks = new Map(messages.flatMap(one => { const asked = one.role === "assistant" && one.turn !== null ? store.leadAsk(one.turn) : null; return asked === null ? [] : [[asked.turn, asked] as const]; }));
    // The console's own projection (engine-chat.ts): the same shaped replies and the same cards as /chat.
    const projected = leadChatOf({ room: resolved.key, session: null, leadName: leadNameOf(store, who.name), canSend: false, problem: null, project: null,
      messages, proposals, decisions: decisionsFor(store, proposals), pending, ask: null, asks });
    const queueRows = deps.queue.queue.forThread(thread.id);
    const queued = new Map(queueRows.map(row => [row.message, row] as const));
    const keys = chatKeysOf(store.handle, principal.deviceId, thread.id);
    const files = filesOf(messages);
    const proposalById = new Map(proposals.map(p => [p.id, p] as const));
    const phoneMessages: PhoneMessage[] = projected.messages.map(message => {
      const row = queued.get(message.id);
      const ahead = row !== undefined && queueRows.some(other => other.message < row.message && (other.status === "queued" || other.status === "running"));
      const key = keys.get(message.id);
      const attached = files.get(message.id);
      return {
        id: message.id, role: message.role, text: message.text, createdAt: message.createdAt, activity: message.activity,
        ...(key === undefined ? {} : { key }),
        ...(row === undefined ? {} : { delivery: deliveryOf(row, ahead) }),
        ...(attached === undefined ? {} : { attachments: attached }),
        cards: message.cards.map(card => {
          const proposal = proposalById.get(card.id);
          const task = card.links.find(link => link.task !== null)?.task ?? (card.primary?.kind === "link" ? card.primary.task : null) ?? null;
          const act = proposal === undefined || card.data ? null : phoneCardActOf(proposal);
          // An approval card whose exact act a passkey verb already did reads as done, before its settle reaches the Mac.
          if (act !== null && (act.kind === "approve" || act.kind === "accept" || act.kind === "resume")) {
            // A plan rewritten since the card: it says so, offers nothing, and never reads as Approved (Codex final #5).
            if (phoneCardSuperseded(store, act)) return { id: card.id, kind: card.kind, label: card.label, state: "expired", lines: card.lines, said: null, note: CARD_SUPERSEDED, task };
            const done = provedCardOf(store, act);
            if (done !== null) return { id: card.id, kind: card.kind, label: card.label, state: "confirmed", lines: card.lines, said: done, note: null, task };
            return { id: card.id, kind: card.kind, label: card.label, state: card.state, lines: card.lines, said: card.said, note: card.note, task, ...(pending === null ? { act } : {}) };
          }
          const canConfirm = card.state === "pending" && proposal !== undefined && phoneConfirmable(proposal.kind, proposal.payload);
          const actionLabel = card.primary?.kind === "confirm" ? card.primary.label : undefined;
          return {
            id: card.id, kind: card.kind, label: card.label, state: card.state, lines: card.lines, said: card.said, note: card.note, task,
            ...(canConfirm ? { canConfirm: true } : {}),
            ...(actionLabel === undefined ? {} : { actionLabel }),
            ...(canConfirm && proposal!.kind === "steer" && proposal!.payload["mode"] === "resume" ? { unlock: true as const } : {}),
          };
        }),
      };
    });
    return boundedRead(threadHead(resolved, who, pending !== null), phoneMessages, earlier);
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

  // ---- send --------------------------------------------------------------------------------------------------------

  function sendMessage(principal: PairedDevicePrincipal, params: Record<string, unknown>): Record<string, unknown> {
    // 1. Parameters.
    const asked = threadParam(params);
    const key = params["idempotencyKey"], raw = params["text"];
    if (typeof key !== "string" || !IDEMPOTENCY_KEY.test(key)) throw new CompanionChatError("invalid_params", "idempotencyKey must be a UUID");
    if (typeof raw !== "string") throw new CompanionChatError("invalid_params", "text is required");
    for (const extra of Object.keys(params)) if (!["thread", "text", "idempotencyKey", "attachments"].includes(extra)) throw new CompanionChatError("invalid_params", `unknown parameter ${extra}`);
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
    const context: LeadQueueContext | null = resolved.family === null ? null : { task: resolved.family.root.id };
    // The request's identity names its attachments by id, in order: immutable, so a replay is recognised without reading
    // their state (they were consumed by the first send).
    const hash = chatRequestHash(resolved.family === null ? { kind: "lead" } : { kind: "task", key: resolved.family.root.id }, text, context, attachmentIds);
    if (store.isDemo()) return demoSend(principal, resolved, who, key, hash, text, attachmentIds);
    // 3. The durable receipt (F5): the same key and request is the same message, whatever session the person is in now,
    // and whatever became of its attachments since.
    const receipt = chatReceiptOf(store.handle, principal.deviceId, key);
    if (receipt !== null) {
      if (receipt.requestHash !== hash) throw new CompanionChatError("idempotency_key_conflict", "This message was already sent with different words. Check the conversation.");
      const row = deps.queue.queue.get(receipt.message);
      return { message: receipt.message, key, replayed: true, delivery: row === null ? { state: "not_sent", detail: "It was not sent." } : deliveryOf(row, false) };
    }
    // 4. A new send's attachments: this iPhone's own, finished and unsent, within a message's limits.
    const engineHere = attachmentIds.length === 0 ? null : attachmentEngine().engine;
    if (engineHere !== null) attempt(() => engineHere.readyForSend({ deviceId: principal.deviceId, account: principal.accountName }, attachmentIds));
    // 5. Limits on new sends only: per iPhone and per account, a minute and an hour each.
    const limited = limits.take(principal.deviceId, principal.accountName, nowMs());
    if (limited !== "ok") throw new CompanionChatError("rate_limited", limited === "minute" ? "You're sending quickly. Wait a moment, then send again." : "You've sent a lot this hour. Try again later, or use Toolroll on your Mac.");
    const problem = sendProblem();
    if (problem !== null) throw new CompanionChatError("chat_unavailable", problem);
    // 6 and 7, one transaction: the conversation (this may start a membership session and open the thread, as a paired
    // chat app's first message does), then the message, its queue row, its origin and receipt and a ledger line, under
    // the caps shared with the console. Any refusal in here (busy, a full queue, a racing conflict) rolls ALL of it back:
    // a refused send leaves no session, no thread and no row behind.
    const now = runtime.clock();
    const queued = store.transact(() => {
      const conversation = resolveChannelLead(store, { approver: who.name, approverGeneration: who.generation }, who.repos, now, resolved.scope);
      if (!conversation.ok) {
        throw new CompanionChatError(conversation.reason === "busy" ? "busy" : "chat_unavailable",
          conversation.said ?? (conversation.reason === "busy" ? "The lead is finishing a reply on your Mac. Send again in a moment." : "Chat isn't available right now."));
      }
      const identity = store.workspaceIdentity();
      const device = getPairedDevice(store.handle, principal.deviceId);
      if (device === null) throw new CompanionChatError("standing_revoked", "This iPhone is no longer paired.");
      const decided = deps.queue.queue.queueFromPhone({
        approver: conversation.who.name, approverGeneration: conversation.who.generation, session: conversation.session.id, ceilingDigest: conversation.who.ceilingDigest,
        thread: conversation.thread.id, text, requestId: createHash("sha256").update(`${principal.deviceId}\0${key}`).digest("hex").slice(0, 32), context,
        origin: { deviceId: principal.deviceId, account: principal.accountName, accountGeneration: device.accountGeneration, workspaceId: identity.id,
          recoveryGeneration: identity.recoveryGeneration, idempotencyKey: key, requestHash: hash, session: conversation.session.id, thread: conversation.thread.id, threadKey: resolved.key },
      }, now);
      if (decided.kind === "conflict") throw new CompanionChatError("idempotency_key_conflict", "This message was already sent with different words. Check the conversation.");
      if (decided.kind === "full") throw new CompanionChatError("queue_full", decided.message);
      // The attachments become this message's in the same transaction: a race for one loses the whole send.
      if (engineHere !== null && !decided.already) attempt(() => engineHere.attach({ deviceId: principal.deviceId, account: principal.accountName }, attachmentIds, decided.row.message, conversation.thread.id));
      return decided;
    });
    deps.queue.kick();
    for (const watcher of watchers) watcher();
    return { message: queued.row.message, key, replayed: queued.already, delivery: deliveryOf(queued.row, false) };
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
      try { admit(principal); approverOf(principal); resolveThread(principal, resolved.family === null ? { kind: "lead" } : { kind: "task", task: resolved.family.root.id }); return true; }
      catch { return false; }
    };
    const deny = (): void => { stop(); end?.("denied"); };

    const snapshotNow = (): void => {
      if (following === null || closed) return;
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
      const thread = found !== null && found.ceilingDigest === who.ceilingDigest ? found : null;
      const now = thread === null ? "none" : threadFingerprint(thread.id, who.name);
      if (fingerprint !== null && now !== fingerprint) send({ k: "changed", thread: resolved.key, seq: ++seq });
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
    const timer = setInterval(tick, deps.watchPollMs ?? 2_000);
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

  /** What a phone watching a thread would see change: its messages, its queue rows and a reply running in it. */
  function threadFingerprint(thread: number, approver: string): string {
    const last = store.handle.prepare("SELECT max(id) AS id, count(*) AS n, total(length(text)) AS chars FROM lead_message WHERE thread = ?").get(thread);
    const queue = store.handle.prepare("SELECT message, status, revision FROM lead_queue WHERE thread = ? ORDER BY message").all(thread);
    const proposals = store.handle.prepare("SELECT id, state FROM lead_proposal WHERE thread = ? ORDER BY id").all(thread);
    const live = store.liveLeadTurnFor(approver);
    return JSON.stringify([last, queue, proposals, live !== null && live.thread === thread ? [live.id, live.state] : null]);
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

  const keyParam = (params: Record<string, unknown>): string => {
    const key = params["idempotencyKey"];
    if (typeof key !== "string" || !IDEMPOTENCY_KEY.test(key)) throw new CompanionChatError("invalid_params", "idempotencyKey must be a UUID");
    return key.toLowerCase();
  };

  function onlyParams(params: Record<string, unknown>, allowed: readonly string[]): void {
    for (const name of Object.keys(params)) if (!allowed.includes(name)) throw new CompanionChatError("invalid_params", `unknown parameter ${name}`);
  }

  /** Whether this account may see a lead thread now: its own, live, under its current ceiling — the central thread or a
   * task it can still see (a project's thread is not the phone's). */
  function threadReadable(principal: PairedDevicePrincipal, who: VerifiedApprover, threadId: number | null): boolean {
    if (threadId === null) return store.isDemo();
    const thread = store.getLeadThread(threadId);
    if (thread === null || thread.approver !== who.name || thread.closedAt !== null || thread.ceilingDigest !== who.ceilingDigest) return false;
    if (thread.scope.kind === "lead") return true;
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
      const verified = verifyResultImage(store, deps.evidenceRoot, who.repos, { taskId: row.taskId, run: row.run, artifact: row.artifact, sha256: row.sha256 });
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
    onlyParams(params, ["id", "offset", "length", "variant"]);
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
      onlyParams(params, ["idempotencyKey", "kind", "mime", "filename", "sha256", "bytes", "source", "page"]);
      const key = keyParam(params);
      sweep();
      return attempt(() => attachmentEngine().engine.begin(who, key, uploadPromiseOf(params)));
    },
    uploadPart: (principal, params) => {
      const who = uploader(principal);
      onlyParams(params, ["uploadId", "offset", "data"]);
      return attempt(() => attachmentEngine().engine.part(who, params["uploadId"], params["offset"], params["data"]));
    },
    uploadFinish: (principal, params) => {
      const who = uploader(principal);
      onlyParams(params, ["uploadId"]);
      const done = attempt(() => attachmentEngine().engine.finish(who, params["uploadId"]));
      admit(principal);
      return done;
    },
    uploadCancel: (principal, params) => {
      const who = uploader(principal);
      onlyParams(params, ["uploadId"]);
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
    const thread = store.openLeadThread(who.name, who.ceilingDigest, now, resolved.scope).thread;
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
    for (const k of Object.keys(params)) {
      if (k !== "card" && k !== "idempotencyKey") throw new CompanionChatError("invalid_params", `unknown parameter ${k}`);
    }
    const cardId = params["card"];
    if (typeof cardId !== "number" || !Number.isSafeInteger(cardId) || cardId < 1) {
      throw new CompanionChatError("invalid_params", "card must be a card id");
    }
    const key = params["idempotencyKey"];
    if (typeof key !== "string" || !IDEMPOTENCY_KEY.test(key)) {
      throw new CompanionChatError("invalid_params", "idempotencyKey must be a UUID");
    }
    return { cardId, key: key.toLowerCase() };
  }

  function cardReceipt(principal: PairedDevicePrincipal, key: string, method: string, hash: string): Record<string, unknown> | null {
    const row = getDeviceIdempotency(store.handle, principal.deviceId, key);
    if (row === null) return null;
    if (row.method !== method || row.requestHash !== hash) {
      throw new CompanionChatError("idempotency_key_conflict", "This action was already sent with different details.");
    }
    if (row.state !== "completed" || row.outcomeJson === null) {
      throw new CompanionChatError("outcome_unknown", "An earlier attempt didn't finish cleanly. Refresh to check the card.");
    }
    const stored = JSON.parse(row.outcomeJson) as { kind: "ok"; value: Record<string, unknown> };
    return { ...stored.value, replayed: true };
  }

  /** A receipt claimed, the act done and its answer settled in ONE transaction (Codex Wave 2 #5): a crash leaves all of
   * them or none, and a refusal (thrown) rolls the claim back with everything else, so the same tap may be tried again. The
   * paired-device principal is re-proved inside it, on every install (Codex Wave 2 #6). */
  function oneCardAct(principal: PairedDevicePrincipal, key: string, method: string, hash: string, act: (defer: (signal: () => void) => void) => Record<string, unknown>): Record<string, unknown> {
    const signals: (() => void)[] = [];
    const out = store.transact(() => {
      admit(principal);
      const now = runtime.clock();
      if (getDeviceIdempotency(store.handle, principal.deviceId, key) === null && durableReceiptsOf(store.handle, principal.deviceId) >= DURABLE_RECEIPTS_PER_DEVICE) {
        throw new CompanionChatError("receipts_full", "This iPhone has acted as many times as Toolroll keeps for one phone. Remove it in Settings → Phone on your Mac and pair it again.");
      }
      const claim = claimDeviceIdempotency(store.handle, { deviceId: principal.deviceId, idempotencyKey: key, method, requestHash: hash, now });
      if (claim.status === "completed") return { ...(JSON.parse(claim.outcomeJson) as { value: Record<string, unknown> }).value, replayed: true };
      if (claim.status !== "claimed") throw new CompanionChatError(claim.status === "conflict" ? "idempotency_key_conflict" : "outcome_unknown", "This action was already sent with different details.");
      const value = act(signal => signals.push(signal));
      settleDeviceIdempotency(store.handle, principal.deviceId, key, "completed", JSON.stringify({ kind: "ok", value }), now);
      return { ...value, replayed: false };
    });
    for (const signal of signals) signal();
    if (out["replayed"] !== true) { deps.onMutated?.(); for (const watcher of watchers) watcher(); }
    return out;
  }

  function cardConfirm(principal: PairedDevicePrincipal, params: Record<string, unknown>): Record<string, unknown> {
    const { cardId, key } = parseCardAct(params);
    admit(principal);
    const who = approverOf(principal);
    if (store.isDemo()) throw new CompanionChatError("refused", "The demo authorizes nothing.");
    const hash = createHash("sha256").update(JSON.stringify({ v: 1, method: "chat.card.confirm", card: cardId })).digest("hex");
    const replay = cardReceipt(principal, key, "chat.card.confirm", hash);
    if (replay !== null) return replay;
    const limited = limits.take(principal.deviceId, principal.accountName, nowMs());
    if (limited !== "ok") throw new CompanionChatError("rate_limited", "You're acting quickly. Wait a moment, then try again.");

    return oneCardAct(principal, key, "chat.card.confirm", hash, defer => {
      const now = runtime.clock();
      const proposal = store.getLeadProposal(cardId);
      const act = proposal === null ? null : phoneCardActOf(proposal);
      // An approval card is never confirmed by a tap: its passkey verb did it (bound to the card's own terms), and this
      // only settles a card whose exact proof exists.
      const outcome = act !== null && (act.kind === "approve" || act.kind === "accept" || act.kind === "resume")
        ? settleProvedCard(store, who, cardId, now)
        : confirmLeadProposal(store, who, cardId, now, {
          authority: "full", via: "phone", deviceId: principal.deviceId, deferSignal: defer,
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
        throw new CompanionChatError(code, outcome.said);
      }
      return { card: cardId, ok: true, state: outcome.awaiting === true ? "pending" : "confirmed", said: outcome.said, task: outcome.taskId ?? null };
    });
  }

  function cardDismiss(principal: PairedDevicePrincipal, params: Record<string, unknown>): Record<string, unknown> {
    const { cardId, key } = parseCardAct(params);
    admit(principal);
    const who = approverOf(principal);
    if (store.isDemo()) throw new CompanionChatError("refused", "The demo authorizes nothing.");
    const hash = createHash("sha256").update(JSON.stringify({ v: 1, method: "chat.card.dismiss", card: cardId })).digest("hex");
    const replay = cardReceipt(principal, key, "chat.card.dismiss", hash);
    if (replay !== null) return replay;
    // Rate-limited like any other act from this iPhone (Codex Wave 2 #6).
    const limited = limits.take(principal.deviceId, principal.accountName, nowMs());
    if (limited !== "ok") throw new CompanionChatError("rate_limited", "You're acting quickly. Wait a moment, then try again.");

    return oneCardAct(principal, key, "chat.card.dismiss", hash, () => {
      const dismissed = dismissLeadProposal(store, who, cardId, runtime.clock());
      if (!dismissed) {
        const proposal = store.getLeadProposal(cardId);
        const thread = proposal === null ? null : store.getLeadThread(proposal.thread);
        if (proposal === null || thread === null || thread.approver !== who.name) throw new CompanionChatError("not_found", "No such card.");
        throw new CompanionChatError("already_acted", "That card was already acted on.");
      }
      return { card: cardId, dismissed: true };
    });
  }

  return {
    chatRead: (principal, params) => { admit(principal); const read = readThread(principal, threadParam(params)); admit(principal); return read; },
    chatSend: (principal, params) => { admit(principal); return sendMessage(principal, params); },
    chatCardConfirm: (principal, params) => cardConfirm(principal, params),
    chatCardDismiss: (principal, params) => cardDismiss(principal, params),
    chatWatchSubscribe: watch,
    ...(attachmentHandlers === undefined ? {} : { attachments: attachmentHandlers }),
    /** A reply starts in some thread (server/chat.ts beginLiveTurn): every watch looks now. */
    turnStarted: () => { for (const watcher of watchers) watcher(); },
    close: () => { if (sweeper !== null) clearInterval(sweeper); },
  };
}
