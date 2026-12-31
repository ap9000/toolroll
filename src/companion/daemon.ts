/**
 * Gate 1 Companion Daemon Engine — Pairing Ceremony, Noise IKpsk2 Session Manager,
 * PairedDevicePrincipal (NEVER loopback / requestFromThisComputer === false),
 * and Explicit Read-Only RPC Allowlist (`docs/plans/companion-app/threat-model-and-routes.md`).
 *
 * Wire: `docs/plans/companion-app/noise-relay-protocol.md` §1–§3 and test/fixtures/companion-wire.json.
 *
 * Pairing (one state machine per pairing; every transition is synchronous — nothing awaits between a check and the
 * state it sets):
 *   awaiting_scan → (some socket passes message 1) awaiting_ready → (the first socket to prove the pairing PSK with
 *   `pair.ready`) awaiting_confirm → (owner confirms; the row is saved PENDING) confirming → (relays admitted; the
 *   outcome RES with the PSK entropy is sent — the linearization point) finishing → (`pair.done` or the phone's first
 *   hello activates the row) paired. A second socket that proves the PSK while one is attached contests the pairing.
 *   Terminal states (paired, cancelled, expired, contested, failed) are kept 60 s for Settings, then forgotten.
 *
 * Sessions: a known phone's message 1 gets message 2 (padded to one size for every outcome). A retired phone, or one
 * whose account no longer stands, gets an authenticated `refused` message 2 instead. The phone's first transport
 * message must be `device.hello`; a live session that loses standing gets a stream-0 ERROR and closes 4403.
 */

import { TerminalRelayBudget } from "./terminal-stream.js";
import { strictJsonParse } from "../converse.js";
import { PHONE_QUEUE_BYTES } from "../live-terminal.js";
import { phoneAct, phoneParams, PhoneProofRequired } from "./phone-policy.js";
import { TerminalConnection, TERMINAL_FEATURE, TERMINAL_SETTINGS, TERMINAL_METHODS, type TerminalHandlers } from "./terminals.js";
import { TerminalRefusal } from "./terminal-access.js";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { recordPhoneConnection } from "../mac-permission-status.js";
import type { Store } from "../store.js";
import { activePasskeyLease, observePhoneSessions, phoneActivity, clearPasskeyLeases, setPhoneApprovalPolicy } from "./passkey-gate.js";
import { DEFAULT_PHONE_APPROVAL_WINDOW } from "../phone-approvals-schema.js";
import { pathsAllowed, type CompanionPath } from "./paths.js";
import type { CompanionCanvasHandlers } from "./canvas.js";
import type { CompanionBrowserHandlers } from "./browser.js";
import type { CompanionPushHandlers } from "./push.js";
import type { CompanionUpdateHandlers } from "./update.js";
import {
  buildPairingPrologue,
  buildSessionPrologue,
  deriveConfirmationCode,
  deriveDevicePsk,
  MAX_SESSION_AGE_MS,
  MAX_SESSION_MESSAGES,
  NoiseIKpsk2Responder,
  NoiseTransportSession,
  randomPsk32,
} from "./noise.js";
import {
  CompanionStreamGuard,
  decodeCreditPayload,
  decodeFrame,
  encodeErrorPayload,
  encodeFrame,
  FRAME_HEADER_BYTES,
  FrameType,
  GlobalBufferBudget,
  LiveWatchBuffer,
  MAX_FRAME_PAYLOAD_BYTES,
  PACING_PER_CONNECTION,
  TokenBucket,
  WATCH_IDLE_DEADLINE_MS,
  UnaryResponsePacer,
  type CompanionFrame,
} from "./framing.js";
import { decodeRelayEnvelope, encodeRelayEnvelope, RelayOp, signRelayToken } from "./relay-auth.js";
import type { CompanionActionHandlers } from "./actions.js";
import { cancelPhoneWork, PHONE_ORIGIN_GONE } from "./chat-origin.js";
import type { CompanionChatHandlers } from "./chat.js";
import type { CompanionRoadmapHandlers } from "./roadmap.js";
import { DIRECT_ROUTES, MAC_MOVE_ROUTES, QUEUE_FEATURE, SECRET_ENTRY_FEATURE, SECRET_FEATURE, SECRET_ONEPASSWORD_FEATURE, type CompanionDirectChat } from "./direct-chat.js";
import type { CompanionWorkHandlers } from "./work.js";
import {
  activatePendingDevice,
  deletePendingDevice,
  deviceAccountStands,
  getPairedDevice,
  livePairedDevices,
  loadOrCreateCompanionHostKeys,
  MAX_PHONES_PER_MAC,
  PENDING_ACTIVATION_MS,
  phoneCount,
  revokePairedDeviceRecord,
  sanitizeDeviceName,
  savePendingDevice,
  sweepCompanionRecords,
  touchPairedDeviceLastSeen,
  type CompanionHostKeys,
  type PairedDeviceRow,
  type RetiredReason,
} from "./store.js";

export const PAIRING_TTL_MS = 5 * 60 * 1000;
/** From a phone socket opening to its message 1. */
const DAEMON_HANDSHAKE_DEADLINE_MS = 5_000;
/** From message 2 to the pairing phone's `pair.ready`. */
const PAIR_READY_DEADLINE_MS = 10_000;
/** From message 2 to the session phone's first transport message (device.hello). A refused phone waits the same. */
const HELLO_DEADLINE_MS = 10_000;
/** Every message 2 payload (pair and session, every status) is padded to exactly this many plaintext bytes. */
export const MSG2_PLAINTEXT_BYTES = 160;
/** How long a finished pairing is kept for Settings to read its outcome. */
export const PAIRING_TERMINAL_KEEP_MS = 60_000;
/** Phone connections one relay link may carry at once (the relays allow 4; a link past this is misbehaving). */
export const MAX_PEERS_PER_RELAY_LINK = 8;
/** Message 1 replay cache: how long an ephemeral key is remembered, and how many (per pairing or device id, total). */
const MSG1_REPLAY_WINDOW_MS = 15 * 60 * 1000;
const MSG1_REPLAY_PER_ID = 64;
const MSG1_REPLAY_TOTAL = 4096;

/** The relay's id grammar for pairing and device ids (protocol §3.3). */
const PEER_ID = /^[A-Za-z0-9_-]{1,128}$/;
const PAIR_READY_STREAM = 1;
const PAIR_DONE_STREAM = 3;
/** A session is ended for a fresh handshake this long before its 24 h limit, and this many messages before 2^20, so
 * the stream-0 `rekey` ERROR itself can still be encrypted. */
const REKEY_MARGIN_MS = 60_000;
const REKEY_MARGIN_MESSAGES = 16n;
/** Live standing is re-read at most this often per phone on its frames (the 1 s sweep always reads it fresh). */
const STANDING_CACHE_MS = 250;

const CLOSE_NORMAL = 1000;
const CLOSE_REVOKED = 4403;
const CLOSE_TIMEOUT = 4408;

/**
 * Dedicated principal bound directly at the decrypted Noise session layer.
 * `requestFromThisComputer` is unconditionally `false` — paired devices are NEVER
 * forwarded over loopback HTTP (`127.0.0.1`) or treated as local-owner.
 */
export interface PairedDevicePrincipal {
  readonly kind: "paired-device";
  readonly deviceId: string;
  readonly accountName: string;
  readonly workspaceId: string;
  readonly recoveryGeneration: string;
  readonly requestFromThisComputer: false;
}

/** Explicit static Gate 1 Read-Only RPC allowlist (modeled on REMOTE_TUI_READ_ROUTES). */
const PAIRED_DEVICE_GATE1_ROUTES = new Set<string>([
  "device.hello",
  "whats-new",
  "work.rows",
  "decide.deck",
  "task.steps",
  "task.conversation.read",
  "task.diff",
  "task.result",
  "task.result.image",
  "task.approval.read",
  "release.card",
  "agents.live",
  "run.diff",
  "run.window.read",
  "run.watch.subscribe",
  "workspace.events",
  "device.self.revoke",
]);

/** Explicit static Gate 2 Passkey Approval RPC allowlist (ADR 0005). */
const PAIRED_DEVICE_GATE2_ROUTES = new Set<string>([
  "passkey.status",
  "passkey.lock", "passkey.activity",
  "passkey.unlock",
  "passkey.register.begin",
  "passkey.register.finish",
  "approval.challenge",
  "task.approve",
  "task.respond",
  "release.approve",
  "workflow.list", "workflow.open", "workflow.preview", "workflow.confirm", "workflow.change", "workflow.say", "workflow.adjust", "workflow.presets", "workflow.skill.read", "workflow.skill.act",
  "flow.card.read",
  "flow.card.decide",
  "flow.card.choose",
  "task.accept",
  "task.land",
  "task.ship",
  "task.resume",
  "passkey.policy",
  "models.read.v1",
  "models.set.v1",
  "agents.check.v1",
  "agents.signin.read.v1",
  "agents.signin.start.v1",
  "agents.signin.cancel.v1",
  "agents.signin.code.v1",
]);

/** Lead chat from a paired iPhone (ADR 0006): approvers only (the handlers refuse anyone else), on only when the console
 * wires chat handlers. Read, send (always queued, as the lead's own work) and watch; no card is confirmed here. */
const PAIRED_DEVICE_CHAT_ROUTES = new Set<string>([
  "chat.read",
  "chat.send",
  "chat.stop", "chat.reorder", "chat.queued.remove", "chat.new",
  "chat.card.confirm",
  "chat.card.dismiss",
  "chat.watch.subscribe",
]);

/** Lead chat attachments (ADR 0006, Slice 2): answered only while the chat handlers carry `attachments` (this Mac keeps
 * them), and device.hello then lists CHAT_ATTACH_FEATURE. Uploads are resumable and checked on the Mac before they can
 * be sent; a read goes through a row the account may see now. */
const PAIRED_DEVICE_CHAT_ATTACHMENT_ROUTES = new Set<string>([
  "chat.upload.begin",
  "chat.upload.part",
  "chat.upload.finish",
  "chat.upload.cancel",
  "chat.attachment.read",
]);

/** What device.hello says this Mac serves beyond protocol 1 (the phone hides what isn't listed). */
const TASK_RECOVERY_FEATURE = "task.recovery.v1";
/** A phone that reads a filed task's "sent to the Lead" answer. An older one takes it for a failure, so it never gets one. */
const QUEUED_TASK_FEATURE = "task.queued.v1";
const CHAT_FEATURE = "chat.v1";
/** Leads on this server, listed and added from the phone (team.leads.v1, team.lead.create.v1). */
const TEAM_LEADS_FEATURE = "team.leads.v1";
/** New conversation from the phone (chat.new) and earlier conversations in chat.read. */
const CHAT_NEW_FEATURE = "chat.new.v1";
const CHAT_ATTACH_FEATURE = "chat.attach.v1";
const CHAT_CARDS_FEATURE = "chat.cards.v1";
/** A release card read (`release.card`) and its approval (`release.approve`, a live passkey bound to the release). */
const RELEASE_FEATURE = "release.v1";
/** `workspace.events`: the console's room stream (server/live.ts deviceStream) as a watch; the phone re-reads only what
 * an event names, and polls slowly only while it is down. Listed only while the read handlers carry it. */
const WORKSPACE_EVENTS_FEATURE = "workspace.events.v1";
/** Four watches at once (framing.ts), and `run.watch.subscribe` with `file: "all"` (the main log and the helpers' on
 * one watch): a build, the lead conversation and the room stream fit together. An older Mac allows two. */
const WATCHES_FEATURE = "watches.v2";

/** Explicit static Canvas allowlist (companion/canvas.ts): reads (`canvas.v1`) and interactive pin/task writes
 * (`canvas.v2`, approvers only). Answered only while the read handlers carry `canvas`. */
export const CANVAS_FEATURE = "canvas.v1";
export const CANVAS_WRITE_FEATURE = "canvas.v2";
/** Capture-bound pin creation with a per-draft retry key. Older phones still use v2. */
const CANVAS_CAPTURE_FEATURE = "canvas.v3";
const CANVAS_PAGE_FEATURE = "canvas.v4";
const CANVAS_HISTORY_FEATURE = "canvas.v5";
export const PAIRED_DEVICE_CANVAS_ROUTES = new Set<string>([
  "canvas.projects",
  "canvas.list",
  "canvas.screen.thumb",
  "canvas.screen.image",
  "canvas.pins",
  "canvas.pin.create",
  "canvas.pin.task",
  "canvas.pin.status",
  "canvas.capture.start",
  "canvas.capture.status",
  "canvas.pages.list",
  "canvas.page.read",
  "canvas.page.choose",
]);

/** Starting work and sending a result back from the iPhone (companion/work.ts): approvers' Gate 1 acts that end at a
 * person's approval (a filing or a revision waits for its plan's yes on the passkey verbs). Answered only while the
 * console wires work handlers; device.hello then lists WORK_FEATURE. Nothing here approves, accepts, lands or ships. */
export const WORK_FEATURE = "work.v1";
const WORK_V2_FEATURE = "work.v2";
const DECIDE_FEATURE = "decide.v1";
/** `decide.deck` takes a project's id, an order and a cursor, and carries chat steps and ready merges. */
const DECIDE_LIST_FEATURE = "decide.v2";
export const ROADMAP_FEATURE = "roadmap.v1";
const PAIRED_DEVICE_ROADMAP_READ_ROUTES = new Set<string>([
  "roadmap.board",
  "roadmap.column",
  "roadmap.item",
  "roadmap.events",
  "roadmap.schema",
  "roadmap.views",
]);
const PAIRED_DEVICE_ROADMAP_WRITE_ROUTES = new Set<string>([
  "roadmap.item.create",
  "roadmap.item.update",
  "roadmap.move",
  "roadmap.archive",
  "roadmap.label",
  "roadmap.dep",
  "roadmap.comment",
  "roadmap.promote.preview",
  "roadmap.promote",
]);
export const BROWSER_FEATURE = "browser.v1";
export const PUSH_REGISTER_FEATURE = "push.register.v1";
const UPDATE_FEATURE = "update.v1";
/** The phone shows a result's screenshots and check output (task.result, task.result.image). */
const RESULT_FEATURE = "work.result.v1";
/** `task.conversation.read`: a task and its revisions as one paged conversation. */
const CONVERSATION_FEATURE = "task.conversation.v1";
const PAIRED_DEVICE_PUSH_ROUTES = new Set<string>([
  "push.register.v1",
]);
const PAIRED_DEVICE_UPDATE_ROUTES = new Set<string>([
  "update.status.v1",
  "update.start.v1",
  "update.cancel.v1",
  "update.rollback.v1",
]);
const PAIRED_DEVICE_BROWSER_ROUTES = new Set<string>([
  "browser.profiles",
  "browser.open",
  "browser.frame",
  "browser.input",
  "browser.takeover",
  "browser.credentials",
  "browser.credential.fill",
]);
export const PAIRED_DEVICE_WORK_ROUTES = new Set<string>([
  "task.projects", "task.workflows", "task.workflows.save",
  "task.link.read",
  "task.create",
  "task.revise",
  "decision.answer",
  "list.preferences", "list.set", "task.archive", "task.delete", "task.restore",
  "task.unhold",
  "task.requeue", "task.recover",
  "task.result.retry",
  "task.scope",
  "finding.close",
  "task.plan",
  "task.replan",
  "task.decline",
  "lead.pins.read", "lead.pins.set", "lead.pins.reorder", "lead.crew.read",
  "crew.board.list", "crew.board.read", "crew.board.thread", "crew.board.spend",
  "crew.board.configure", "crew.board.post", "crew.board.reply", "crew.board.resolve",
  "crew.board.redirect", "crew.board.stop", "crew.note.again", "crew.answer.change",
  "task.steer",
  "task.stop",
  "task.pause",
  "task.resume",
  "roadmap.move",
  "roadmap.archive",
  "roadmap.promote.preview",
  "roadmap.promote",
  "harness_problem.dismiss",
]);

export const PHONE_METHODS = new Set([PAIRED_DEVICE_GATE1_ROUTES, PAIRED_DEVICE_GATE2_ROUTES, PAIRED_DEVICE_CHAT_ROUTES,
  PAIRED_DEVICE_CHAT_ATTACHMENT_ROUTES, PAIRED_DEVICE_CANVAS_ROUTES, PAIRED_DEVICE_ROADMAP_READ_ROUTES, PAIRED_DEVICE_ROADMAP_WRITE_ROUTES,
  PAIRED_DEVICE_PUSH_ROUTES, PAIRED_DEVICE_UPDATE_ROUTES, PAIRED_DEVICE_BROWSER_ROUTES, PAIRED_DEVICE_WORK_ROUTES, DIRECT_ROUTES,
  TERMINAL_METHODS, ["thread.opened", "appearance.read", "appearance.save", "team.leads.v1", "team.lead.create.v1"]].flatMap(group => [...group]));

export interface CompanionReadHandlers {
  /** The Canvas reads (companion/canvas.ts); absent: PAIRED_DEVICE_CANVAS_ROUTES are refused. */
  canvas?: CompanionCanvasHandlers;
  threadOpened?: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown;
  appearance?: (principal: PairedDevicePrincipal, params: Record<string, unknown>, save: boolean) => unknown;
  deviceHello: (principal: PairedDevicePrincipal) => Promise<unknown> | unknown;
  whatsNew?: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown;
  workRows: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => Promise<unknown> | unknown;
  /** "Swipe to decide" deck (`decide.deck`): read-only projection of Needs-you + Roadmap Inbox with fail-closed swipe rules. */
  decideDeck?: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown;
  taskSteps: (principal: PairedDevicePrincipal, params: Record<string, unknown>, taskRecovery?: boolean) => Promise<unknown> | unknown;
  /** One page of a task's conversation (`task.conversation.read`). `valid`: its reader may still see every run in it and
   * what those runs' commands showed; asked before each piece leaves. Absent: refused, and left out of device.hello. */
  taskConversation?: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => Promise<{ page: unknown; valid: () => boolean }>;
  taskDiff: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => Promise<unknown> | unknown;
  /** Pure read helper (`mintNonce: false`) — NEVER calls GET /t/<task>/approval. */
  taskApprovalRead: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => Promise<unknown> | unknown;
  /** A release waiting for its person, as the web sheet shows it (`release.card`); absent: the phone approves releases on the Mac. */
  releaseCard?: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown;
  /** Running/recent fleet tiles (`agents.live`), with PeekSummary metadata. */
  agentsLive?: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown;
  /** Live worktree diff while running, or sealed post-run diff once finished (`run.diff`). */
  runDiff?: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown;
  /** The evidence the web result shows (`task.result`: proof screenshots and check output) and one screenshot in pieces
   * (`task.result.image`); absent: both are refused as unsupported and device.hello leaves out RESULT_FEATURE. */
  taskResult?: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown;
  taskResultImage?: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown;
  runWindowRead: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => Promise<unknown> | unknown;
  /** What the account may see right now, as an opaque fingerprint (its standing, credential generation, projects and
   * the console's ceiling). Taken before a read; anything queued for the phone is sent only while it still matches. */
  accessSignature?: (principal: PairedDevicePrincipal) => string;
  runCommands?: (run: number) => boolean;
  /** Subscribe to live run deltas; returned `unsubscribe` stops watching ONLY (never stops the run). `emit` and `end`
   * may be called synchronously inside this call (a backlog, an already-finished run): they are delivered. */
  runWatchSubscribe?: (
    principal: PairedDevicePrincipal,
    params: Record<string, unknown>,
    emit: (record: Buffer) => void,
    /** The run finished: the phone gets END after everything emitted is delivered. `denied`: the account can no longer
     * see it — whatever is queued is discarded and the phone gets an error instead. */
    end?: (reason?: "denied") => void,
  ) => { ok: true; unsubscribe: () => void } | { ok: false; code: string; message: string };
  /** `workspace.events` (companion/reads.ts): the console's room stream for this account, as a watch. `end` comes once
   * every room has gone (after their `gone` records). */
  workspaceEvents?: (
    principal: PairedDevicePrincipal,
    params: Record<string, unknown>,
    emit: (record: Buffer) => void,
    end?: (reason?: "denied") => void,
  ) => { ok: true; unsubscribe: () => void } | { ok: false; code: string; message: string };
}

export interface PairingQrPayload {
  v: 2;
  /** How the phone can reach this Mac, direct first (paths.ts). */
  paths: CompanionPath[];
  machineId: string;
  workspaceId: string;
  macStaticPub: string; // base64url(32B X25519)
  pairSessionId: string;
  pairPsk: string; // base64url(32B)
  /** When the code stops working (the phone shows "The code expired" after it). */
  expiresAtMs: number;
  /** 5-min Ed25519 role=pair token for the hosted relay — present only when there is a hosted path. */
  pairConnToken?: string;
}

type PairingStatus = "awaiting_scan" | "awaiting_ready" | "awaiting_confirm" | "confirming" | "finishing" | "paired" | "cancelled" | "expired" | "contested" | "failed";

/** What Settings shows of one pairing (polled every second while it's open). */
export interface PairingView {
  pairSessionId: string;
  macMove?: boolean;
  status: PairingStatus;
  expiresAtMs: number;
  confirmCode: string | null;
  deviceName: string | null;
  deviceId: string | null;
  error: string | null;
}

const TERMINAL = new Set<PairingStatus>(["paired", "cancelled", "expired", "contested", "failed"]);

/** The ERROR code a pairing phone gets for a pairing that ended (or for a late socket on one that did). */
type PairingErrorCode = "pairing_cancelled" | "pairing_expired" | "pairing_contested" | "pairing_failed";
const PAIRING_ERROR_MESSAGE: Record<PairingErrorCode, string> = {
  pairing_cancelled: "Pairing was cancelled on your Mac.",
  pairing_expired: "The code expired. Start again on your Mac.",
  pairing_contested: "Another device used this code. Pair again.",
  pairing_failed: "Pairing didn't finish. Start again on your Mac.",
};
const errorCodeOf = (status: PairingStatus): PairingErrorCode =>
  status === "cancelled" ? "pairing_cancelled" : status === "expired" ? "pairing_expired" : status === "failed" ? "pairing_failed" : "pairing_contested";

interface Pairing {
  pairSessionId: string;
  accountName: string;
  /** Who may see, confirm and cancel this pairing: the console's binding of the person and the very session that
   * started it (opaque to the engine). A different session — even the same account's — gets "unknown pairing". */
  binding: string;
  /** The account's credential generation that authorized the pairing: it must still hold when the phone is saved. */
  accountGeneration: number;
  macMove?: boolean;
  pairPsk: Buffer;
  expiresAtMs: number;
  status: PairingStatus;
  terminalAtMs: number | null;
  /** The socket that proved the PSK first (link + connId); its handshake is the one the code was derived from. */
  attachedKey: string | null;
  confirmCode: string | null;
  deviceName: string | null;
  phoneStaticPub: Buffer | null;
  deviceRelayPub: Buffer | null;
  handshakeHash: Buffer | null;
  /** Set at confirm: the pending row this pairing saved. */
  deviceId: string | null;
  pendingCreatedAtMs: number | null;
  error: string | null;
}

/** A way phones reach the engine: the hosted relay's socket (many phones, one connId each) or one direct socket
 * (connId 1). A peer is identified by its link AND its connId — two links can both carry a connId 1. */
export interface PeerLink {
  readonly localNetwork?: boolean;
  readonly id: string;
  send(connId: number, payload: Buffer): void;
  /** Ends one phone connection: `code` is its WebSocket close code where the link controls one (direct), and travels
   * in the relay's PEER_CLOSE otherwise. */
  close(connId: number, reason: string, code?: number): void;
  /** Bytes queued on this link and not yet written to the network (a phone that stops reading grows it). */
  backlog?(): number;
  /** The backlog past which a peer sending on this link is dropped rather than queued for. */
  readonly backlogLimit?: number;
  /** Downstream pacing for the whole link (the hosted relay's aggregate budget). Present only on hosted links: each
   * phone connection on such a link also gets its own bucket. */
  readonly pacing?: TokenBucket;
  readonly relay?: string;
  /** Phone connections this link may carry at once (relay links: MAX_PEERS_PER_RELAY_LINK). */
  readonly maxPeers?: number;
}

/** A relay socket as a link: frames ride PEER_DATA envelopes, a drop is a PEER_CLOSE. */
export function relayEnvelopeLink(id: string, sendEnvelope: (envelope: Buffer) => void, opts: { relay?: string; backlog?: { bytes: () => number; limit: number }; pacing?: TokenBucket } = {}): PeerLink {
  return {
    id,
    maxPeers: MAX_PEERS_PER_RELAY_LINK,
    ...(opts.relay ? { relay: opts.relay } : {}),
    ...(opts.backlog === undefined ? {} : { backlog: opts.backlog.bytes, backlogLimit: opts.backlog.limit }),
    ...(opts.pacing === undefined ? {} : { pacing: opts.pacing }),
    send: (connId, payload) => sendEnvelope(encodeRelayEnvelope({ op: RelayOp.PEER_DATA, connId, payload })),
    close: (connId, reason, code) => sendEnvelope(encodeRelayEnvelope({
      op: RelayOp.PEER_CLOSE, connId, payload: Buffer.from(JSON.stringify(code === undefined ? { reason } : { reason, code }), "utf8"),
    })),
  };
}

const peerKeyOf = (link: PeerLink, connId: number): string => `${link.id}:${connId}`;

/** Sockets one pairing or device id may hold that haven't sent message 1 yet; a newer one evicts the oldest. Sockets
 * past message 1 are never evicted by a newcomer (§2.4): with the replay cache only the key holder makes those. */
const MAX_UNPROVEN_PER_PEER_ID = 2;

type PeerState = "awaiting_msg1" | "pair_awaiting_ready" | "pair_attached" | "pair_finishing" | "awaiting_hello" | "refusing" | "authenticated";

interface ActivePeerConn {
  key: string;
  link: PeerLink;
  connId: number;
  role: "pair" | "device";
  peerId: string;
  state: PeerState;
  openedAtMs: number;
  /** The deadline of the current state (message 1, pair.ready, hello), or null. */
  timer: ReturnType<typeof setTimeout> | null;
  session: NoiseTransportSession | null;
  principal: PairedDevicePrincipal | null;
  /** A pairing socket past message 1: what its handshake proved (used if it becomes the attached one). */
  pairProof: { phoneStaticPub: Buffer; deviceRelayPub: Buffer; handshakeHash: Buffer } | null;
  streamGuard: CompanionStreamGuard;
  unaryPacers: Map<number, UnaryResponsePacer>;
  watchStreams: Map<number, WatchEntry>;
  terminals?: TerminalConnection;
  taskRecovery?: boolean;
  queuedTasks?: boolean;
  secretCards?: boolean;
  chatMove?: boolean;
  phoneActs?: boolean;
  terminalId?: number;
  terminalValid: Map<number, () => boolean>;
  /** Each open stream's access fingerprint when its read began (accessSignature). */
  streamAccess: Map<number, { signature: string; run: number | undefined; commands: boolean }>;
  /** Downstream pacing for this connection (hosted links only). */
  bucket: TokenBucket | null;
  /** Streams with frames ready but held by pacing, in the order they will be served (one ordered queue). */
  waiting: number[];
  draining: boolean;
  pacingTimer: ReturnType<typeof setTimeout> | null;
  /** The live standing as last read (re-read at most every 250 ms on frames; the sweep reads it fresh). */
  cache: { standingAt: number; standing: StandingCode | null };
}

type StandingCode = "device_revoked" | "account_revoked";

interface WatchEntry { workspace?: boolean; buffer: LiveWatchBuffer; unsubscribe: () => void; seq: number; ending: boolean; lastCreditAtMs: number }

/** A PING's payload is echoed back: anything bigger than a keepalive's token is refused. */
const MAX_PING_PAYLOAD_BYTES = 64;
/** How often deadlines that no inbound frame would trigger are checked (stuck requests, stalled responses, idle watches,
 * pairing expiry, standing of live sessions). Runs only while a phone is connected or a pairing is open. */
const DEADLINE_SWEEP_MS = 1_000;

/** A message 2 payload padded with `pad` to exactly MSG2_PLAINTEXT_BYTES, so every outcome is the same size. */
function paddedMsg2(fields: Record<string, unknown>): Buffer {
  const unpadded = Buffer.byteLength(JSON.stringify({ ...fields, pad: "" }), "utf8");
  if (unpadded > MSG2_PLAINTEXT_BYTES) throw new Error("message 2 payload exceeds its padded size");
  return Buffer.from(JSON.stringify({ ...fields, pad: "0".repeat(MSG2_PLAINTEXT_BYTES - unpadded) }), "utf8");
}

/**
 * Message 1 ephemerals seen in the last 15 minutes (§2.4): a repeated one is a replay and is dropped before any Noise
 * work. Bounded per id and in total; the oldest entries go first.
 */
class Msg1ReplayCache {
  private readonly entries = new Map<string, number>(); // `${id}\0${ephemeral hex}` → expiry, in insertion order
  private readonly perId = new Map<string, string[]>();

  private forget(key: string): void {
    this.entries.delete(key);
    const id = key.slice(0, key.indexOf("\0"));
    const list = this.perId.get(id);
    if (list === undefined) return;
    const at = list.indexOf(key);
    if (at >= 0) list.splice(at, 1);
    if (list.length === 0) this.perId.delete(id);
  }

  private prune(nowMs: number): void {
    for (const [key, expiry] of this.entries) {
      if (expiry > nowMs) break;
      this.forget(key);
    }
  }

  seen(id: string, ephemeral: Buffer, nowMs: number): boolean {
    this.prune(nowMs);
    return this.entries.has(`${id}\0${ephemeral.toString("hex")}`);
  }

  remember(id: string, ephemeral: Buffer, nowMs: number): void {
    this.prune(nowMs);
    const key = `${id}\0${ephemeral.toString("hex")}`;
    if (this.entries.has(key)) return;
    this.entries.set(key, nowMs + MSG1_REPLAY_WINDOW_MS);
    const list = this.perId.get(id) ?? [];
    list.push(key);
    this.perId.set(id, list);
    while (list.length > MSG1_REPLAY_PER_ID) this.forget(list[0]!);
    while (this.entries.size > MSG1_REPLAY_TOTAL) this.forget(this.entries.keys().next().value!);
  }
}

export interface CompanionDaemonOptions {
  store: Store;
  handlers: CompanionReadHandlers;
  /** Gate 2 passkey registration & high-trust approval handlers (ADR 0005). */
  actions?: CompanionActionHandlers;
  /** Lead chat (ADR 0006): PAIRED_DEVICE_CHAT_ROUTES answer only when these are given. */
  chat?: CompanionChatHandlers;
  /** New task and send-back from the phone (companion/work.ts): PAIRED_DEVICE_WORK_ROUTES answer only when given. */
  work?: CompanionWorkHandlers;
  directChat?: import("./direct-chat.js").CompanionDirectChat;
  /** Roadmap Slice 3 reads & writes (companion/roadmap.ts): PAIRED_DEVICE_ROADMAP_*_ROUTES answer when given. */
  roadmap?: CompanionRoadmapHandlers;
  /** Shared browser control & remote takeover (ADR 0007): PAIRED_DEVICE_BROWSER_ROUTES answer only when given. */
  browser?: CompanionBrowserHandlers;
  /** APNs alert & Live Activity push token registration (`push.register.v1`). */
  push?: CompanionPushHandlers;
  /** Toolroll's own update RPCs (`update.*.v1`, standing instance operators only, passkey-gated). */
  update?: CompanionUpdateHandlers;
  terminals?: TerminalHandlers;
  /** The single relay link of a one-relay setup (tests, the reference relay). Links are otherwise passed per call. */
  sendToRelay?: (envelope: Buffer) => void;
  /** A pairing was confirmed and its PENDING row saved: every connected hosted relay must admit the phone before it is
   * told (resolve) — a refusal (reject) fails the pairing. The callee compensates relays that admitted when another
   * refused; the engine compensates (onDeviceRevoked) when it fails the pairing after this resolved. */
  onDeviceRegistered?: (deviceId: string, deviceRelayPubB64: string) => Promise<void> | void;
  /** A phone's row was retired or deleted: relays should forget it. Called in the background, never awaited. */
  onDeviceRevoked?: (deviceId: string) => Promise<void> | void;
  handshakeDeadlineMs?: number;
  helloDeadlineMs?: number;
  readyDeadlineMs?: number;
  nowMs?: () => number;
  monotonicMs?: () => number;
  /** The ways a phone can reach this Mac (setPathsProvider replaces it). */
  paths?: () => CompanionPath[];
  /** This console's address for the phone's Handoff links (device.hello's `consoleUrl`), or null when unknown. */
  consoleUrl?: () => string | null;
  /** Test seam: the per-connection pacing budget on hosted links. */
  pacingPerConnection?: { ratePerMin: number; burst: number };
  /** How long a phone may be gone (no authenticated session) before its approvals window is ended (default 2 minutes). */
  leaveLockGraceMs?: number;
  /** Test seam: schedules `fn` after `ms`; returns a cancel. Default: an unref'd setTimeout. */
  schedule?: (fn: () => void, ms: number) => () => void;
}

/** A phone gone this long (killed, crashed, out of reach) has its approvals window ended on this Mac (ADR 0005). */
export const LEAVE_LOCK_GRACE_MS = 2 * 60_000;

export class CompanionDaemonEngine {
  readonly hostKeys: CompanionHostKeys;
  private readonly store: Store;
  private readonly handlers: CompanionReadHandlers;
  readonly actions: CompanionActionHandlers | null;
  private readonly chat: CompanionChatHandlers | null;
  private readonly directChat: CompanionDirectChat | null;
  private readonly work: CompanionWorkHandlers | null;
  private readonly roadmap: CompanionRoadmapHandlers | null;
  private readonly browser: CompanionBrowserHandlers | null;
  private readonly push: CompanionPushHandlers | null;
  private readonly update: CompanionUpdateHandlers | null;
  private readonly terminals: TerminalHandlers | undefined;
  private readonly upstream = new Map<string, TerminalRelayBudget>();
  private readonly defaultLink: PeerLink | null;
  private readonly onDeviceRegistered: ((deviceId: string, deviceRelayPubB64: string) => Promise<void> | void) | undefined;
  private readonly onDeviceRevoked: ((deviceId: string) => Promise<void> | void) | undefined;
  private readonly handshakeDeadlineMs: number;
  private readonly helloDeadlineMs: number;
  private readonly readyDeadlineMs: number;
  private readonly nowMs: () => number;
  private readonly consoleUrl: () => string | null;
  private readonly pacingPerConnection: { ratePerMin: number; burst: number };
  private readonly globalBudget = new GlobalBufferBudget();
  private readonly replay = new Msg1ReplayCache();
  private readonly pairings = new Map<string, Pairing>();
  private readonly peers = new Map<string, ActivePeerConn>();
  /** The ways a phone can reach this Mac right now (the QR's and every hello's `paths`), set by the service. */
  private pathsOf: () => CompanionPath[] = () => [];
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private readonly leaveLockGraceMs: number;
  private readonly schedule: (fn: () => void, ms: number) => () => void;
  /** Phones whose last session closed, by device: the cancel of the timer that ends their approvals window. */
  private readonly leaveLocks = new Map<string, () => void>();

  constructor(opts: CompanionDaemonOptions) {
    this.store = opts.store;
    observePhoneSessions(this.store, {
      tick: opts.monotonicMs ?? (() => performance.now()),
      locked: (account, device) => {
        if (device) return this.phoneLocked(device);
        const devices = new Set<string>();
        for (const { principal } of this.peers.values()) {
          if (principal && (!account || principal.accountName === account)) devices.add(principal.deviceId);
        }
        for (const id of devices) this.phoneLocked(id);
      },
    });
    this.handlers = opts.handlers;
    this.actions = opts.actions ?? null;
    this.chat = opts.chat ?? null;
    this.directChat = opts.directChat ?? null;
    this.work = opts.work ?? null;
    this.roadmap = opts.roadmap ?? null;
    this.browser = opts.browser ?? null;
    this.push = opts.push ?? null;
    this.update = opts.update ?? null;
    this.terminals = opts.terminals;
    this.defaultLink = opts.sendToRelay === undefined ? null : relayEnvelopeLink("relay", opts.sendToRelay);
    this.onDeviceRegistered = opts.onDeviceRegistered;
    this.onDeviceRevoked = opts.onDeviceRevoked;
    this.handshakeDeadlineMs = opts.handshakeDeadlineMs ?? DAEMON_HANDSHAKE_DEADLINE_MS;
    this.helloDeadlineMs = opts.helloDeadlineMs ?? HELLO_DEADLINE_MS;
    this.readyDeadlineMs = opts.readyDeadlineMs ?? PAIR_READY_DEADLINE_MS;
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.consoleUrl = opts.consoleUrl ?? (() => null);
    this.pacingPerConnection = opts.pacingPerConnection ?? PACING_PER_CONNECTION;
    this.leaveLockGraceMs = opts.leaveLockGraceMs ?? LEAVE_LOCK_GRACE_MS;
    this.schedule = opts.schedule ?? ((fn, ms) => { const timer = setTimeout(fn, ms); timer.unref?.(); return () => clearTimeout(timer); });
    if (opts.paths !== undefined) this.pathsOf = opts.paths;
    this.hostKeys = loadOrCreateCompanionHostKeys(this.store.handle, new Date(this.nowMs()));
  }

  setPathsProvider(provider: () => CompanionPath[]): void {
    this.pathsOf = provider;
  }

  // ---- Pairing: the Mac's side (Settings) --------------------------------------------------------------------------

  /** Step 1 of pairing: initiated ONLY by a signed-in approver account on the Mac, at its current credential generation.
   * `binding` names the person and the session that started it; the view, confirmation and cancellation answer only to
   * the same binding. */
  startPairing(accountName: string, binding: string, accountGeneration: number): { ok: true; qr: PairingQrPayload; expiresAtMs: number } | { ok: false; error: string } {
    const account = this.store.accountOf(accountName);
    if (account === null || account.revokedAt !== null || account.role !== "approver" || account.generation !== accountGeneration) {
      return { ok: false, error: "Only an active approver account can start pairing." };
    }
    const now = this.nowMs();
    if (phoneCount(this.store.handle, new Date(now)) >= MAX_PHONES_PER_MAC) {
      return { ok: false, error: `This Mac already has ${MAX_PHONES_PER_MAC} phones. Remove one first.` };
    }
    // One pairing at a time per binding: a new QR retires the previous one (unless it is already finishing on its
    // phone, which must be left to complete).
    for (const p of [...this.pairings.values()]) {
      if (p.binding !== binding) continue;
      if (TERMINAL.has(p.status)) this.pairings.delete(p.pairSessionId);
      else if (p.status !== "finishing") { this.endPairing(p, "cancelled"); this.pairings.delete(p.pairSessionId); }
    }
    const paths = this.pathsOf();
    if (!pathsAllowed(paths)) return { ok: false, error: "A phone has no way to reach this Mac yet: join a Wi-Fi network or turn on Connect from anywhere." };
    const hosted = paths.find(path => path.kind === "hosted");
    const identity = this.store.workspaceIdentity();
    const pairSessionId = `pair_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const pairPsk = randomPsk32();
    const expiresAtMs = now + PAIRING_TTL_MS;
    const pairConnToken = hosted === undefined ? undefined : signRelayToken(this.hostKeys.relayPriv, {
      role: "pair",
      machineId: this.hostKeys.machineId,
      aud: new URL(hosted.url).host.toLowerCase(),
      pairSessionId,
      nowSec: Math.floor(now / 1000),
      ttlSec: Math.floor(PAIRING_TTL_MS / 1000),
    });

    this.pairings.set(pairSessionId, {
      pairSessionId, accountName, binding, accountGeneration, pairPsk, expiresAtMs,
      status: "awaiting_scan", terminalAtMs: null, attachedKey: null, confirmCode: null, deviceName: null,
      phoneStaticPub: null, deviceRelayPub: null, handshakeHash: null, deviceId: null, pendingCreatedAtMs: null, error: null,
    });
    this.ensureSweep();

    return {
      ok: true,
      expiresAtMs,
      qr: {
        v: 2,
        paths,
        machineId: this.hostKeys.machineId,
        workspaceId: identity.id,
        macStaticPub: this.hostKeys.noiseStaticPub.toString("base64url"),
        pairSessionId,
        pairPsk: pairPsk.toString("base64url"),
        expiresAtMs,
        ...(pairConnToken === undefined ? {} : { pairConnToken }),
      },
    };
  }

  /** A pairing's state for the binding that started it (anyone else: null, as if it didn't exist). */
  pairingView(pairSessionId: string, binding: string): PairingView | null {
    const p = this.pairings.get(pairSessionId);
    if (p === undefined || p.binding !== binding) return null;
    this.expireIfDue(p);
    return {
      pairSessionId: p.pairSessionId,
      ...(p.macMove ? { macMove: true } : {}),
      status: p.status,
      expiresAtMs: p.expiresAtMs,
      confirmCode: p.status === "awaiting_confirm" || p.status === "confirming" ? p.confirmCode : null,
      deviceName: p.deviceName,
      deviceId: p.deviceId,
      error: p.error,
    };
  }

  /** Step 5 of pairing: the owner confirms the code. Claimed synchronously before any await: a second confirm (a double
   * click, another tab) finds "confirming" and is refused. */
  async confirmPairing(pairSessionId: string, binding: string, macProject?: string): Promise<{ ok: true; deviceId: string } | { ok: false; error: string }> {
    const p = this.pairings.get(pairSessionId);
    if (p === undefined || p.binding !== binding) return { ok: false, error: "Unknown pairing session." };
    this.expireIfDue(p);
    if (p.status !== "awaiting_confirm" || p.attachedKey === null || p.phoneStaticPub === null || p.deviceRelayPub === null || p.handshakeHash === null) {
      return { ok: false, error: p.status === "expired" ? "That pairing code expired. Pair again." : "That pairing can't be confirmed now. Pair again." };
    }
    if (!!p.macMove !== (macProject !== undefined) || (macProject !== undefined && !/^p[0-9a-f]{16}$/.test(macProject)))
      return { ok: false, error: "Pair again and choose the project for this Mac." };
    // The phone that showed the code must still be the one attached.
    const attached = this.peers.get(p.attachedKey);
    if (attached === undefined || attached.state !== "pair_attached") {
      this.endPairing(p, "failed", "The iPhone disconnected. Pair again.");
      return { ok: false, error: "The iPhone disconnected. Pair again." };
    }
    const account = this.store.accountOf(p.accountName);
    if (account === null || account.revokedAt !== null || account.role !== "approver" || account.generation !== p.accountGeneration) {
      this.endPairing(p, "failed", "Your account changed while pairing. Pair again.");
      return { ok: false, error: "Your account changed while pairing. Pair again." };
    }
    const now = this.nowMs();
    if (phoneCount(this.store.handle, new Date(now)) >= MAX_PHONES_PER_MAC) {
      const error = `This Mac already has ${MAX_PHONES_PER_MAC} phones. Remove one first.`;
      this.endPairing(p, "failed", error);
      return { ok: false, error };
    }

    // confirming: the PSK has done its job (every socket that will prove it already holds its session keys).
    const identity = this.store.workspaceIdentity();
    // The receiver assigns the role and project. Neither hello features nor a display name can change it.
    const deviceId = (macProject ? "mac_" + macProject + "_" : "dev_") + randomUUID().replace(/-/g, "").slice(0, 16);
    const pskEntropy = randomPsk32();
    const devicePsk = deriveDevicePsk(pskEntropy, p.handshakeHash, identity.id, deviceId);
    p.status = "confirming";
    p.pairPsk.fill(0);
    p.deviceId = deviceId;
    p.pendingCreatedAtMs = now;
    const phoneStaticPub = p.phoneStaticPub, deviceRelayPub = p.deviceRelayPub;
    this.store.transact(() => {
      savePendingDevice(this.store.handle, {
        deviceId,
        accountName: p.accountName,
        deviceName: p.deviceName ?? "iPhone",
        phoneStaticPub,
        deviceRelayPub,
        devicePsk,
        recoveryGeneration: identity.recoveryGeneration,
        accountGeneration: p.accountGeneration,
        createdAt: new Date(now).toISOString(),
      });
      if (macProject) {
        const scopedProject = macProject;
        this.store.recordAction({ at: new Date(now).toISOString(), actor: p.accountName, repo: null, taskId: null, runId: null,
          action: "Mac chat pairing", outcome: "pending", source: "policy",
          detail: `Approved automatic starts, Git imports and replies on transferred chats for ${deviceId} in ${scopedProject}` });
      } else {
        setPhoneApprovalPolicy(this.store, { deviceId, minutes: DEFAULT_PHONE_APPROVAL_WINDOW, by: p.accountName, via: "pairing", now: new Date(now) });
      }
    });

    let admissionError: string | null = null;
    try {
      await this.onDeviceRegistered?.(deviceId, p.deviceRelayPub.toString("base64url"));
    } catch (error) {
      admissionError = error instanceof Error ? error.message : String(error);
    }
    // Everything may have changed while the relays answered: the pairing (contested, cancelled, expired), the account,
    // the phone's socket, the row itself.
    const statusNow = (): PairingStatus => p.status; // read again: the awaits above may have moved it
    const after = this.store.accountOf(p.accountName);
    const row = getPairedDevice(this.store.handle, deviceId);
    const still = this.peers.get(attached.key);
    const holds = admissionError === null && statusNow() === "confirming" && this.nowMs() <= p.expiresAtMs
      && after !== null && after.revokedAt === null && after.role === "approver" && after.generation === p.accountGeneration
      && identity.recoveryGeneration === this.store.workspaceIdentity().recoveryGeneration
      && still === attached && still.state === "pair_attached" && row !== null && row.activatedAt === null && row.revokedAt === null;
    if (!holds) {
      deletePendingDevice(this.store.handle, deviceId);
      this.forgetOnRelays(deviceId);
      const error = admissionError !== null ? "The relay didn't accept the phone. Check phone access in Settings and pair again."
        : statusNow() === "contested" ? "Another device used this code. Pair again."
          : statusNow() === "cancelled" ? "Pairing was cancelled."
            : statusNow() === "expired" || this.nowMs() > p.expiresAtMs ? "That pairing code expired. Pair again."
              : "Pairing was interrupted. Pair again.";
      if (statusNow() === "confirming") this.endPairing(p, this.nowMs() > p.expiresAtMs ? "expired" : "failed", error);
      return { ok: false, error };
    }

    // The linearization point: once the RES is handed to the link, the phone may hold the keys.
    p.status = "finishing";
    attached.state = "pair_finishing";
    const delivered = this.sendControl(attached, {
      type: FrameType.RES, streamId: PAIR_READY_STREAM, seq: 0,
      payload: Buffer.from(JSON.stringify({ ok: true, result: { deviceId, recoveryGeneration: identity.recoveryGeneration, pskEntropy: pskEntropy.toString("base64url") } }), "utf8"),
    });
    pskEntropy.fill(0);
    if (!delivered) {
      // Never handed over: the phone can't have the keys, so nothing committed. Undo the row and the relays' admission.
      deletePendingDevice(this.store.handle, deviceId);
      this.forgetOnRelays(deviceId);
      const error = "The phone disconnected before pairing finished. Pair again.";
      p.status = "confirming"; // endPairing ends a pairing that hasn't reached finishing
      this.endPairing(p, "failed", error);
      return { ok: false, error };
    }
    return { ok: true, deviceId };
  }

  /** Cancel from the Mac (the owner's Cancel, or codes that didn't match): only the binding that started it, and only
   * before the phone was given its keys. */
  cancelPairing(pairSessionId: string, binding: string): boolean {
    const p = this.pairings.get(pairSessionId);
    if (p === undefined || p.binding !== binding) return false;
    this.expireIfDue(p);
    if (TERMINAL.has(p.status) || p.status === "finishing") return false;
    this.endPairing(p, "cancelled");
    return true;
  }

  /** Ends a pairing that hasn't reached `finishing`: the attached phone (and any other socket on it) is told why and
   * closed. A pending row is not touched here: a confirm awaiting the relays sees the status and undoes it. */
  private endPairing(p: Pairing, status: "cancelled" | "expired" | "contested" | "failed", error: string | null = null): void {
    p.status = status;
    p.terminalAtMs = this.nowMs();
    p.error = error;
    p.pairPsk.fill(0);
    const code = errorCodeOf(status);
    for (const peer of [...this.peers.values()]) {
      if (peer.role !== "pair" || peer.peerId !== p.pairSessionId) continue;
      if (peer.state === "pair_attached" || peer.state === "pair_awaiting_ready") this.sendPairingError(peer, PAIR_READY_STREAM, code);
      this.dropPeer(peer, code, CLOSE_NORMAL);
    }
    p.attachedKey = null;
    p.handshakeHash = null;
  }

  /** Expiry, read lazily (every view, confirm and sweep): a code past its time before `finishing` expires; a finishing
   * pairing whose phone never acknowledged within 10 minutes fails (its row is deleted and relays told). */
  private expireIfDue(p: Pairing): void {
    const now = this.nowMs();
    if (TERMINAL.has(p.status)) return;
    if (p.status === "finishing") {
      if (p.pendingCreatedAtMs !== null && now > p.pendingCreatedAtMs + PENDING_ACTIVATION_MS) {
        if (p.deviceId !== null && deletePendingDevice(this.store.handle, p.deviceId)) this.forgetOnRelays(p.deviceId);
        p.status = "failed";
        p.terminalAtMs = now;
        p.error = "The iPhone didn't finish pairing. Pair again.";
      }
      return;
    }
    if (p.status !== "confirming" && now > p.expiresAtMs) this.endPairing(p, "expired");
  }

  /** The paired devices the relay should admit right now: live, this recovery generation, and pending ones too. */
  admittedDevices(): { deviceId: string; deviceRelayPub: string }[] {
    return livePairedDevices(this.store, { includePending: true, now: new Date(this.nowMs()) })
      .map(d => ({ deviceId: d.deviceId, deviceRelayPub: d.deviceRelayPub.toString("base64url") }));
  }

  /** Retires a paired phone now (synchronously, in SQLite): its live sessions get a stream-0 ERROR and close 4403, and
   * the relays are told in the background. False when it wasn't live. */
  revokeDevice(deviceId: string, reason: RetiredReason = "removed"): boolean {
    const revoked = revokePairedDeviceRecord(this.store.handle, deviceId, new Date(this.nowMs()), reason);
    // Its lead messages end with it (ADR 0006): waiting ones are cancelled, a running turn fails before its next step.
    if (revoked) cancelPhoneWork(this.store, { deviceId }, PHONE_ORIGIN_GONE, new Date(this.nowMs()));
    for (const peer of [...this.peers.values()]) {
      if (peer.role === "device" && peer.peerId === deviceId) {
        if (peer.state === "authenticated" || peer.state === "awaiting_hello") this.refuseLive(peer, standingCodeOf(reason));
        else this.dropPeer(peer, "device_revoked", CLOSE_REVOKED);
      }
    }
    if (revoked) this.forgetOnRelays(deviceId);
    return revoked;
  }

  /** The periodic record sweep (service start and hourly): 30-day tombstones and unacknowledged pending rows go; the
   * relays forget the pending ones. */
  sweepRecords(): { tombstones: number; pending: string[] } {
    const swept = sweepCompanionRecords(this.store.handle, new Date(this.nowMs()));
    for (const deviceId of swept.pending) this.forgetOnRelays(deviceId);
    this.actions?.sweep();
    return swept;
  }

  private forgetOnRelays(deviceId: string): void {
    if (this.onDeviceRevoked === undefined) return;
    void Promise.resolve().then(() => this.onDeviceRevoked!(deviceId)).catch(() => { /* the callee owes a reconcile */ });
  }

  /** A link went away (the relay socket, a direct socket) — or, with no link, all of them (stopping): every phone
   * session and attached pairing riding it is gone too. A pairing nobody has scanned yet survives a link. */
  handleRelayDisconnected(link?: PeerLink): void {
    for (const peer of [...this.peers.values()]) {
      if (link !== undefined && peer.link !== link) continue;
      this.cleanupPeerLocal(peer);
    }
    if (link !== undefined) return;
    for (const p of this.pairings.values()) {
      if (!TERMINAL.has(p.status) && p.status !== "finishing") this.endPairing(p, "failed", "Phone access restarted. Pair again.");
    }
    for (const cancel of this.leaveLocks.values()) cancel();
    this.leaveLocks.clear();
    clearPasskeyLeases(this.store);
    if (this.sweepTimer !== null) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }

  // ---- Links -------------------------------------------------------------------------------------------------------

  /** Handle an inbound binary envelope from a relay link (the default one-relay link when none is given). */
  async handleRelayEnvelope(raw: Buffer, link: PeerLink | null = this.defaultLink): Promise<void> {
    if (link === null) throw new Error("no relay link");
    const env = decodeRelayEnvelope(raw);
    if (env.op === RelayOp.PEER_OPEN) {
      let meta: { role?: unknown; id?: unknown };
      try { meta = JSON.parse(env.payload.toString("utf8")) as typeof meta; } catch { meta = {}; }
      // The relay names who connected; it is checked like any input (a buggy or hostile relay gets a refusal).
      if ((meta.role !== "pair" && meta.role !== "device") || typeof meta.id !== "string" || !PEER_ID.test(meta.id)) {
        link.close(env.connId, "invalid_peer");
        return;
      }
      this.openPeer(link, env.connId, meta.role, meta.id);
      return;
    }
    if (env.op === RelayOp.PEER_CLOSE) {
      this.closePeer(link, env.connId);
      return;
    }
    if (env.op === RelayOp.PEER_DATA) {
      await this.peerData(link, env.connId, env.payload);
    }
  }

  /** A phone opened a connection on a link, as `role` for `peerId` (a pairing session id or a device id). */
  openPeer(link: PeerLink, connId: number, role: "pair" | "device", peerId: string): void {
    const key = peerKeyOf(link, connId);
    const existing = this.peers.get(key);
    // The link already replaced that connection (a reused connId): forget it locally, never close the new one.
    if (existing !== undefined) this.cleanupPeerLocal(existing);
    const reject = (reason: string) => link.close(connId, reason);
    if (!PEER_ID.test(peerId)) { reject("invalid_peer"); return; }
    if (link.maxPeers !== undefined && [...this.peers.values()].filter(peer => peer.link === link).length >= link.maxPeers) {
      reject("too_many_peers");
      return;
    }
    if (role === "pair") {
      const pairing = this.pairings.get(peerId);
      if (pairing !== undefined) this.expireIfDue(pairing);
      // Only a pairing still open to message 1: a late socket on a finished (or failed) one is refused without touching
      // it. An open socket never changes a pairing's state (only a socket that proves the PSK can).
      if (pairing === undefined || (pairing.status !== "awaiting_scan" && pairing.status !== "awaiting_ready" && pairing.status !== "awaiting_confirm")) {
        reject("invalid_pairing");
        return;
      }
    }
    // Sockets that named this id but haven't sent message 1: anyone who saw the id can open them. A newcomer evicts the
    // oldest of those rather than being refused, so strangers can't lock the phone out — and never a socket already
    // past message 1, so a stranger can't evict the phone's own handshake.
    const unproven = [...this.peers.values()].filter(peer => peer.role === role && peer.peerId === peerId && peer.state === "awaiting_msg1");
    for (const stale of unproven.slice(0, Math.max(0, unproven.length - MAX_UNPROVEN_PER_PEER_ID + 1))) this.dropPeer(stale, "superseded_handshake");

    const now = this.nowMs();
    const peer: ActivePeerConn = {
      key, link, connId, role, peerId,
      state: "awaiting_msg1",
      openedAtMs: now,
      timer: null,
      session: null,
      principal: null,
      pairProof: null,
      streamGuard: new CompanionStreamGuard(this.globalBudget),
      unaryPacers: new Map(),
      watchStreams: new Map(), terminalValid: new Map(),
      streamAccess: new Map(),
      bucket: link.pacing === undefined ? null : new TokenBucket(this.pacingPerConnection.ratePerMin, this.pacingPerConnection.burst, now),
      waiting: [],
      draining: false,
      pacingTimer: null,
      cache: { standingAt: -Infinity, standing: null },
    };
    this.peers.set(key, peer);
    this.armTimer(peer, this.handshakeDeadlineMs, "handshake_timeout");
    this.ensureSweep();
  }

  /** The phone's side of a link closed that connection. */
  closePeer(link: PeerLink, connId: number): void {
    const peer = this.peers.get(peerKeyOf(link, connId));
    if (peer !== undefined) this.cleanupPeerLocal(peer);
  }

  /** One binary message from a phone on a link. */
  async peerData(link: PeerLink, connId: number, data: Buffer): Promise<void> {
    const peer = this.peers.get(peerKeyOf(link, connId));
    if (peer === undefined) return;

    if (peer.state === "awaiting_msg1") {
      if (peer.role === "pair") this.handlePairingMsg1(peer, data);
      else this.handleSessionMsg1(peer, data);
      return;
    }
    // A refused connection must look, from outside, exactly like a valid one whose first transport message doesn't
    // decrypt: someone replaying a captured message 1 can send bytes but can't encrypt them, and a different close for
    // a refused phone would tell them it was removed. The real phone reads the refusal and closes on its own.
    if (peer.state === "refusing") {
      this.dropPeer(peer, "decrypt_failed");
      return;
    }
    if (peer.session === null) {
      this.dropPeer(peer, "no_session");
      return;
    }
    if (peer.role === "device" && this.needsRekey(peer.session)) {
      this.endForRekey(peer);
      return;
    }

    let plaintext: Buffer;
    try {
      plaintext = peer.session.decrypt(data, this.nowMs());
    } catch {
      this.dropPeer(peer, "decrypt_failed");
      return;
    }
    let frame: CompanionFrame;
    try {
      frame = decodeFrame(plaintext);
    } catch {
      this.dropPeer(peer, "invalid_frame");
      return;
    }
    if (peer.role === "pair") this.handlePairingFrame(peer, frame);
    else await this.handleSessionFrame(peer, frame);
  }

  private armTimer(peer: ActivePeerConn, ms: number, reason: string): void {
    if (peer.timer !== null) clearTimeout(peer.timer);
    peer.timer = setTimeout(() => {
      peer.timer = null;
      if (this.peers.get(peer.key) === peer) this.dropPeer(peer, reason, CLOSE_TIMEOUT);
    }, ms);
    peer.timer.unref?.();
  }

  private clearTimer(peer: ActivePeerConn): void {
    if (peer.timer !== null) clearTimeout(peer.timer);
    peer.timer = null;
  }

  /** The 32-byte ephemeral of a message 1, if it is long enough to carry one and hasn't been seen (§2.4). */
  private freshEphemeral(peer: ActivePeerConn, msg1: Buffer): Buffer | null {
    if (msg1.length < 32) return null;
    const ephemeral = Buffer.from(msg1.subarray(0, 32));
    return this.replay.seen(peer.peerId, ephemeral, this.nowMs()) ? null : ephemeral;
  }

  // ---- Pairing: the phone's side -----------------------------------------------------------------------------------

  private handlePairingMsg1(peer: ActivePeerConn, msg1: Buffer): void {
    const pairing = this.pairings.get(peer.peerId);
    if (pairing !== undefined) this.expireIfDue(pairing);
    if (pairing === undefined || (pairing.status !== "awaiting_scan" && pairing.status !== "awaiting_ready" && pairing.status !== "awaiting_confirm")) {
      this.dropPeer(peer, "pairing_invalid");
      return;
    }
    const ephemeral = this.freshEphemeral(peer, msg1);
    if (ephemeral === null) { this.dropPeer(peer, "handshake_failed"); return; }
    const identity = this.store.workspaceIdentity();
    const responder = new NoiseIKpsk2Responder({
      localStatic: { privateKey: this.hostKeys.noiseStaticPriv, publicKey: this.hostKeys.noiseStaticPub },
      psk: pairing.pairPsk,
      prologue: buildPairingPrologue(identity.id, pairing.pairSessionId),
    });
    let payload: Buffer;
    let remoteStaticPublicKey: Buffer;
    try {
      ({ payload, remoteStaticPublicKey } = responder.readMessage1(msg1));
    } catch {
      this.dropPeer(peer, "handshake_failed");
      return;
    }
    this.replay.remember(peer.peerId, ephemeral, this.nowMs());
    // Message 1 NEVER executes RPCs or changes the pairing: anyone who knows the Mac's key can write one.
    let meta: { protocolVersion?: unknown; mode?: unknown; deviceRelayPub?: unknown };
    try {
      meta = JSON.parse(payload.toString("utf8")) as typeof meta;
    } catch {
      this.dropPeer(peer, "invalid_msg1_payload");
      return;
    }
    if (meta === null || typeof meta !== "object" || meta.protocolVersion !== 1 || meta.mode !== "pair" || typeof meta.deviceRelayPub !== "string") {
      this.dropPeer(peer, "invalid_msg1_payload");
      return;
    }
    const deviceRelayPub = Buffer.from(meta.deviceRelayPub, "base64url");
    if (deviceRelayPub.length !== 32) {
      this.dropPeer(peer, "invalid_device_relay_pub");
      return;
    }
    const { message: msg2, session } = responder.writeMessage2(paddedMsg2({ protocolVersion: 1, status: "awaiting_ready" }), this.nowMs());
    peer.session = session;
    peer.state = "pair_awaiting_ready";
    peer.pairProof = { phoneStaticPub: remoteStaticPublicKey, deviceRelayPub, handshakeHash: Buffer.from(session.handshakeHash) };
    if (pairing.status === "awaiting_scan") pairing.status = "awaiting_ready";
    this.armTimer(peer, this.readyDeadlineMs, "pair_ready_timeout");
    peer.link.send(peer.connId, msg2);
  }

  private handlePairingFrame(peer: ActivePeerConn, frame: CompanionFrame): void {
    const pairing = this.pairings.get(peer.peerId);
    if (peer.state === "pair_awaiting_ready") {
      const req = frame.type === FrameType.REQ && frame.streamId === PAIR_READY_STREAM && frame.seq === 0 ? parseRequest(frame.payload) : null;
      if (req === null || req.method !== "pair.ready") { this.dropPeer(peer, "pair_ready_required"); return; }
      this.onPairReady(peer, pairing, req.params);
      return;
    }
    // Attached or finishing: keepalive (no device or standing checks: this socket is a pairing, not a session).
    if (frame.type === FrameType.PING) {
      if (frame.payload.length > MAX_PING_PAYLOAD_BYTES) { this.dropPeer(peer, "ping_too_large"); return; }
      this.sendControl(peer, { type: FrameType.PONG, streamId: 0, seq: frame.seq, payload: frame.payload });
      return;
    }
    if (frame.type === FrameType.PONG || frame.type === FrameType.CREDIT || frame.type === FrameType.ERROR || frame.type === FrameType.CANCEL) return;
    if (frame.type === FrameType.REQ && frame.streamId === PAIR_DONE_STREAM && frame.seq === 0) {
      const req = parseRequest(frame.payload);
      if (req !== null && req.method === "pair.done") { this.onPairDone(peer, pairing, req.params); return; }
    }
    this.dropPeer(peer, "protocol_error");
  }

  /** A socket proved the pairing PSK (its `pair.ready` decrypted). The first one becomes the attached phone; a second
   * one, while a phone is attached, contests the pairing. */
  private onPairReady(peer: ActivePeerConn, pairing: Pairing | undefined, params: Record<string, unknown>): void {
    if (pairing === undefined || peer.pairProof === null) { this.dropPeer(peer, "pairing_invalid"); return; }
    this.expireIfDue(pairing);
    switch (pairing.status) {
      case "awaiting_scan":
      case "awaiting_ready": {
        this.clearTimer(peer);
        peer.state = "pair_attached";
        pairing.status = "awaiting_confirm";
        pairing.attachedKey = peer.key;
        pairing.phoneStaticPub = peer.pairProof.phoneStaticPub;
        pairing.deviceRelayPub = peer.pairProof.deviceRelayPub;
        pairing.handshakeHash = peer.pairProof.handshakeHash;
        pairing.confirmCode = deriveConfirmationCode(peer.pairProof.handshakeHash);
        pairing.macMove = params["purpose"] === "mac-move-v1";
        pairing.deviceName = sanitizeDeviceName(params["deviceName"]);
        // The phone waits (with keepalive PINGs) for the outcome: bounded by the pairing's expiry, not a per-socket timer.
        return;
      }
      case "awaiting_confirm":
      case "confirming": {
        // Two holders of the code: neither is told which one the owner saw. A confirm awaiting the relays sees this.
        this.sendPairingError(peer, PAIR_READY_STREAM, "pairing_contested");
        this.dropPeer(peer, "pairing_contested", CLOSE_NORMAL);
        this.endPairing(pairing, "contested", "Another device used this code. Pair again.");
        return;
      }
      case "finishing": {
        // The keys already went to the attached phone: its row is retired as contested (it gets a refusal), and this
        // socket is told.
        this.sendPairingError(peer, PAIR_READY_STREAM, "pairing_contested");
        this.dropPeer(peer, "pairing_contested", CLOSE_NORMAL);
        if (pairing.deviceId !== null && revokePairedDeviceRecord(this.store.handle, pairing.deviceId, new Date(this.nowMs()), "contested")) this.forgetOnRelays(pairing.deviceId);
        pairing.status = "contested";
        pairing.terminalAtMs = this.nowMs();
        pairing.error = "Another device used this code. Pair again.";
        return;
      }
      default:
        this.sendPairingError(peer, PAIR_READY_STREAM, errorCodeOf(pairing.status));
        this.dropPeer(peer, errorCodeOf(pairing.status), CLOSE_NORMAL);
    }
  }

  /** The attached phone stored its keys: activate its pending row (atomically, §1.3) — only this pairing's own row. */
  private onPairDone(peer: ActivePeerConn, pairing: Pairing | undefined, params: Record<string, unknown>): void {
    const ok = () => {
      this.sendControl(peer, { type: FrameType.RES, streamId: PAIR_DONE_STREAM, seq: 0, payload: Buffer.from(JSON.stringify({ ok: true, result: { ok: true } }), "utf8") });
      this.dropPeer(peer, "paired", CLOSE_NORMAL);
    };
    if (pairing === undefined || pairing.attachedKey !== peer.key) {
      this.sendPairingError(peer, PAIR_DONE_STREAM, "pairing_failed");
      this.dropPeer(peer, "pairing_failed", CLOSE_NORMAL);
      return;
    }
    const deviceId = params["deviceId"];
    if (pairing.status === "paired" && deviceId === pairing.deviceId) { ok(); return; }
    if (pairing.status !== "finishing") {
      this.sendPairingError(peer, PAIR_DONE_STREAM, errorCodeOf(pairing.status));
      this.dropPeer(peer, errorCodeOf(pairing.status), CLOSE_NORMAL);
      return;
    }
    // Only the pairing's own row: a phone (or a bug) naming another pending device activates nothing.
    if (typeof deviceId !== "string" || deviceId !== pairing.deviceId) {
      this.sendPairingError(peer, PAIR_DONE_STREAM, "pairing_failed");
      return;
    }
    const activated = activatePendingDevice(this.store, deviceId, new Date(this.nowMs()));
    if (activated === "refused") {
      if (deletePendingDevice(this.store.handle, deviceId)) this.forgetOnRelays(deviceId);
      pairing.status = "failed";
      pairing.terminalAtMs = this.nowMs();
      pairing.error = "Pairing didn't finish. Pair again.";
      this.sendPairingError(peer, PAIR_DONE_STREAM, "pairing_failed");
      this.dropPeer(peer, "pairing_failed", CLOSE_NORMAL);
      return;
    }
    pairing.status = "paired";
    pairing.terminalAtMs = this.nowMs();
    ok();
  }

  private sendPairingError(peer: ActivePeerConn, streamId: number, code: PairingErrorCode): void {
    this.sendControl(peer, { type: FrameType.ERROR, streamId, seq: 0, payload: encodeErrorPayload(code, PAIRING_ERROR_MESSAGE[code]) });
  }

  // ---- Sessions ----------------------------------------------------------------------------------------------------

  private handleSessionMsg1(peer: ActivePeerConn, msg1: Buffer): void {
    const identity = this.store.workspaceIdentity();
    const dev = getPairedDevice(this.store.handle, peer.peerId);
    // Unknown, from another restore generation, or pending past its window: dropped without an answer (§2.6).
    if (dev === null || dev.recoveryGeneration !== identity.recoveryGeneration
      || (dev.activatedAt === null && dev.revokedAt === null && Date.parse(dev.createdAt) <= this.nowMs() - PENDING_ACTIVATION_MS)) {
      this.dropPeer(peer, "device_invalid_or_restored");
      return;
    }
    const ephemeral = this.freshEphemeral(peer, msg1);
    if (ephemeral === null) { this.dropPeer(peer, "handshake_failed"); return; }
    const responder = new NoiseIKpsk2Responder({
      localStatic: { privateKey: this.hostKeys.noiseStaticPriv, publicKey: this.hostKeys.noiseStaticPub },
      psk: dev.devicePsk,
      prologue: buildSessionPrologue(identity.id, dev.deviceId, identity.recoveryGeneration),
    });
    let payload: Buffer;
    let remoteStaticPublicKey: Buffer;
    try {
      ({ payload, remoteStaticPublicKey } = responder.readMessage1(msg1));
    } catch {
      this.dropPeer(peer, "handshake_failed");
      return;
    }
    if (remoteStaticPublicKey.length !== dev.phoneStaticPub.length || !timingSafeEqual(remoteStaticPublicKey, dev.phoneStaticPub)) {
      this.dropPeer(peer, "static_key_mismatch");
      return;
    }
    // Only this phone (its static key's `ss`) makes a message 1 that gets here: remembering its ephemeral stops a replay.
    this.replay.remember(peer.peerId, ephemeral, this.nowMs());
    // Message 1 carries metadata only — never executes RPCs.
    let meta: { protocolVersion?: unknown; mode?: unknown; deviceId?: unknown };
    try {
      meta = JSON.parse(payload.toString("utf8")) as typeof meta;
    } catch {
      this.dropPeer(peer, "invalid_msg1_payload");
      return;
    }
    if (meta === null || typeof meta !== "object" || meta.protocolVersion !== 1 || meta.mode !== "session" || meta.deviceId !== dev.deviceId) {
      this.dropPeer(peer, "invalid_msg1_payload");
      return;
    }

    const refusal = this.refusalOf(dev);
    const { message: msg2, session } = responder.writeMessage2(
      paddedMsg2(refusal === null ? { protocolVersion: 1, status: "awaiting_hello" } : { protocolVersion: 1, status: "refused", reason: refusal }),
      this.nowMs(),
    );
    if (refusal === null) {
      peer.session = session;
      peer.state = "awaiting_hello";
      peer.principal = {
        kind: "paired-device",
        deviceId: dev.deviceId,
        accountName: dev.accountName,
        workspaceId: identity.id,
        recoveryGeneration: identity.recoveryGeneration,
        requestFromThisComputer: false,
      };
    } else {
      // Authenticated refusal (§2.1): the phone can read why; on the wire it is the same size, and what follows is what
      // an unanswered hello gets.
      session.close();
      peer.state = "refusing";
    }
    this.armTimer(peer, this.helloDeadlineMs, "hello_timeout");
    peer.link.send(peer.connId, msg2);
  }

  /** Why a known phone (with keys) is refused, or null when it may open a session. */
  private refusalOf(dev: PairedDeviceRow): StandingCode | null {
    if (dev.revokedAt !== null) return standingCodeOf(dev.revokedReason ?? "removed");
    if (!deviceAccountStands(dev, this.store.accountOf(dev.accountName))) return "account_revoked";
    return null;
  }

  /** A live session's standing, re-read at most every 250 ms: null while it stands, else the stream-0 ERROR code. */
  private standingOf(peer: ActivePeerConn, skipCache = false): StandingCode | null {
    const now = this.nowMs();
    if (!skipCache && now - peer.cache.standingAt < STANDING_CACHE_MS) return peer.cache.standing;
    const principal = peer.principal;
    let code: StandingCode | null;
    if (principal === null) code = "device_revoked";
    else {
      const identity = this.store.workspaceIdentity();
      const dev = getPairedDevice(this.store.handle, principal.deviceId);
      if (dev === null || identity.id !== principal.workspaceId || identity.recoveryGeneration !== principal.recoveryGeneration || dev.recoveryGeneration !== identity.recoveryGeneration) code = "device_revoked";
      else if (dev.activatedAt === null && dev.revokedAt === null && Date.parse(dev.createdAt) <= now - PENDING_ACTIVATION_MS) code = "device_revoked";
      else code = this.refusalOf(dev);
    }
    peer.cache.standingAt = now;
    peer.cache.standing = code;
    return code;
  }

  /** A live session that lost standing: an encrypted stream-0 ERROR the phone trusts, then close 4403 (§2.2). */
  private refuseLive(peer: ActivePeerConn, code: StandingCode): void {
    const message = code === "account_revoked" ? "Your account on this Mac changed. Pair again." : "Your Mac removed this iPhone.";
    this.sendControl(peer, { type: FrameType.ERROR, streamId: 0, seq: 0, payload: encodeErrorPayload(code, message) });
    this.dropPeer(peer, code, CLOSE_REVOKED);
  }

  private needsRekey(session: NoiseTransportSession): boolean {
    return this.nowMs() - session.createdAtMs >= MAX_SESSION_AGE_MS - REKEY_MARGIN_MS
      || session.sendCipher.nonce >= MAX_SESSION_MESSAGES - REKEY_MARGIN_MESSAGES
      || session.recvCipher.nonce >= MAX_SESSION_MESSAGES - REKEY_MARGIN_MESSAGES;
  }

  /** The session reached its lifetime (24 h or 2^20 messages): stream-0 `rekey`, close 1000; the phone reconnects. */
  private endForRekey(peer: ActivePeerConn): void {
    this.emit(peer, { type: FrameType.ERROR, streamId: 0, seq: 0, payload: encodeErrorPayload("rekey", "Reconnecting for fresh keys.") });
    this.dropPeer(peer, "rekey", CLOSE_NORMAL);
  }

  /** The stream's read-time access still holds (no fingerprint taken: nothing to compare). */
  private accessHolds(peer: ActivePeerConn, streamId: number): boolean {
    const valid = peer.terminalValid.get(streamId);
    if (valid) {
      try { if (!valid()) return false; } catch { return false; }
    }
    const taken = peer.streamAccess.get(streamId);
    if (taken === undefined || this.handlers.accessSignature === undefined || peer.principal === null) return true;
    if (this.handlers.accessSignature(peer.principal) !== taken.signature) return false;
    if (taken.run !== undefined) {
      // A watch can start before capture. Once it can queue detail, losing permission must discard the queue.
      const commands = this.handlers.runCommands?.(taken.run) === true;
      if (taken.commands && !commands) return false;
      taken.commands = commands;
    }
    return true;
  }

  /** Ends a stream whose account can no longer see what it carries: nothing queued is sent. */
  private denyStream(peer: ActivePeerConn, streamId: number): void {
    this.dropStreamState(peer, streamId);
    this.sendControl(peer, { type: FrameType.ERROR, streamId, seq: 0, payload: encodeErrorPayload("not_found", "That's no longer available to you.") });
  }

  /** Everything a stream holds is let go (watch buffer and subscription, unary response, pacing place). */
  private dropStreamState(peer: ActivePeerConn, streamId: number): void {
    peer.terminalValid.delete(streamId);
    if (peer.terminalId === streamId && peer.terminals) {
      delete peer.terminalId;
      const stream = peer.terminals.stream;
      peer.terminals.stream = undefined;
      stream?.close();
    }
    const watch = peer.watchStreams.get(streamId);
    if (watch !== undefined) { watch.unsubscribe(); watch.buffer.clear(); peer.watchStreams.delete(streamId); }
    peer.unaryPacers.delete(streamId);
    peer.streamAccess.delete(streamId);
    peer.waiting = peer.waiting.filter(id => id !== streamId);
    peer.streamGuard.closeStream(streamId);
  }

  private async handleSessionFrame(peer: ActivePeerConn, frame: CompanionFrame): Promise<void> {
    const standing = this.standingOf(peer, !!peer.terminals);
    if (standing !== null) { this.refuseLive(peer, standing); return; }
    if (this.terminals && peer.link.relay && !this.chargeRelay(peer, frame)) return;

    // Before hello only a keepalive and the hello itself (L2).
    if (peer.state === "awaiting_hello" && frame.type !== FrameType.PING && frame.type !== FrameType.REQ && frame.type !== FrameType.REQ_CHUNK && frame.type !== FrameType.END) {
      this.dropPeer(peer, "protocol_error");
      return;
    }
    if (frame.type === FrameType.TERM_IN) {
      if (!peer.terminals) { this.dropPeer(peer, "protocol_error"); return; }
      // CANCEL or a server-side abort can cross an already sent keystroke.
      // Never route it to a replacement writer or disturb a different watch.
      if (peer.terminalId !== frame.streamId || !peer.terminals.stream) return;
      peer.terminals.stream.input(frame);
      return;
    }
    if (peer.terminalId === frame.streamId && frame.type !== FrameType.CANCEL && frame.type !== FrameType.ERROR &&
        frame.type !== FrameType.CREDIT) {
      this.terminalError(peer, frame.streamId, "protocol_error");
      return;
    }
    if (frame.type === FrameType.PING) {
      if (frame.payload.length > MAX_PING_PAYLOAD_BYTES) { this.dropPeer(peer, "ping_too_large"); return; }
      this.sendControl(peer, { type: FrameType.PONG, streamId: 0, seq: frame.seq, payload: frame.payload });
      return;
    }
    if (frame.type === FrameType.PONG) return;

    // CANCEL stops watching ONLY — NEVER stops the underlying agent run. A phone's ERROR on a stream ends it the same way.
    if (frame.type === FrameType.CANCEL || frame.type === FrameType.ERROR) {
      this.dropStreamState(peer, frame.streamId);
      return;
    }

    if (frame.type === FrameType.CREDIT) {
      let grant: number;
      try {
        grant = decodeCreditPayload(frame.payload);
      } catch {
        if (peer.terminalId === frame.streamId) this.terminalError(peer, frame.streamId, "invalid_credit");
        else this.dropPeer(peer, "invalid_credit");
        return;
      }
      if (peer.terminalId === frame.streamId) {
        if (frame.seq !== 0) this.terminalError(peer, frame.streamId, "invalid_credit");
        else peer.terminals?.stream?.creditBy(grant);
        return;
      }
      const pacer = peer.unaryPacers.get(frame.streamId);
      if (pacer !== undefined) {
        pacer.grantCredit(grant);
        this.pumpUnaryPacer(peer, frame.streamId, pacer);
        return;
      }
      const watch = peer.watchStreams.get(frame.streamId);
      if (watch !== undefined) {
        watch.buffer.grantCredit(grant);
        watch.lastCreditAtMs = this.nowMs();
        this.pumpWatchStream(peer, frame.streamId, watch);
      }
      return;
    }

    const ingested = peer.streamGuard.ingestRequestFrame(frame, this.nowMs());
    if (!ingested.ok) {
      this.sendControl(peer, { type: FrameType.ERROR, streamId: frame.streamId, seq: 0, payload: encodeErrorPayload(ingested.code, ingested.message) });
      if (ingested.closeSession) this.dropPeer(peer, ingested.code);
      return;
    }
    if (ingested.completePayload === undefined) return; // still awaiting more REQ_CHUNK / END

    const req = parseRequest(ingested.completePayload);
    if (req === null) {
      this.sendRpcError(peer, frame.streamId, "invalid_json", "RPC payload must be valid JSON");
      return;
    }
    const { method, params } = req;
    if (method.startsWith("terminal.") || (method === "device.hello" && this.terminals)) {
      const parsed = strictJsonParse(ingested.completePayload, 32 * 1024, 6);
      const body = parsed.ok ? parsed.value as Record<string, unknown> : null;
      if (!body || (method.startsWith("terminal.") && (Object.keys(body).length !== 2 ||
          !body.params || typeof body.params !== "object" || Array.isArray(body.params)))) {
        this.sendRpcError(peer, frame.streamId, "invalid_params", "Invalid request.");
        return;
      }
    }

    // Key confirmation rule (spec §1.3): first transport RPC MUST be `device.hello`
    if (peer.state === "awaiting_hello") {
      if (method !== "device.hello") {
        this.sendRpcError(peer, frame.streamId, "hello_required", "First transport RPC must be device.hello");
        this.dropPeer(peer, "hello_required");
        return;
      }
      const principal = peer.principal!;
      // A pending phone's first hello activates it (its pair.done may have been lost), under the same conditions.
      const row = getPairedDevice(this.store.handle, principal.deviceId);
      if (row !== null && row.activatedAt === null) {
        if (activatePendingDevice(this.store, principal.deviceId, new Date(this.nowMs())) === "refused") { this.dropPeer(peer, "activation_refused"); return; }
        for (const p of this.pairings.values()) {
          if (p.deviceId === principal.deviceId && p.status === "finishing") { p.status = "paired"; p.terminalAtMs = this.nowMs(); }
        }
      }
      this.clearTimer(peer);
      peer.state = "authenticated";
      peer.taskRecovery = Array.isArray(params.features) && params.features.includes(TASK_RECOVERY_FEATURE);
      peer.queuedTasks = Array.isArray(params.features) && params.features.includes(QUEUED_TASK_FEATURE);
      peer.phoneActs = Array.isArray(params.features) && params.features.includes("passkey.act.v1");
      peer.secretCards = this.directChat !== null && Array.isArray(params.features) && params.features.includes(SECRET_FEATURE);
      peer.chatMove = !!this.actions && peer.phoneActs && peer.secretCards && Array.isArray(params.features) && params.features.includes("chat.direct.move.v1");
      // Negotiate once per Noise session. Only a direct listener or an explicitly identified relay qualifies.
      if (!principal.deviceId.startsWith("mac_") && this.terminals && Array.isArray(params.features) && params.features.includes(TERMINAL_FEATURE) &&
          (peer.link.relay || (peer.link.localNetwork !== undefined && !peer.link.pacing && !peer.link.maxPeers))) {
        peer.terminals = new TerminalConnection(this.terminals, principal, peer.link.relay ?? null, this.nowMs,
          () => this.peers.get(peer.key) === peer && peer.state === "authenticated" && peer.session !== null &&
            !this.needsRekey(peer.session) && this.standingOf(peer, true) === null);
      }
      // Back within the grace: its approvals window stands (a network blip, the app switching paths).
      if (!peer.phoneActs) phoneActivity(this.store, principal, new Date(this.nowMs()), "connected");
      this.leaveLocks.get(principal.deviceId)?.();
      this.leaveLocks.delete(principal.deviceId);
      // One live session per phone: an older one (another path, a socket the phone gave up on) is closed.
      for (const other of [...this.peers.values()]) {
        if (other !== peer && other.state === "authenticated" && other.principal?.deviceId === principal.deviceId) this.dropPeer(other, "superseded");
      }
      touchPairedDeviceLastSeen(this.store.handle, principal.deviceId, new Date(this.nowMs()));
      recordPhoneConnection(this.store.databaseFile(), peer.link.localNetwork === true);
    }

    if (peer.principal!.deviceId.startsWith("mac_")) {
      if (method !== "device.hello" && method !== "device.self.revoke" && !MAC_MOVE_ROUTES.has(method)) {
        this.sendRpcError(peer, frame.streamId, "route_not_allowed", "This Mac can only move chats.");
        return;
      }
      peer.chatMove = this.directChat !== null;
    }
    try { phoneAct(method, params); }
    catch { this.sendRpcError(peer, frame.streamId, "route_not_allowed", "Not allowed."); return; }
    if (peer.terminals && TERMINAL_METHODS.has(method)) {
      await this.dispatchTerminal(peer, peer.terminals, frame.streamId, method, params);
      return;
    }
    const isAppearance = this.handlers.appearance !== undefined && (method === "appearance.read" || method === "appearance.save");
    const isGate1 = PAIRED_DEVICE_GATE1_ROUTES.has(method);
    const isGate2 = this.actions !== null && PAIRED_DEVICE_GATE2_ROUTES.has(method);
    const isChat = this.chat !== null && (PAIRED_DEVICE_CHAT_ROUTES.has(method) || (this.chat.attachments !== undefined && PAIRED_DEVICE_CHAT_ATTACHMENT_ROUTES.has(method))
      || (this.chat.teamLeads !== undefined && (method === "team.leads.v1" || method === "team.lead.create.v1")));
    const isCanvas = this.handlers.canvas !== undefined && PAIRED_DEVICE_CANVAS_ROUTES.has(method);
    const isRoadmap = this.roadmap !== null && (PAIRED_DEVICE_ROADMAP_READ_ROUTES.has(method) || PAIRED_DEVICE_ROADMAP_WRITE_ROUTES.has(method));
    const isDirect = this.directChat !== null && DIRECT_ROUTES.has(method) && (!method.startsWith("chat.direct.move.") || peer.chatMove);
    const isWork = this.work !== null && PAIRED_DEVICE_WORK_ROUTES.has(method);
    const isBrowser = this.browser !== null && PAIRED_DEVICE_BROWSER_ROUTES.has(method);
    const isPush = this.push !== null && PAIRED_DEVICE_PUSH_ROUTES.has(method);
    const isUpdate = this.update !== null && PAIRED_DEVICE_UPDATE_ROUTES.has(method);
    const isOpening = method === "thread.opened" && this.handlers.threadOpened !== undefined;
    if (!isOpening && !isAppearance && !isGate1 && !isGate2 && !isChat && !isCanvas && !isRoadmap && !isDirect && !isWork && !isBrowser && !isPush && !isUpdate) {
      this.sendRpcError(peer, frame.streamId, "route_not_allowed", `Method '${method}' is not on the paired-device allowlist`);
      return;
    }

    await this.dispatchMethod(peer, frame.streamId, method, params);
  }

  // Mirror the hosted frame allowance across reconnects. Keep room for liveness,
  // cancellation and release even when terminal input spends its burst.
  private chargeRelay(peer: ActivePeerConn, frame: CompanionFrame): boolean {
    const now = this.nowMs(), key = peer.principal!.deviceId;
    let budget = this.upstream.get(key);
    if (!budget) {
      budget = new TerminalRelayBudget(now);
      this.upstream.set(key, budget);
    }
    const result = budget.take(frame, now);
    // The relay enforces its own hard ceiling. Our mirror gates terminal
    // traffic only. Always deliver other streams' grants and control frames.
    if (result !== "ok" && frame.streamId === peer.terminalId &&
        (frame.type === FrameType.TERM_IN || frame.type === FrameType.CREDIT)) {
      this.terminalError(peer, frame.streamId, "connection_slow");
      return false;
    }
    return true;
  }

  private terminalError(peer: ActivePeerConn, streamId: number, code: string) {
    this.dropStreamState(peer, streamId);
    this.sendRpcError(peer, streamId, code, "Terminal unavailable.");
  }

  private pumpTerminal(peer: ActivePeerConn, streamId: number): boolean {
    if (peer.terminalId !== streamId) return false;
    const gate = this.pacingGate(peer, streamId);
    peer.terminals?.stream?.pump(streamId, gate.allow, frame => {
      const ok = this.emit(peer, frame);
      if (frame.type === FrameType.END) this.dropStreamState(peer, streamId);
      return ok;
    });
    if (peer.terminalId !== streamId || !gate.held()) return false;
    this.holdForPacing(peer, streamId);
    return true;
  }

  private async dispatchTerminal(peer: ActivePeerConn, connection: TerminalConnection, streamId: number, method: string, params: Record<string, unknown>) {
    const active = () => this.peers.get(peer.key) === peer && peer.streamGuard.isOpen(streamId);
    try {
      if (method === "terminal.attach.v1") {
        const promoted = peer.streamGuard.promoteToWatchStream(streamId);
        if (!promoted.ok) { this.terminalError(peer, streamId, promoted.code); return; }
        // Charge the full allowance once, before the host holds or serializes a single byte.
        if (!peer.streamGuard.reserveResponse(streamId, PHONE_QUEUE_BYTES)) throw new TerminalRefusal("memory_limit");
        const stream = connection.attach(params, {
          now: this.nowMs,
          backlog: () => peer.link.backlog?.() ?? 0,
          wake: () => this.pumpTerminal(peer, streamId),
          abort: code => { if (active()) this.terminalError(peer, streamId, code); },
        });
        peer.terminalId = streamId;
        stream.attach();
        return;
      }
      const response = await connection.call(method, params, active);
      if (!active()) return;
      peer.terminalValid.set(streamId, response.valid);
      this.sendRpcResult(peer, streamId, response.result);
    } catch (error) {
      if (active()) this.terminalError(peer, streamId, error instanceof TerminalRefusal ? error.code : "not_found");
    }
  }

  private async dispatchMethod(peer: ActivePeerConn, streamId: number, method: string, params: Record<string, unknown>): Promise<void> {
    const principal = peer.principal!;
    let gone: AbortSignal | undefined;
    try {
      // Unwrapped before anything reads it: the checks below must see the run and page that will be served.
      params = phoneParams(method, params);
      // Told when the phone cancels or leaves: a page read stops, and 1Password's question closes.
      gone = (method === "canvas.page.read" && params.blocks !== undefined) || method.startsWith("chat.direct.secret") ? peer.streamGuard.closeSignal(streamId) : undefined;
      // The account's access as the read begins: what it yields is delivered only while this still holds.
      if (this.handlers.accessSignature !== undefined) {
        const live = method === "run.watch.subscribe" || method === "run.window.read";
        const id = params["run"];
        const run = live && (typeof id === "number" || typeof id === "string") && /^[1-9][0-9]{0,14}$/.test(String(id)) ? Number(id) : undefined;
        peer.streamAccess.set(streamId, { signature: this.handlers.accessSignature(principal), run,
          commands: run !== undefined && this.handlers.runCommands?.(run) === true });
      }
      if (method === "device.self.revoke") {
        this.sendRpcResult(peer, streamId, { ok: true, revoked: true });
        this.revokeDevice(principal.deviceId, "removed");
        return;
      }
      // The watches (a run's live window, a lead conversation, the room stream): one shared road — the four-watch cap,
      // the phone's budget, access re-proved before anything queued goes out, `denied` on lost standing.
      if (method === "run.watch.subscribe" || method === "chat.watch.subscribe" || method === "workspace.events") {
        const subscribe = method === "run.watch.subscribe" ? this.handlers.runWatchSubscribe
          : method === "workspace.events" ? this.handlers.workspaceEvents : this.chat?.chatWatchSubscribe;
        if (subscribe === undefined) {
          this.sendRpcError(peer, streamId, "unsupported", "Live watch not configured");
          return;
        }
        const promoted = peer.streamGuard.promoteToWatchStream(streamId);
        if (!promoted.ok) {
          this.sendRpcError(peer, streamId, promoted.code, promoted.message);
          return;
        }
        // Charged to this phone's budget (and the daemon's) while held: a record the budget can't take becomes a cut.
        const buffer = new LiveWatchBuffer({ reserve: bytes => peer.streamGuard.reserveWatch(bytes), release: bytes => peer.streamGuard.releaseWatch(bytes) });
        const watchEntry: WatchEntry = { workspace: method === "workspace.events", buffer, unsubscribe: () => {}, seq: 0, ending: false, lastCreditAtMs: this.nowMs() };
        // Admitted before the handler runs, so records it emits (or an end) inside the call are delivered (L6).
        peer.watchStreams.set(streamId, watchEntry);
        let unsubscribed = false;
        const sub = subscribe(principal, params, record => {
          if (peer.watchStreams.get(streamId) !== watchEntry) return; // stopped watching
          buffer.push(record);
          this.pumpWatchStream(peer, streamId, watchEntry);
        }, reason => {
          if (peer.watchStreams.get(streamId) !== watchEntry) return;
          if (reason === "denied") { this.denyStream(peer, streamId); return; }
          // Ended by the read side: everything buffered is delivered (as credit allows), then END.
          watchEntry.ending = true;
          this.pumpWatchStream(peer, streamId, watchEntry);
        });
        if (!sub.ok) {
          if (peer.watchStreams.get(streamId) === watchEntry) { buffer.clear(); peer.watchStreams.delete(streamId); }
          this.sendRpcError(peer, streamId, sub.code, sub.message);
          return;
        }
        if (peer.watchStreams.get(streamId) !== watchEntry) { unsubscribed = true; sub.unsubscribe(); }
        if (!unsubscribed) watchEntry.unsubscribe = sub.unsubscribe;
        return;
      }

      let result: unknown;
      switch (method) {
        case "device.hello": {
          const hello = await this.handlers.deviceHello(principal);
          // The phone keeps the freshest ways back to this Mac (a new Wi-Fi address, Tailscale on or off), and the
          // console's address for Handoff.
          const paths = this.pathsOf();
          result = hello !== null && typeof hello === "object"
            ? { ...hello, consoleUrl: this.consoleUrl(), ...(pathsAllowed(paths) ? { paths } : {}), ...(principal.deviceId.startsWith("mac_") ? { features: peer.chatMove ? ["mac.move.v1"] : [] } : this.helloFeatures(hello, principal, peer.secretCards, peer.terminals, peer.taskRecovery, peer.chatMove)) }
            : hello;
          break;
        }
        default: {
          const r = this.handlers, a = this.actions!, c = this.chat!, p = principal;
          const calls: Record<string, () => unknown> = {
            "thread.opened": () => r.threadOpened!(p, params),
            "appearance.read": () => r.appearance!(p, params, false),
            "appearance.save": () => r.appearance!(p, params, true),
            "work.rows": () => r.workRows(p, params),
            ...(r.whatsNew && { "whats-new": () => r.whatsNew!(p, params) }),
            "decide.deck": () => r.decideDeck !== undefined ? r.decideDeck(p, params) : Promise.reject(Object.assign(new Error("Swipe to decide is not available on this Mac."), { code: "unsupported" })),
            "task.conversation.read": async () => {
              if (r.taskConversation === undefined) throw Object.assign(new Error("This version of Toolroll can't show a task as a chat."), { code: "unsupported" });
              const { page, valid } = await r.taskConversation(p, params);
              if (peer.streamGuard.isOpen(streamId)) peer.terminalValid.set(streamId, valid);
              return page;
            },
            "task.steps": () => r.taskSteps(p, params, peer.taskRecovery), "task.diff": () => r.taskDiff(p, params),
            "task.approval.read": () => r.taskApprovalRead(p, params), "run.window.read": () => r.runWindowRead(p, params),
            "release.card": () => r.releaseCard !== undefined ? r.releaseCard(p, params) : Promise.reject(Object.assign(new Error("Update Toolroll on your Mac to approve releases here."), { code: "unsupported" })),
            "agents.live": () => r.agentsLive !== undefined ? r.agentsLive(p, params) : Promise.reject(Object.assign(new Error("Fleet live view is not configured."), { code: "unsupported" })),
            "run.diff": () => r.runDiff !== undefined ? r.runDiff(p, params) : Promise.reject(Object.assign(new Error("Run diff is not configured."), { code: "unsupported" })),
            "task.result": () => r.taskResult !== undefined ? r.taskResult(p, params) : Promise.reject(Object.assign(new Error("Result evidence is not configured."), { code: "unsupported" })),
            "task.result.image": () => r.taskResultImage !== undefined ? r.taskResultImage(p, params) : Promise.reject(Object.assign(new Error("Result evidence is not configured."), { code: "unsupported" })),
            "passkey.activity": () => {
              const event = params.event;
              if (event === "background" || event === "foreground" || event === "touch")
                phoneActivity(this.store, p, new Date(this.nowMs()), event);
              return a.passkeyStatus(p);
            },
            "passkey.status": () => a.passkeyStatus(p), "passkey.lock": () => a.passkeyLock(p), "passkey.unlock": () => a.passkeyUnlock(p, params),
            "passkey.register.begin": () => a.passkeyRegisterBegin(p, params), "passkey.register.finish": () => a.passkeyRegisterFinish(p, params),
            "workflow.list": () => a.workflowList(p, params), "workflow.open": () => a.workflowOpen(p, params), "workflow.preview": () => a.workflowPreview(p, params), "workflow.confirm": () => a.workflowConfirm(p, params), "workflow.change": () => a.workflowChange(p, params), "workflow.say": () => a.workflowSay(p, params), "workflow.adjust": () => a.workflowAdjust(p, params),
            "workflow.presets": () => a.workflowPresets(p, params), "workflow.skill.read": () => a.workflowSkillRead(p, params), "workflow.skill.act": () => a.workflowSkillAct(p, params),
            "task.respond": () => a.taskRespond(p, params),
            "approval.challenge": () => a.approvalChallenge(p, params), "task.approve": () => a.taskApprove(p, params), "flow.card.read": () => a.flowCardRead(p, params), "flow.card.decide": () => a.flowCardDecide(p, params), "flow.card.choose": () => a.flowCardChoose(p, params),
            "release.approve": () => a.releaseApprove(p, params), "task.accept": () => a.taskAccept(p, params),
            "task.land": () => a.taskLand(p, params), "task.ship": () => a.taskShip(p, params),
            "task.resume": () => {
              const isPauseResume = this.work !== null
                && typeof params["run"] === "number"
                && params["runId"] === undefined
                && params["challenge"] === undefined
                && params["assertion"] === undefined
                && params["useFreshSession"] === undefined;
              if (isPauseResume || this.actions === null) return this.work!.call(p, "task.resume", params);
              return a.taskResume(p, params);
            },
            ...(a?.agents ? {
              "models.read.v1": () => a.agents!.read(p, params),
              "models.set.v1": () => a.agents!.set(p, params),
              "agents.check.v1": () => a.agents!.check(p, params),
              "agents.signin.read.v1": () => a.agents!.signIn.read(p, params),
              "agents.signin.start.v1": () => a.agents!.signIn.start(p, params),
              "agents.signin.cancel.v1": () => a.agents!.signIn.cancel(p, params),
              "agents.signin.code.v1": () => a.agents!.signIn.code(p, params),
            } : {}),
            "passkey.policy": () => a.passkeyPolicy(p, params),
            "chat.read": () => c.chatRead(p, params), "chat.send": () => c.chatSend(p, params), "chat.stop": () => c.chatStop(p, params), "chat.new": () => c.chatNew(p, params), "team.leads.v1": () => c.teamLeads!(p, params), "team.lead.create.v1": () => c.teamLeadCreate!(p, params), "chat.reorder": () => c.chatReorder(p, params), "chat.queued.remove": () => c.chatQueuedRemove(p, params), "chat.card.confirm": () => c.chatCardConfirm(p, params),
            "chat.card.dismiss": () => c.chatCardDismiss(p, params), "chat.upload.begin": () => c.attachments!.uploadBegin(p, params),
            "chat.upload.part": () => c.attachments!.uploadPart(p, params), "chat.upload.finish": () => c.attachments!.uploadFinish(p, params),
            "chat.upload.cancel": () => c.attachments!.uploadCancel(p, params), "chat.attachment.read": () => c.attachments!.attachmentRead(p, params),
          };
          const call = calls[method]
            ?? (r.canvas !== undefined && PAIRED_DEVICE_CANVAS_ROUTES.has(method) ? () => r.canvas!.call(p, method, params, gone)
              : this.roadmap !== null && (PAIRED_DEVICE_ROADMAP_READ_ROUTES.has(method) || PAIRED_DEVICE_ROADMAP_WRITE_ROUTES.has(method)) ? () => this.roadmap!.call(p, method, params)
                : this.directChat !== null && DIRECT_ROUTES.has(method) ? () => this.directChat!.call(p, method, params, peer.link.relay ?? null,
                  peer.secretCards ? () => this.peers.get(peer.key) === peer && peer.state === "authenticated" &&
                    peer.session !== null && !this.needsRekey(peer.session) : undefined, gone)
                : this.work !== null && PAIRED_DEVICE_WORK_ROUTES.has(method) ? () => this.work!.call(p, method, params, { queued: peer.queuedTasks === true })
                  : this.browser !== null && PAIRED_DEVICE_BROWSER_ROUTES.has(method) ? () => this.browser!.call(p, method, params)
                    : this.push !== null && method === "push.register.v1" ? () => this.push!.register(p, params)
                      : this.update !== null && method === "update.status.v1" ? () => this.update!.status(p)
                        : this.update !== null && method === "update.start.v1" ? () => this.update!.start(p, params)
                          : this.update !== null && method === "update.cancel.v1" ? () => this.update!.cancel(p, params)
                            : this.update !== null && method === "update.rollback.v1" ? () => this.update!.rollback(p, params) : null);
          if (call === null) {
            this.sendRpcError(peer, streamId, "route_not_allowed", "Not allowed");
            return;
          }
          result = await call();
        }
      }
      this.sendRpcResult(peer, streamId, result);
    } catch (err) {
      // A read's own refusal keeps its code (not_found, invalid_params, invalid_cursor, standing_revoked); anything
      // else is a server failure the phone shows as "Couldn't load", without the internal message.
      if (err instanceof PhoneProofRequired) {
        if (peer.phoneActs) this.sendRpcError(peer, streamId, err.live ? "phone_live_required" : "phone_session_required", err.message);
        else if (!err.live && err.legacy) this.sendRpcError(peer, streamId, err.code, err.message);
        else this.sendRpcError(peer, streamId, "update_required", "Update the iPhone app to confirm this change.");
        return;
      }
      const raw = err instanceof Error ? (err as Error & { code?: unknown }).code : undefined;
      const code = typeof raw === "string" && /^[a-z_]{1,40}$/.test(raw) ? raw : "handler_error";
      if (code === "passkey_step_up_required" && (err as Error).message.startsWith("Update the iPhone app")) {
        this.sendRpcError(peer, streamId, "update_required", (err as Error).message);
        return;
      }
      const msg = code === "handler_error" ? "Something went wrong reading that on your Mac." : (err as Error).message;
      if (!gone?.aborted) this.sendRpcError(peer, streamId, code, msg);
      if (code === "standing_revoked" && this.peers.get(peer.key) === peer) this.refuseLive(peer, this.standingOf(peer, true) ?? "account_revoked");
    }
  }

  /** device.hello's `features`: what this Mac answers beyond Gate 1 (an older Mac sends none). */
  private helloFeatures(hello: object, principal: PairedDevicePrincipal, secretCards = false, terminals?: TerminalConnection, taskRecovery = false, chatMove = false): { features: string[] } {
    const given = (hello as { features?: unknown }).features;
    const features = Array.isArray(given) ? given.filter((one): one is string => typeof one === "string" && one !== TERMINAL_FEATURE && one !== TERMINAL_SETTINGS && one !== SECRET_FEATURE && one !== SECRET_ENTRY_FEATURE && one !== SECRET_ONEPASSWORD_FEATURE && one !== TASK_RECOVERY_FEATURE) : [];
    if (taskRecovery) features.push(TASK_RECOVERY_FEATURE);
    if (this.actions) features.push("passkey.session.v1", "passkey.act.v1");
    if (this.terminals) features.push(TERMINAL_FEATURE);
    if (terminals?.offersSettings()) features.push(TERMINAL_SETTINGS);
    if (this.actions?.workflowList && !features.includes("workflows.v1")) features.push("workflows.v1");
    if (this.actions?.workflowOpen && !features.includes("workflows.v2")) features.push("workflows.v2");
    if (this.actions?.workflowChange && !features.includes("workflows.intent.v1")) features.push("workflows.intent.v1");
    if (this.actions?.workflowSay && !features.includes("workflows.say.v1")) features.push("workflows.say.v1");
    if (this.actions?.workflowAdjust && !features.includes("workflows.adjust.v1")) features.push("workflows.adjust.v1");
    if (this.actions?.workflowPresets && !features.includes("workflows.skills.v1")) features.push("workflows.skills.v1");
    if (this.actions?.agents && !features.includes("models.v1")) features.push("models.v1");
    if (this.chat !== null && !features.includes(CHAT_FEATURE)) features.push(CHAT_FEATURE);
    if (this.chat !== null && !features.includes(CHAT_CARDS_FEATURE)) features.push(CHAT_CARDS_FEATURE);
    if (this.chat !== null && !features.includes(CHAT_NEW_FEATURE)) features.push(CHAT_NEW_FEATURE);
    if (this.chat?.teamLeads !== undefined && !features.includes(TEAM_LEADS_FEATURE)) features.push(TEAM_LEADS_FEATURE);
    if (this.chat?.attachments !== undefined && !features.includes(CHAT_ATTACH_FEATURE)) features.push(CHAT_ATTACH_FEATURE);
    if (this.handlers.canvas !== undefined && !features.includes(CANVAS_FEATURE)) features.push(CANVAS_FEATURE);
    if (this.handlers.canvas !== undefined && !features.includes(CANVAS_WRITE_FEATURE)) features.push(CANVAS_WRITE_FEATURE);
    if (this.handlers.canvas !== undefined && !features.includes(CANVAS_CAPTURE_FEATURE)) features.push(CANVAS_CAPTURE_FEATURE);
    if (this.handlers.canvas !== undefined && !features.includes(CANVAS_PAGE_FEATURE)) features.push(CANVAS_PAGE_FEATURE);
    if (this.handlers.canvas !== undefined && !features.includes(CANVAS_HISTORY_FEATURE)) features.push(CANVAS_HISTORY_FEATURE);
    if (this.directChat !== null && !features.includes("chat.direct.v1")) features.push("chat.direct.v1");
    if (this.directChat !== null) features.push(QUEUE_FEATURE);
    if (chatMove) features.push("chat.direct.move.v1");
    if (secretCards) features.push(SECRET_FEATURE, SECRET_ENTRY_FEATURE, SECRET_ONEPASSWORD_FEATURE);
    if (this.directChat !== null && !features.includes("threads.live.v1")) features.push("threads.live.v1");
    if (this.work !== null && !features.includes(WORK_FEATURE)) features.push(WORK_FEATURE);
    if (this.work !== null && !features.includes(WORK_V2_FEATURE)) features.push(WORK_V2_FEATURE);
    if (this.work !== null && !features.includes("new-task.v1")) features.push("new-task.v1");
    if (this.work !== null && !features.includes("lists.v1")) features.push("lists.v1");
    if (this.handlers.decideDeck !== undefined && !features.includes(DECIDE_FEATURE)) features.push(DECIDE_FEATURE, DECIDE_LIST_FEATURE);
    if ((this.roadmap !== null || this.work !== null) && !features.includes(ROADMAP_FEATURE)) features.push(ROADMAP_FEATURE);
    if (this.browser !== null && !features.includes(BROWSER_FEATURE)) features.push(BROWSER_FEATURE);
    if (this.push !== null && !features.includes(PUSH_REGISTER_FEATURE)) features.push(PUSH_REGISTER_FEATURE);
    if (this.update !== null && this.store.isInstanceOperator(principal.accountName) && !features.includes(UPDATE_FEATURE)) features.push(UPDATE_FEATURE);
    if (this.handlers.releaseCard !== undefined && this.actions !== null && !features.includes(RELEASE_FEATURE)) features.push(RELEASE_FEATURE);
    if (this.handlers.taskResult !== undefined && this.handlers.taskResultImage !== undefined && !features.includes(RESULT_FEATURE)) features.push(RESULT_FEATURE);
    if (features.includes(RESULT_FEATURE) && process.platform === "darwin") features.push("work.result.thumbnail.v1");
    if (this.handlers.taskConversation !== undefined && !features.includes(CONVERSATION_FEATURE)) features.push(CONVERSATION_FEATURE);
    if (this.handlers.workspaceEvents !== undefined && !features.includes(WORKSPACE_EVENTS_FEATURE)) features.push(WORKSPACE_EVENTS_FEATURE);
    if (this.handlers.runWatchSubscribe !== undefined && !features.includes(WATCHES_FEATURE)) features.push(WATCHES_FEATURE);
    if (this.handlers.whatsNew && !features.includes("whats-new.v1")) features.push("whats-new.v1");
    // Always listed (possibly empty) so a phone can tell a current Mac from an older one that sends none.
    return { features };
  }

  private sendRpcResult(peer: ActivePeerConn, streamId: number, result: unknown): void {
    // The phone cancelled (or the stream was closed) while the read ran: nothing is sent or held for it.
    if (!peer.streamGuard.isOpen(streamId) || this.peers.get(peer.key) !== peer) return;
    const payload = Buffer.from(JSON.stringify({ ok: true, result }), "utf8");
    // Held until the phone has taken it all: charged to this phone's (1 MiB) and the daemon's (64 MiB) budgets.
    if (!peer.streamGuard.reserveResponse(streamId, payload.length)) {
      this.sendRpcError(peer, streamId, "memory_limit", "Too much is waiting for your phone to read. Try again in a moment.");
      return;
    }
    const pacer = new UnaryResponsePacer(streamId, payload, this.nowMs());
    peer.unaryPacers.set(streamId, pacer);
    this.pumpUnaryPacer(peer, streamId, pacer);
  }

  /** Sends what the phone's credit and pacing allow; true when pacing held the rest (the stream is queued for it). */
  private pumpUnaryPacer(peer: ActivePeerConn, streamId: number, pacer: UnaryResponsePacer): boolean {
    if (!this.accessHolds(peer, streamId)) { this.denyStream(peer, streamId); return false; }
    const gate = this.pacingGate(peer, streamId);
    const pulled = pacer.pullAvailable(this.nowMs(), gate.allow);
    if (!pulled.ok) {
      this.dropStreamState(peer, streamId);
      this.sendControl(peer, { type: FrameType.ERROR, streamId, seq: 0, payload: encodeErrorPayload(pulled.code, "Unary response exceeded 30s deadline") });
      return false;
    }
    for (const f of pulled.frames) {
      if (peer.terminalValid.has(streamId) && !this.accessHolds(peer, streamId)) { this.denyStream(peer, streamId); return false; }
      this.emit(peer, f);
    }
    if (pacer.done) {
      peer.unaryPacers.delete(streamId);
      peer.terminalValid.delete(streamId);
      peer.streamAccess.delete(streamId);
      peer.waiting = peer.waiting.filter(id => id !== streamId);
      peer.streamGuard.closeStream(streamId);
      return false;
    }
    if (!gate.held()) return false;
    this.holdForPacing(peer, streamId);
    return true;
  }

  private pumpWatchStream(peer: ActivePeerConn, streamId: number, watch: WatchEntry): boolean {
    if (!this.accessHolds(peer, streamId)) { this.denyStream(peer, streamId); return false; }
    const gate = this.pacingGate(peer, streamId);
    for (const rec of watch.buffer.drainAvailable(bytes => gate.allow(FRAME_HEADER_BYTES + bytes))) {
      this.emit(peer, { type: FrameType.CHUNK, streamId, seq: watch.seq++, payload: rec });
    }
    // An ended watch closes once everything it buffered has gone out.
    if (watch.ending && watch.buffer.length === 0 && watch.buffer.pendingCut === 0 && peer.watchStreams.get(streamId) === watch && gate.allow(FRAME_HEADER_BYTES)) {
      peer.watchStreams.delete(streamId);
      peer.streamAccess.delete(streamId);
      peer.waiting = peer.waiting.filter(id => id !== streamId);
      peer.streamGuard.closeStream(streamId);
      this.emit(peer, { type: FrameType.END, streamId, seq: watch.seq++, payload: Buffer.alloc(0) });
      return false;
    }
    if (!gate.held()) return false;
    this.holdForPacing(peer, streamId);
    return true;
  }

  /**
   * Downstream pacing (§3.7) for one pump of one stream: each data frame takes its plaintext size from the
   * connection's bucket and the hosted link's before it is encrypted. While streams wait, a stream that isn't being
   * served from the queue waits behind them (one ordered queue per connection). Direct links aren't paced.
   */
  private pacingGate(peer: ActivePeerConn, streamId: number): { allow: (bytes: number) => boolean; held: () => boolean } {
    let held = false, served = false;
    const allow = (bytes: number): boolean => {
      if (peer.bucket === null) return true;
      if (held) return false;
      const now = this.nowMs();
      // One record per turn under contention. Keep the head in place
      // when it cannot afford its first record, even for large frames.
      if (served && peer.terminals && peer.draining && peer.waiting.length > 1 && peer.waiting[0] === streamId) {
        peer.waiting.push(peer.waiting.shift()!);
        held = true;
        return false;
      }
      const queuedAhead = peer.waiting.length > 0 && !(peer.draining && peer.waiting[0] === streamId);
      if (queuedAhead || peer.bucket.available(now) < bytes || (peer.link.pacing !== undefined && peer.link.pacing.available(now) < bytes)) {
        held = true;
        return false;
      }
      served = true;
      peer.bucket.take(bytes, now);
      peer.link.pacing?.take(bytes, now);
      return true;
    };
    return { allow, held: () => held };
  }

  private holdForPacing(peer: ActivePeerConn, streamId: number): void {
    if (!peer.waiting.includes(streamId)) peer.waiting.push(streamId);
    if (peer.pacingTimer !== null || peer.bucket === null) return;
    const now = this.nowMs();
    const frame = FRAME_HEADER_BYTES + MAX_FRAME_PAYLOAD_BYTES;
    const wait = Math.max(1, peer.bucket.waitFor(frame, now), peer.link.pacing?.waitFor(frame, now) ?? 0);
    peer.pacingTimer = setTimeout(() => { peer.pacingTimer = null; this.drainPaced(peer); }, wait);
    peer.pacingTimer.unref?.();
  }

  /** Serves the streams pacing held, in order, until the buckets run dry again. A stream that stopped for want of the
   * phone's credit leaves the queue (its CREDIT pumps it again, behind whatever is queued then). */
  private drainPaced(peer: ActivePeerConn): void {
    while (peer.waiting.length > 0 && this.peers.get(peer.key) === peer) {
      const streamId = peer.waiting[0]!;
      const pacer = peer.unaryPacers.get(streamId);
      const watch = peer.watchStreams.get(streamId);
      let held = false;
      peer.draining = true;
      try {
        if (pacer !== undefined) held = this.pumpUnaryPacer(peer, streamId, pacer);
        else if (peer.terminalId === streamId) held = this.pumpTerminal(peer, streamId);
        else if (watch !== undefined) held = this.pumpWatchStream(peer, streamId, watch);
      } finally {
        peer.draining = false;
      }
      if (peer.waiting[0] !== streamId) continue; // it left the queue (finished, refused, ended)
      if (held) return; // the buckets are dry: holdForPacing armed the timer
      peer.waiting.shift();
    }
  }

  private sendRpcError(peer: ActivePeerConn, streamId: number, code: string, message: string): void {
    peer.streamAccess.delete(streamId);
    peer.terminalValid.delete(streamId);
    peer.waiting = peer.waiting.filter(id => id !== streamId);
    peer.streamGuard.closeStream(streamId);
    this.sendControl(peer, { type: FrameType.ERROR, streamId, seq: 0, payload: encodeErrorPayload(code, message) });
  }

  /** A control frame (PONG, ERROR, a pairing outcome): never paced, encrypted and sent now — after every frame already
   * encrypted, ahead of data frames pacing still holds (those aren't encrypted yet, so the order on the wire is the
   * encryption order). */
  /** Sends one frame now; false when it couldn't be handed to the link (the phone is then dropped). */
  private sendControl(peer: ActivePeerConn, frame: CompanionFrame): boolean {
    return this.emit(peer, frame);
  }

  /** Encrypts and hands one frame to the link. False when it wasn't handed over (the peer is gone, isn't reading, needs
   * a rekey, or encryption or the link's send failed): callers that commit to a delivery must undo on false. */
  private emit(peer: ActivePeerConn, frame: CompanionFrame): boolean {
    if (peer.session === null || this.peers.get(peer.key) !== peer) return false;
    // A phone that stops reading leaves what we send queued in memory: past the link's limit it is dropped, not fed.
    if (peer.link.backlog !== undefined && peer.link.backlogLimit !== undefined && peer.link.backlog() > peer.link.backlogLimit) {
      this.dropPeer(peer, "not_reading");
      return false;
    }
    if (peer.role === "device" && peer.state === "authenticated" && this.needsRekey(peer.session) && !(frame.type === FrameType.ERROR && frame.streamId === 0)) {
      this.endForRekey(peer);
      return false;
    }
    try {
      const ct = peer.session.encrypt(encodeFrame(frame), this.nowMs());
      peer.link.send(peer.connId, ct);
      return true;
    } catch {
      this.dropPeer(peer, "encrypt_failed");
      return false;
    }
  }

  /** Deadlines no inbound frame would trigger: a request half-sent past 5 s, a response the phone stopped taking past
   * 30 s, a watch whose buffered output the phone hasn't asked for in 60 s, a session that lost standing or reached
   * its lifetime, pairings that expired or finished a minute ago. */
  private ensureSweep(): void {
    if (this.sweepTimer !== null) return;
    // A timer callback that throws would take the whole process down. A sweep that fails (say, the store was closed
    // under a stopped service) fails closed: every connected phone is dropped — none stays on without its standing
    // being enforced — and the sweep stops. A phone that reconnects proves its standing again at the handshake, and
    // its activity arms the sweep again.
    this.sweepTimer = setInterval(() => {
      try {
        this.sweepDeadlines();
      } catch {
        if (this.sweepTimer !== null) clearInterval(this.sweepTimer);
        this.sweepTimer = null;
        for (const peer of [...this.peers.values()]) {
          try { this.dropPeer(peer, "unavailable"); } catch { this.cleanupPeerLocal(peer); }
        }
      }
    }, DEADLINE_SWEEP_MS);
    this.sweepTimer.unref?.();
  }

  /** One pass of the deadline sweep (the timer calls it every second; tests call it with an injected clock). */
  sweepDeadlines(): void {
    const now = this.nowMs();
    for (const p of [...this.pairings.values()]) {
      this.expireIfDue(p);
      if (p.terminalAtMs !== null && now - p.terminalAtMs > PAIRING_TERMINAL_KEEP_MS) {
        p.pairPsk.fill(0);
        this.pairings.delete(p.pairSessionId);
      }
    }
    if (this.peers.size === 0 && this.pairings.size === 0) {
      if (this.sweepTimer !== null) clearInterval(this.sweepTimer);
      this.sweepTimer = null;
      return;
    }
    for (const peer of [...this.peers.values()]) {
      if (this.peers.get(peer.key) !== peer) continue;
      // A pairing socket outlives its pairing only until it ends (or, attached and finishing, until the row's window).
      if (peer.role === "pair") {
        const pairing = this.pairings.get(peer.peerId);
        if (pairing === undefined || (TERMINAL.has(pairing.status) && pairing.status !== "paired") || (pairing.status === "paired" && peer.state !== "pair_finishing")) this.dropPeer(peer, "pairing_over");
        continue;
      }
      if (peer.state !== "authenticated" || peer.session === null) continue;
      const standing = this.standingOf(peer, true);
      if (standing !== null) { this.refuseLive(peer, standing); continue; }
      if (peer.principal) activePasskeyLease(this.store, peer.principal.deviceId, peer.principal.accountName, new Date(this.nowMs()));
      if (this.needsRekey(peer.session)) { this.endForRekey(peer); continue; }
      for (const streamId of peer.streamGuard.expireAssemblies(now)) {
        this.sendRpcError(peer, streamId, "deadline_exceeded", "The request didn't arrive in time.");
      }
      for (const [streamId, pacer] of [...peer.unaryPacers]) {
        if (pacer.isTimedOut(now)) this.pumpUnaryPacer(peer, streamId, pacer);
      }
      const terminal = peer.terminals?.stream;
      if (terminal && terminal.check() && terminal.pending && now - terminal.lastCredit > WATCH_IDLE_DEADLINE_MS && peer.terminalId !== undefined)
        this.terminalError(peer, peer.terminalId, "idle_timeout");
      for (const [streamId, watch] of [...peer.watchStreams]) {
        if (peer.streamAccess.get(streamId)?.run !== undefined && !this.accessHolds(peer, streamId)) {
          this.denyStream(peer, streamId);
          continue;
        }
        if (watch.buffer.length > 0 && now - watch.lastCreditAtMs > WATCH_IDLE_DEADLINE_MS) {
          this.dropStreamState(peer, streamId);
          this.sendControl(peer, { type: FrameType.ERROR, streamId, seq: 0, payload: encodeErrorPayload("idle_timeout", "Stopped watching: your phone stopped reading.") });
        }
      }
    }
  }

  phoneLocked(deviceId: string): void {
    this.directChat?.lock?.(deviceId);
    for (const peer of this.peers.values()) {
      if (peer.state !== "authenticated" || peer.principal?.deviceId !== deviceId) continue;
      peer.terminals?.lock();
      for (const [id, watch] of peer.watchStreams) if (watch.workspace) {
        watch.buffer.push(Buffer.from('{"k":"change","room":"passkey"}'));
        this.pumpWatchStream(peer, id, watch);
      }
    }
  }

  private dropPeer(peer: ActivePeerConn, reason: string, code?: number): void {
    if (this.peers.get(peer.key) !== peer) return; // already gone (a late callback for a replaced peer)
    this.cleanupPeerLocal(peer);
    peer.link.close(peer.connId, reason, code);
  }

  /**
   * A phone's last authenticated session closed. The app locks its approvals when it leaves, but an app that was killed
   * or crashed never sends that lock: if the phone isn't back (authenticated again) within the grace, its approvals
   * window on this Mac ends (ADR 0005). A reconnect within the grace keeps it.
   */
  private armLeaveLock(principal: PairedDevicePrincipal): void {
    const { deviceId } = principal;
    const stillHere = [...this.peers.values()].some(other => other.state === "authenticated" && other.principal?.deviceId === deviceId);
    if (stillHere) return;
    phoneActivity(this.store, principal, new Date(this.nowMs()), "disconnected", this.leaveLockGraceMs);
    this.leaveLocks.get(deviceId)?.();
    const cancel = this.schedule(() => {
      if (this.leaveLocks.get(deviceId) !== cancel) return;
      this.leaveLocks.delete(deviceId);
      if ([...this.peers.values()].some(other => other.state === "authenticated" && other.principal?.deviceId === deviceId)) return;
      try { clearPasskeyLeases(this.store, undefined, deviceId); } catch { /* the store closed: its windows went with it */ }
    }, this.leaveLockGraceMs);
    this.leaveLocks.set(deviceId, cancel);
  }

  private cleanupPeerLocal(peer: ActivePeerConn): void {
    if (this.peers.get(peer.key) !== peer) return;
    const leaving = peer.state === "authenticated" ? peer.principal?.deviceId ?? null : null;
    this.clearTimer(peer);
    if (peer.pacingTimer !== null) clearTimeout(peer.pacingTimer);
    peer.pacingTimer = null;
    for (const w of peer.watchStreams.values()) { w.unsubscribe(); w.buffer.clear(); }
    peer.terminals?.stream?.close();
    peer.terminalValid.clear();
    peer.watchStreams.clear();
    peer.unaryPacers.clear();
    peer.waiting = [];
    peer.streamGuard.releaseAll();
    peer.session?.close();
    peer.session = null;
    peer.pairProof = null;
    this.peers.delete(peer.key);
    if (leaving !== null && peer.principal) this.armLeaveLock(peer.principal);
    // The attached phone left before it was given its keys: the pairing can't be confirmed any more.
    for (const p of this.pairings.values()) {
      if (p.attachedKey !== peer.key) continue;
      if (p.status === "awaiting_confirm") {
        if (this.nowMs() > p.expiresAtMs) this.endPairing(p, "expired");
        else this.endPairing(p, "failed", "The iPhone disconnected. Pair again.");
      }
      // confirming: the confirm's recheck sees the socket gone. finishing: the phone may already hold its keys and
      // activates by hello.
      if (p.attachedKey === peer.key) p.attachedKey = null;
    }
  }
}

/** A retired phone's reason as the refusal it is given: an account-level change is `account_revoked`. */
function standingCodeOf(reason: RetiredReason): StandingCode {
  return reason === "password_changed" || reason === "access_changed" ? "account_revoked" : "device_revoked";
}

function parseRequest(payload: Buffer): { method: string; params: Record<string, unknown> } | null {
  let req: { method?: unknown; params?: unknown };
  try {
    req = JSON.parse(payload.toString("utf8")) as typeof req;
  } catch {
    return null;
  }
  if (req === null || typeof req !== "object") return null;
  const method = typeof req.method === "string" ? req.method : "";
  const params = req.params !== null && typeof req.params === "object" && !Array.isArray(req.params) ? req.params as Record<string, unknown> : {};
  return { method, params };
}
