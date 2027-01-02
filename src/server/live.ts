/**
 * GET /live: one stream per page, joined to every room the page shows.
 *
 *   room=workspace              the reader's workspace may have changed (any meaningful write, or a lapse)
 *   room=task:<id>              the task family changed; who else has it open
 *   room=flow:<id>?card=&editing=  the flow changed; who else is on it, and on which card
 *   room=chat[?task=|?project=] the reader's own lead reply, as it runs (the only room that carries content)
 *   room=team[?conversation=]   the team conversation's cursor moved
 *   room=agent:<run>            one agent on the Agents board changed, its log included (up to four per stream); while open, this person watches it (no pings)
 *   room=summary                the reader's project states (the sidebar): each change carries the snapshot; never watching or seeing
 *
 * Every room is validated before anything is looked up, and admitted with
 * the same checks and answers as the page it belongs to, before the stream
 * opens; each is re-proved on every signal and its safety-net check, and a
 * viewer who no longer passes hears `gone`. Events name their room. A page
 * that falls behind gets one `reload` and the stream ends, so its
 * EventSource reconnects (live-bus.ts).
 */
import { seesFlow } from "../flow-visible.js";
import { stepProject, stepSignal } from "../workflow-steps-live.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { boardRunOf } from "../agent-board.js";
import { agentRunFingerprint } from "../agents-board.js";
import { hasForbiddenControls } from "../decision.js";
import { createLiveRooms, KEEP_ALIVE_MS, LiveConnection, liveOrderAfter, type LiveBus, type LiveViewer } from "../live-bus.js";
import type { LiveDelta } from "../live-delta.js";
import type { LiveTaskNowWave } from "../task-live.js";
import { messageDigest, projectChatDelta, threadChatFingerprints, WorkspaceDeltaTracker, type ChatDeltaProjection, type WorkspaceWave } from "./live-deltas.js";
import { remoteAllows, reproveRemote } from "../operate-remote.js";
import { admitRemoteTerminalRequest, isRemoteTerminalRequest } from "../terminal-connection.js";
import { rowVisible } from "../project.js";
import { BUILT_IN, type LeadThreadScope } from "../store.js";
import { groupedCalls, type LeadLiveTool } from "../lead-progress.js";
import { liveWork, type LeadWorkNow } from "../lead-work.js";
import { createLiveSender, LIVE_STATUS, type LiveView } from "../live-reply.js";
import type { LiveTurn } from "./chat-projection.js";
import { TEAM_PASSWORD_REVERIFY_MS } from "../team-http.js";
import type { TeamActor, TeamResponse } from "../team-contract.js";
import type { WorkspaceRevision } from "../workspace-revision.js";
import type { EdgeContext } from "./handler-context.js";
import { handlersOf } from "./handler-registry.js";
import { respond } from "./http.js";
import { adapterPolicy } from "./route-policy.js";
import { LIVE_DEVICE_ROOMS, LiveDeviceSink, type LiveDevice, type LiveDeviceRecord } from "../live-device.js";
import { requestContext } from "./request-context.js";
import { checkUpdateResponse, type UpdateStatusRead } from "../contracts/engine-api.js";
import { updateStatus } from "../update-status.js";
import { PACKAGE_VERSION } from "../version.js";
import { updateChangeKey } from "./engine-api.js";
import type { ServerRuntime } from "./runtime.js";
import { sessionWithinLifetime, type Who } from "./session.js";
import { createAgentsLiveRooms, fileMark } from "./agents-live-room.js";
import { leadTilesFor } from "./agents-live-lead.js";
import { roadmapFingerprint } from "../roadmap-reads.js";
import { ROADMAP_GLOBAL_BOARD_ID } from "../roadmap-types.js";

/** A reader that sends this header (browser/live-supervisor.ts LIVE_FRAMES_HEADER) as `1` gets a `hello` first and named
 * `tick` frames instead of comment keep-alives. It chooses only the framing: every room's admission and proof is the same. */
export const LIVE_FRAMES_HEADER = "x-toolroll-live";
/** This server run, in each `hello`: a page that sees it change knows the server restarted. */
const INCARNATION = randomBytes(9).toString("hex");
/** A stream's name for its own page's probe: server-minted, 24 hex, bound to the browser session that opened it. */
const CONN_NAME = /^[0-9a-f]{24}$/;
/** A probe's number: the page counts its pings; the pong repeats it. */
const PING_NUMBER = /^(0|[1-9][0-9]{0,8})$/;
/** Probes a browser session may send per window, across its tabs, and probes all sessions together may send: checked
 * before any room proves its viewer, so a flood of pings never becomes a flood of proofs. A page refused here waits for
 * its stream's own tick instead (browser/live-supervisor.ts). */
export const PING_BUDGET = { perSession: 6, global: 120, windowMs: 10_000 } as const;

/** Fixed-window counts per session and overall, in memory (a restart forgets them; a ping writes nothing). */
export class PingBudget {
  private readonly sessions = new Map<string, { start: number; count: number }>();
  private global = { start: 0, count: 0 };
  constructor(private readonly limits: { perSession: number; global: number; windowMs: number } = PING_BUDGET) {}
  /** Spend one ping for this session now, or hear how long to wait. */
  take(session: string, now: number): { ok: true } | { ok: false; retryAfterMs: number } {
    const { perSession, global, windowMs } = this.limits;
    if (now - this.global.start >= windowMs) this.global = { start: now, count: 0 };
    let mine = this.sessions.get(session);
    if (mine === undefined || now - mine.start >= windowMs) {
      // Forget sessions whose window has passed, so the map holds only recent pingers.
      if (this.sessions.size >= 4_096) for (const [key, one] of this.sessions) if (now - one.start >= windowMs) this.sessions.delete(key);
      mine = { start: now, count: 0 };
      this.sessions.set(session, mine);
    }
    if (mine.count >= perSession) return { ok: false, retryAfterMs: mine.start + windowMs - now };
    if (this.global.count >= global) return { ok: false, retryAfterMs: this.global.start + windowMs - now };
    mine.count += 1;
    this.global.count += 1;
    return { ok: true };
  }
}

/** A page asks for a few rooms at once: its workspace, what it shows, its conversation. */
const LIVE_ROOMS_PER_PAGE = 6;
const ROOM_NAME = /^(workspace|task|flow|steps|chat|team|agent|summary|agents-live|direct-chat|roadmap|update)(?::([^?]{1,400}))?(?:\?([^#]{0,600}))?$/;
/** At most one workspace nudge a second: a burst of writes is one re-read, the first heard at once. */
const WORKSPACE_SETTLE_MS = 1_000;
/** How often a watched agent room looks at its run's log files: a log that grows with no database write is heard
 * within this (plus the stream's own delivery), by every surface that joined the room. Only rooms with viewers look. */
const AGENT_LOOK_MS = 1_000;
/** Agent rooms one stream may hold, within LIVE_ROOMS_PER_PAGE: a terminal's pinned panels, a phone's Running runs. */
const AGENT_ROOMS_PER_STREAM = 4;
/** How often an operator's stream re-reads the update status for `update.changed` (a change goes within this). */
const UPDATE_POLL_MS = 2_000;
/** A running reply's preview: at most one snapshot every 80 ms; the last one always goes out. */
const TURN_SETTLE_MS = 80;
/** A summary room's `change`: the snapshot (`at`, as ever) and every project's Needs-you count (`needsYou`). */
function summaryFrame(fingerprint: string | null): Record<string, unknown> {
  const cut = fingerprint?.indexOf("\n") ?? -1;
  if (fingerprint === null || cut < 0) return { at: fingerprint };
  const count = Number(fingerprint.slice(cut + 1));
  return { at: fingerprint.slice(0, cut), ...(Number.isInteger(count) && count >= 0 ? { needsYou: count } : {}) };
}

/** What the chat room says about a running reply (docs/plans/responsive-chat.md §3.4): the tools per step (fixed
 * copy), one status line, the phase, and the partial text already settled, checked and shaped on the server. Raw
 * model text never leaves the server. */
export type ChatSnapshot = { turn?: number; stepStartedAt?: number; automatic?: true; steps: { tools: string[]; toolCalls: LeadLiveTool[] }[]; phase: LiveView["phase"]; status: string; text: string; done: boolean; ok: boolean;
  /** The same rows every surface draws (lead-work.ts), and when the turn began. Older apps read `steps` and `status`. */
  work?: LeadWorkNow; startedAt?: number };
export function chatSnapshot(turn: LiveTurn): ChatSnapshot {
  const view: LiveView = turn.reply?.view() ?? { phase: "working", status: LIVE_STATUS.thinking };
  const liveWorkNow = turn.work?.live();
  const writingNow = view.phase === "writing" && (liveWorkNow === undefined || liveWorkNow.now === null);
  const phase: LiveView["phase"] = view.phase === "writing" && !writingNow ? "working" : view.phase;
  const text = writingNow ? view.text : "";
  const steps = groupedCalls(turn.reply?.tools() ?? []).map(calls => ({ tools: calls.map(call => call.label), toolCalls: calls }));
  const stepStartedAt = turn.stepAt?.at(-1) ?? turn.startedAt;
  let status = turn.reply?.status() ?? LIVE_STATUS.thinking;
  // Silence tells us only that the provider hasn't sent the next answer.
  // Name the step, and refer to a read only if the preceding step completed one.
  if (status === LIVE_STATUS.thinking && steps.length) {
    const read = steps.at(-2)?.toolCalls.some(call => call.state === "succeeded" && call.label.startsWith("Reading "));
    status = read ? "Thinking about what it read" : "Waiting for a reply";
    if (steps.length > 1) status += ` · Step ${steps.length}`;
  }
  if (turn.automatic) status = `Automatic update · ${status}`;
  return { ...(turn.turn === undefined ? {} : { turn: turn.turn }), ...(stepStartedAt === undefined ? {} : { stepStartedAt }),
    ...(turn.automatic ? { automatic: true as const } : {}), steps, phase, status: turn.done ? "" : status, text, done: turn.done, ok: turn.ok,
    ...(turn.work === undefined ? {} : { work: liveWork(turn.work, text, turn.done) }),
    ...(turn.startedAt === undefined ? {} : { startedAt: turn.startedAt }) };
}

export type LiveRoom =
  | { kind: "workspace" }
  | { kind: "summary" }
  | { kind: "task"; task: string }
  | { kind: "steps"; card: number }
  | { kind: "flow"; flow: number; card: number | null; editing: boolean }
  | { kind: "chat"; task: string | null; project: string | null }
  | { kind: "team"; conversation: string | null }
  | { kind: "agent"; run: number }
  /** The Agents view's Live grid (agents-live-room.ts): per viewer, watching only. */
  | { kind: "agents-live" }
  | { kind: "direct-chat"; threadId: string }
  | { kind: "roadmap"; boardId: string }
  | { kind: "update" };

/** A room's name, read strictly: anything else is not a room. */
function parseLiveRoom(name: string): LiveRoom | null {
  const match = ROOM_NAME.exec(name);
  if (match === null) return null;
  const [, kind, id, query] = match;
  let key: string | null = null;
  try { key = id === undefined ? null : decodeURIComponent(id); } catch { return null; }
  const params = new URLSearchParams(query ?? "");
  const only = (...allowed: string[]): boolean => [...params.keys()].every(one => allowed.includes(one)) && allowed.every(one => params.getAll(one).length <= 1);
  switch (kind) {
    case "workspace": return key === null && query === undefined ? { kind } : null;
    case "summary": return key === null && query === undefined ? { kind } : null;
    case "agents-live": return key === null && query === undefined ? { kind } : null;
    case "task": return key !== null && key !== "" && query === undefined ? { kind, task: key } : null;
    case "steps": return key && /^[1-9][0-9]{0,9}$/.test(key) && query === undefined ? { kind, card: Number(key) } : null;
    case "flow": {
      const flow = Number(key), card = params.get("card");
      if (key === null || !/^[1-9][0-9]{0,9}$/.test(key) || !only("card", "editing") || (card !== null && !/^[1-9][0-9]{0,9}$/.test(card))) return null;
      return { kind, flow, card: card === null ? null : Number(card), editing: params.get("editing") === "1" };
    }
    case "chat":
      if (key !== null || !only("task", "project") || (params.has("task") && params.has("project"))) return null;
      return { kind, task: params.get("task") || null, project: params.get("project") || null };
    case "team":
      if (key !== null || !only("conversation")) return null;
      return { kind, conversation: params.get("conversation") || null };
    case "agent":
      return key !== null && /^[1-9][0-9]{0,9}$/.test(key) && query === undefined ? { kind, run: Number(key) } : null;
    case "direct-chat":
      return key !== null && /^[0-9a-f]{32}$/.test(key) && query === undefined ? { kind, threadId: key } : null;
    case "roadmap":
      if (query !== undefined) return null;
      if (key === null) return { kind, boardId: ROADMAP_GLOBAL_BOARD_ID };
      return /^(?:[A-Za-z0-9_-]{1,64}|proj:[0-9a-f]{16})$/.test(key) ? { kind, boardId: key } : null;
    case "update":
      return key === null && query === undefined ? { kind } : null;
  }
  return null;
}

type Viewer = LiveViewer;
type WorkspaceViewer = LiveViewer & {
  /** Distinct per credential kind/token so cookie vs remote-token streams for the same account never share cached access. */
  scopeId: string;
  seesRepo: (repo: string | null) => boolean;
  localOwner: boolean;
  scopeTag: () => string | null;
  lastScope: string | null;
  skipped?: number;
};
type FlowRoomViewer = LiveViewer & { card: number | null; editing: boolean };
type ChatTurnAnchor = { cursor: number; version: string | null; sessionId: number; threadId: number | null };
type ChatViewer = LiveViewer & { repos: readonly string[]; scope: LeadThreadScope; valid: (thread?: number) => boolean; detach: (() => void) | null; leave: () => void;
  /** The last order this viewer's snapshots were stamped with (live-bus.ts liveOrderAfter): its own, never shared. */
  order: number;
  /** Monotonic sequence cursor shared per (approver, ceilingDigest, scope) so reconnect/handover never restarts at 1. */
  cursor: number;
  cursorKey: string;
  threadId: number | null;
  lastThreadFp: string | null;
  lastReadMarkFp: string | null;
  messageDigests: Map<number, string> | null;
  readDelta: (threadId: number, includeTimeline?: boolean) => ChatDeltaProjection | null };

/** The same session, still signed in, from the cookie and the account (never this request's context): a live room's and
 * a live terminal's re-proof. Null when it was signed out, ended elsewhere, revoked, rotated or re-roled. */
export function rereadBrowser(runtime: Pick<ServerRuntime, "identify" | "sessions" | "store" | "clock">, request: IncomingMessage, who: Who & { via: "cookie" }): (Who & { via: "cookie" }) | null {
  const again = runtime.identify(request, false);
  if (again?.via !== "cookie" || again.name !== who.name || again.session !== who.session) return null;
  // The in-memory session may still exist after another process ends the saved session.
  const hash = runtime.sessions.hashOf(again.session);
  const saved = hash === null ? null : runtime.store.webSession(hash), account = runtime.store.accountOf(again.name);
  if (saved === null || !sessionWithinLifetime(saved, runtime.clock().getTime()) || saved.account !== who.name || saved.csrf !== who.session.csrf
    || saved.authority !== who.authority || saved.localGeneration !== who.session.localGeneration
    || account === null || account.revokedAt !== null || account.generation !== again.session.generation
    || saved.generation !== account.generation || saved.role !== account.role || again.role !== account.role) return null;
  return again;
}

const json = (response: ServerResponse, status: number, value: unknown): void => respond(response, status, "application/json", JSON.stringify(value));

export function createLiveHandlers(runtime: ServerRuntime, live: { bus: LiveBus; workspaceRevision: WorkspaceRevision; chatProjectOf: (projects: string[]) => string | null | undefined;
  /** One account's sidebar snapshot for one scope, then a newline and its Needs-you count (serve.ts projectSummaryFor);
   * null: gone, or the scope moved. */
  projectSummaryFor: (account: string, scope: string, signal: AbortSignal) => Promise<string | null> | string | null;
  /** What one account may see now (serve.ts projectScopeFor); null: no such account. */
  projectScopeFor: (account: string) => string | null }) {
  const { store, identify, liveCeiling, familyOf, taskRooms, flowRooms, clock, leadPrincipal, chatScopeOf, liveTurns, team, visible } = runtime;
  /** Resolve an admitted task-chat room's family root without rebuilding the full task page projection. */
  const taskScopeRoot = (taskId: string | null): string | null => {
    if (taskId === null || taskId.length === 0 || taskId.length > 64 || hasForbiddenControls(taskId)) return null;
    const family = familyOf(taskId);
    return family === null || family.problem !== null ? null : family.root.id;
  };

  // The reader's workspace: one shared room whose delta wave is computed ONCE per tick and filtered per viewer right
  // before delivery (after `viewer.valid()` succeeds), so no viewer ever receives a delta outside their live access.
  const deltaTracker = new WorkspaceDeltaTracker(store);
  let lastReadClockMs: number | null = null;
  let lastWorkspaceClockMs: number | null = null;
  const splitWorkspaceFp = (raw: string | null): { rev: string | null; exp: string } => {
    if (raw === null) return { rev: null, exp: "" };
    const cut = raw.lastIndexOf(":");
    return cut <= 0 ? { rev: raw, exp: "" } : { rev: raw.slice(0, cut), exp: raw.slice(cut + 1) };
  };
  const workspaceRooms = createLiveRooms<"workspace", WorkspaceViewer, { wave: WorkspaceWave; scopes: Map<string, string | null>; access: Map<string, boolean> }>(
    () => {
      const now = clock();
      lastReadClockMs = now.getTime();
      return `${live.workspaceRevision.current()}:${live.workspaceRevision.expiresAt(now)}`;
    },
    null,
    {
      bus: live.bus,
      minIntervalMs: WORKSPACE_SETTLE_MS,
      onEmpty: () => {
        deltaTracker.reset();
        lastReadClockMs = null;
        lastWorkspaceClockMs = null;
      },
      prepareWave: ({ fingerprint, previous, revision }) => {
        const nowMs = lastReadClockMs ?? clock().getTime();
        const now = new Date(nowMs);
        const prevNowMs = lastWorkspaceClockMs;
        lastWorkspaceClockMs = nowMs;
        const prev = splitWorkspaceFp(previous);
        const next = splitWorkspaceFp(fingerprint);
        const prevExp = prev.exp === "" ? NaN : Number(prev.exp);
        // N5: a crossed expiry boundary requires recovery even when a write also advanced the revision.
        // An inclusive validator boundary already at equality when `previous` was read (e.g. runner liveness)
        // only crosses once the clock moves strictly past it; any future boundary crosses at `nowMs >= prevExp`.
        const boundaryCrossed = Number.isFinite(prevExp) && (
          prevNowMs !== null && prevNowMs >= prevExp
            ? (nowMs > prevExp || nowMs < prevNowMs)
            : (nowMs >= prevExp || (prevNowMs !== null && nowMs < prevNowMs))
        );
        const expiryCrossed = (prev.rev !== null && prev.rev === next.rev && prev.exp !== next.exp) || boundaryCrossed;
        return { wave: deltaTracker.advance(revision ?? next.rev, expiryCrossed, now), scopes: new Map(), access: new Map() };
      },
      viewerFrame: ({ viewer, fingerprint, previous, revision, cursor, initial, wave }) => {
        // Skipped receipts must not leave a gap in this stream's delta cursor.
        cursor -= viewer.skipped ?? 0;
        const prev = splitWorkspaceFp(previous);
        const next = splitWorkspaceFp(fingerprint);
        const at = !initial && prev.rev !== null && prev.rev === next.rev && prev.exp !== next.exp
          ? `${next.rev}:e${cursor}` : next.rev;
        if (initial) {
          const initMs = lastReadClockMs ?? clock().getTime();
          deltaTracker.ensureBaseline(next.rev ?? revision, new Date(initMs));
          if (lastWorkspaceClockMs === null) lastWorkspaceClockMs = initMs;
          viewer.lastScope = viewer.scopeTag();
          return { at, cursor, revision: next.rev ?? revision };
        }
        // Re-check whether this viewer's project grants or console ceiling moved since the last delivery (even if
        // `projects_json` changed without rotating the session): if so, emit `resync` with zero delta data.
        const scopeCacheKey = `${viewer.name}\u0000${viewer.scopeId}`;
        const currentScope = wave !== undefined && wave.scopes.has(scopeCacheKey)
          ? wave.scopes.get(scopeCacheKey)!
          : (() => { const tag = viewer.scopeTag(); wave?.scopes.set(scopeCacheKey, tag); return tag; })();
        if (currentScope !== viewer.lastScope) {
          viewer.lastScope = currentScope;
          return { at, cursor, revision, delta: { kind: "resync" } satisfies LiveDelta };
        }
        const shared = wave?.wave;
        if (shared === undefined || shared.kind === "resync") {
          return { at, cursor, revision, delta: { kind: "resync" } satisfies LiveDelta };
        }
        if (shared.kind === "noop") {
          if (shared.readers && !shared.readers.has(viewer.name)) {
            viewer.skipped = (viewer.skipped ?? 0) + 1;
            return null;
          }
          return { at, cursor, revision, delta: { kind: "noop" } satisfies LiveDelta };
        }
        const canSee = (repo: string | null): boolean => {
          const repoKey = repo === null ? "\u0001null" : repo;
          const cacheKey = `${viewer.name}\u0000${viewer.scopeId}\u0000${repoKey}`;
          const cached = wave?.access.get(cacheKey);
          if (cached !== undefined) return cached;
          const allowed = viewer.seesRepo(repo);
          wave?.access.set(cacheKey, allowed);
          return allowed;
        };
        if (shared.kind === "task-state") {
          const allowed = shared.tasks.filter(task => canSee(task.repo));
          const delta: LiveDelta = allowed.length === 0 ? { kind: "noop" } : { kind: "task-state", tasks: allowed };
          return { at, cursor, revision, delta, ...(allowed.length === 1 ? { entityId: allowed[0]!.rootId } : {}) };
        }
        // shared.kind === "task-now" (crew/home.agents use non-local runActivityOf; TaskView gets localOwner from task:<root>).
        // N1: re-prove exact backend, task_ref, external_id, repo and open run right at delivery before checking viewer scope.
        const runProof = store.handle.prepare(
          "SELECT r.outcome, r.task_ref, tr.backend, tr.external_id, tr.repo FROM run r JOIN task_ref tr ON tr.id = r.task_ref WHERE r.id = ?",
        ).get(shared.runId) as { outcome: string | null; task_ref: number; backend: string; external_id: string; repo: string | null } | undefined;
        if (
          runProof === undefined || runProof.outcome !== null
          || runProof.task_ref !== shared.taskRef || runProof.backend !== BUILT_IN || runProof.backend !== shared.backend
          || runProof.external_id !== shared.taskId || runProof.repo !== shared.repo
        ) {
          return { at, cursor, revision, delta: { kind: "resync" } satisfies LiveDelta };
        }
        if (!canSee(runProof.repo)) {
          return { at, cursor, revision, delta: { kind: "noop" } satisfies LiveDelta };
        }
        try {
          const activity = shared.activityFor(false);
          return { at, cursor, revision, entityId: shared.rootId, delta: { kind: "task-now", taskId: shared.taskId, rootId: shared.rootId, runId: shared.runId, activity } satisfies LiveDelta };
        } catch {
          return { at, cursor, revision, delta: { kind: "resync" } satisfies LiveDelta };
        }
      },
    },
  );
  // The reader's project states, per account AND scope: the fingerprint IS the snapshot, so each `change` carries it
  // (`at`). Every delivery re-proves the viewer's scope, so a snapshot read for a wider scope (a cached one, a held
  // one, one a newcomer would be handed on joining) never reaches a narrowed reader: it hears `gone` instead. Reads
  // settle: a burst of writes is one read, while every signal still re-proves at once.
  const summaryKey = (account: string, scope: string) => JSON.stringify([account, scope]);
  // The fingerprint is the snapshot and, after a newline (JSON never holds a raw one), every project's Needs-you count:
  // the frame carries them apart (`at`, `needsYou`), so a page keeps its badge current without reading a list again.
  const summaryRooms = createLiveRooms<string, Viewer>({ read: async (key, signal) => {
    const [account, scope] = JSON.parse(key) as [string, string];
    return live.projectSummaryFor(account, scope, signal);
  } }, null, { bus: live.bus, readSettleMs: WORKSPACE_SETTLE_MS, skipReceipts: store, frame: summaryFrame });
  // A team audience is per actor (and per token): its key carries who reads, the room keeps how to read as them.
  const teamActors = new Map<string, TeamActor>();
  const teamRooms = createLiveRooms<string, Viewer>(key => {
    const actor = teamActors.get(key);
    const cursor = actor === undefined ? null : team.cursor(actor, (JSON.parse(key) as [string, number, string, string])[3] || undefined);
    return cursor === null ? null : String(cursor);
  }, null, { bus: live.bus });
  const chatViewers = new Set<ChatViewer>();
  /** Monotonic chat delta cursor per (account, ceilingDigest, scope) so handover/reconnect never restarts at 1. */
  const chatCursors = new Map<string, number>();
  const chatCursorKey = (account: string, ceilingDigest: string, scope: LeadThreadScope): string =>
    JSON.stringify([account, ceilingDigest, scope.kind, scope.kind === "lead" ? "" : scope.key]);
  // One agent's open view (Agents board): what it shows, keyed by the exact run. A run's log is a file the worker
  // appends to without a database write, so the room also looks at its main and helper logs (identity and size, through
  // the checked opener; a missing file is just that) every AGENT_LOOK_MS while someone watches. The marks go into the
  // fingerprint only as a digest: a page hears that the run moved, never a size or a file identity.
  const agentRooms = createLiveRooms<number, Viewer>(run => {
    const row = agentRunFingerprint(store, run);
    if (row === null) return null;
    const logs = createHash("sha256").update(`${fileMark(runtime.evidenceRoot, `${run}.jsonl`)}\n${fileMark(runtime.evidenceRoot, `${run}.sub.jsonl`)}`).digest("hex").slice(0, 16);
    return `${row}|${logs}`;
  }, null, { bus: live.bus, safetyNetMs: AGENT_LOOK_MS });
  const stepRooms = createLiveRooms<number, Viewer>(id => {
    const card = store.getFlowCard(id);
    return card && stepSignal(store, clock(), card.createdBy, id);
  }, null, { bus: live.bus, safetyNetMs: 0, skipReceipts: store });
  const directChatRooms = createLiveRooms<string, Viewer>(threadId => {
    const row = store.handle.prepare(`
      SELECT th.updated_at AS updated_at,
             (SELECT version FROM turbo_project WHERE repo=th.repo) AS turbo_version,
             (SELECT MAX(id) FROM turbo_step WHERE thread_id=th.id) AS turbo_last,
             (SELECT COUNT(*) FROM turbo_step WHERE thread_id=th.id AND state='pending') AS turbo_waiting,
             (SELECT status || ':' || byte_offset || ':' || length(assistant_text) || ':' || COALESCE(length(usage_json), 0) FROM direct_chat_turn WHERE thread_id = th.id ORDER BY seq DESC LIMIT 1) AS turn_fp,
             (SELECT COUNT(*) FROM direct_chat_tool tl JOIN direct_chat_turn tn ON tn.id = tl.turn_id WHERE tn.thread_id = th.id) AS tools_count
      FROM direct_chat_thread th WHERE th.id = ? AND th.archived_at IS NULL
    `).get(threadId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return `${row["turbo_version"]}:${row["turbo_last"]}:${row["turbo_waiting"]}:${String(row["updated_at"] ?? "")}:${String(row["turn_fp"] ?? "")}:${String(row["tools_count"] ?? 0)}`;
  }, null, { bus: live.bus, minIntervalMs: TURN_SETTLE_MS });
  // The Live grid: one room per viewer and scope, watching only (no lease, no seen mark).
  // Each Live page's own lead tiles, read as its viewer's saved session now (a page's room key carries the page).
  const liveLeads = new Map<string, () => unknown>();
  const liveTokenProjects = new Map<string, readonly string[] | null>();
  // A paired phone's lead conversation (deviceStream): keyed by account and thread, read as the phone's chat watch reads it.
  const deviceChats = new Map<string, () => string | null>();
  const deviceThreadRooms = createLiveRooms<string, Viewer>(key => deviceChats.get(key)?.() ?? null, null,
    { bus: live.bus, readSettleMs: 250, minIntervalMs: 400, onEmpty: key => { deviceChats.delete(key as string); } });
  const deviceChatRooms = createLiveRooms<string, Viewer>(key => deviceChats.get(key)?.() ?? null, null,
    { bus: live.bus, onEmpty: key => { deviceChats.delete(key as string); } });
  const agentsLive = createAgentsLiveRooms<Viewer>({ store, bus: live.bus, evidenceRoot: runtime.evidenceRoot, localRunner: runtime.options.localRunner, clock, visible,
    leads: key => liveLeads.get(key)?.() ?? null,
    tokenProjects: key => liveTokenProjects.get(key) ?? null,
    forget: key => { liveLeads.delete(key); liveTokenProjects.delete(key); } });
  // Roadmap board rooms: keyed per viewer, scope, token projects, and boardId so restricted viewers never share
  // cached fingerprints or learn about mutations in repositories outside their access.
  const roadmapScopes = new Map<string, { boardId: string; repos: readonly string[] | null; includeUnscoped: boolean }>();
  const roadmapRooms = createLiveRooms<string, Viewer>(key => {
    const scope = roadmapScopes.get(key);
    if (scope === undefined) return null;
    return roadmapFingerprint(store, { repos: scope.repos, includeUnscoped: scope.includeUnscoped }, scope.boardId);
  }, null, { bus: live.bus, minIntervalMs: 250, onEmpty: key => { roadmapScopes.delete(key as string); } });

  /** Each open frames stream a browser session opened, keyed by that session's hash AND the stream's server-minted name:
   * a probe (GET /live/ping) looks up only under its own session, so another session's stream and a stream that never
   * existed are the same miss. The entry goes when the connection ends, however it ends. */
  const conns = new Map<string, { connection: LiveConnection; name: string; generation: number; lastPing: number }>();
  const connKey = (sessionHash: string, conn: string): string => `${sessionHash}\u0000${conn}`;
  const pingBudget = new PingBudget();

  // Toolroll's own update (docs/update-experience.md section A): an instance operator's stream hears `update.changed`
  // carrying the status GET /engine/update reads, once on opening and then whenever what a person sees changes. One read
  // per poll serves every stream; nothing runs while no operator watches.
  type UpdateWatcher = { connection: LiveConnection; valid: () => boolean; deviceRoom?: string; leave?: () => void };
  const updateWatchers = new Set<UpdateWatcher>();
  let updateTimer: NodeJS.Timeout | null = null;
  let updateKey: string | null = null;
  const updateNow = (): UpdateStatusRead | null => {
    try {
      const file = store.databaseFile();
      if (file === null || file === "" || file === ":memory:") return null;
      return updateStatus({ stateDir: dirname(file), current: runtime.options.updates?.current ?? PACKAGE_VERSION, now: clock(),
        liveAgents: () => Number(store.handle.prepare("SELECT count(*) AS n FROM run WHERE outcome IS NULL").get()?.["n"] ?? 0) });
    } catch { return null; }
  };
  const sendUpdate = (watcher: UpdateWatcher, status: UpdateStatusRead): void => {
    if (!watcher.connection.open) return;
    if (watcher.deviceRoom !== undefined) {
      watcher.connection.send(watcher.deviceRoom, "change", { status: checkUpdateResponse("updateStatus", status) });
    } else {
      watcher.connection.stream.send("update.changed", checkUpdateResponse("updateChanged", { event: "update.changed" as const, status }));
    }
  };
  const checkUpdateWatcher = (watcher: UpdateWatcher): boolean => {
    let valid = false;
    try { valid = watcher.connection.open && watcher.valid(); } catch { /* a failed proof stops this watch */ }
    if (!valid) {
      if (watcher.deviceRoom !== undefined && watcher.connection.open) {
        watcher.connection.send(watcher.deviceRoom, "gone");
        watcher.connection.refuse(() => watcher.leave?.());
      } else {
        updateWatchers.delete(watcher);
      }
    }
    return valid;
  };
  const pollUpdate = (): void => {
    for (const watcher of [...updateWatchers]) checkUpdateWatcher(watcher);
    if (updateWatchers.size === 0) { if (updateTimer !== null) clearInterval(updateTimer); updateTimer = null; updateKey = null; return; }
    const status = updateNow();
    if (status === null) return;
    const key = updateChangeKey(status);
    if (key === updateKey) return;
    updateKey = key;
    for (const watcher of updateWatchers) sendUpdate(watcher, status);
  };
  const watchUpdate = (connection: LiveConnection, valid: () => boolean, deviceRoom?: string): void => {
    const watcher: UpdateWatcher = deviceRoom === undefined ? { connection, valid } : { connection, valid, deviceRoom };
    updateWatchers.add(watcher);
    if (deviceRoom !== undefined) {
      const unprove = connection.onKeepAlive(() => { checkUpdateWatcher(watcher); });
      const unregister = connection.onClose(() => { updateWatchers.delete(watcher); unprove(); });
      watcher.leave = () => {
        updateWatchers.delete(watcher);
        unregister();
        unprove();
      };
    } else {
      connection.onEnd(() => { updateWatchers.delete(watcher); });
    }
    const status = updateNow();
    if (status !== null) sendUpdate(watcher, status);
    if (updateTimer === null) {
      updateKey = status === null ? null : updateChangeKey(status);
      updateTimer = setInterval(pollUpdate, UPDATE_POLL_MS);
      updateTimer.unref();
    }
  };

  const readBrowser = (request: IncomingMessage, who: Who & { via: "cookie" }) => rereadBrowser(runtime, request, who);
  const sameBrowser = (request: IncomingMessage, who: Who & { via: "cookie" }) => () => readBrowser(request, who) !== null;

  function admitted(viewer: ChatViewer, thread?: number): boolean {
    let valid = false;
    try { valid = viewer.valid(thread); } catch { /* Failed proof stops this room. */ }
    if (!valid) { viewer.connection.send(viewer.room, "gone"); viewer.connection.refuse(() => viewer.leave()); }
    return valid;
  }

  /** A running reply for one viewer's thread: snapshots while it runs, then the last one. Every snapshot goes through
   * one serialized sender (live-reply.ts): one in flight, the newest waiting, standing re-proved before each, and the
   * last one only after the sender has closed, so no preview lands after it. */
  function follow(viewer: ChatViewer, thread: number, initialAnchor?: ChatTurnAnchor): void {
    if (!admitted(viewer, thread)) return;
    const turn = liveTurns.get(thread);
    if (turn === undefined || turn.done || viewer.detach !== null) return;
    // The running reply's first snapshot is this room's first word: a new stream's `synced` waits for it.
    const firstWritten = viewer.connection.holdSynced();
    let pendingAnchor = initialAnchor;
    // Each snapshot carries the order of the moment it was taken (live-bus.ts liveOrderAfter), not of its sending.
    type Taken = { snapshot: ChatSnapshot; order: number };
    const take = (): Taken => ({ snapshot: chatSnapshot(turn), order: viewer.order = liveOrderAfter(viewer.order) });
    const send = (taken: Taken): void => {
      const payload = pendingAnchor === undefined ? taken.snapshot : { ...taken.snapshot, ...pendingAnchor };
      pendingAnchor = undefined;
      viewer.connection.send(viewer.room, "turn", payload, taken.order);
      firstWritten();
    };
    const sender = createLiveSender<Taken>({ send, standing: () => admitted(viewer, thread), spacingMs: TURN_SETTLE_MS });
    const listener = (): void => {
      if (!turn.done) { sender.offer(take()); return; }
      stop();
      const last = take();
      void sender.close().then(() => { if (admitted(viewer, thread)) send(last); firstWritten(); });
    };
    const stop = (): void => { turn.listeners.delete(listener); viewer.detach = null; void sender.close(); firstWritten(); };
    turn.listeners.add(listener);
    viewer.detach = stop;
    sender.offer(take());
  }

  /** A reply starts on a thread: whoever has that conversation open follows it. */
  function turnStarted(thread: number): void {
    for (const viewer of chatViewers) {
      if (admitted(viewer) && store.liveLeadThreadFor(viewer.name, viewer.scope)?.id === thread) follow(viewer, thread);
    }
  }

  /** The actor a team stream reads as, and how it is proved again while open. */
  function teamActorOf(request: IncomingMessage, who: Who): { actor: TeamActor; key: string; valid: () => boolean } | null {
    const account = store.accountOf(who.name);
    if (account === null || account.revokedAt !== null) return null;
    if (who.via === "cookie") {
      const actor = { name: who.name, generation: who.session.generation };
      return { actor, key: "", valid: sameBrowser(request, who) };
    }
    const principal = who.principal;
    if (principal !== undefined) {
      // An API token is re-proved against the store every time: unrevoked, unexpired, inside its project limit.
      const actor: TeamActor = { name: principal.account, generation: principal.generation, principal };
      return { actor, key: principal.tokenId, valid: () => {
        const again = reproveRemote(store, principal, clock());
        if (!again.ok) return false;
        actor.principal = { ...principal, scope: again.scope };
        return true;
      } };
    }
    // A password bearer is proved again once TEAM_PASSWORD_REVERIFY_MS has passed since it last was.
    const actor = { name: who.name, generation: who.generation };
    let provedAt = clock().getTime();
    return { actor, key: "password", valid: () => {
      const current = store.accountOf(actor.name);
      if (!current || current.revokedAt !== null || current.generation !== actor.generation) return false;
      const now = clock().getTime();
      if (now - provedAt < TEAM_PASSWORD_REVERIFY_MS) return true;
      const again = identify(request, false);
      if (again?.via !== "bearer" || again.name !== actor.name || again.generation !== actor.generation) return false;
      provedAt = now;
      return true;
    } };
  }

  async function liveStream(ctx: EdgeContext): Promise<void> {
    const { url, who, request, response } = ctx;
    if (who === null) return json(response, 401, { error: "session" });
    if (!adapterPolicy({ caller: who.via, capability: who.via === "bearer" && who.principal !== undefined ? who.principal.scope : who.role === "approver" ? "act" : "read" }).ok) return json(response, 403, { error: "session" });
    const names = url.searchParams.getAll("room");
    if ([...url.searchParams.keys()].some(key => key !== "room") || names.length === 0 || names.length > LIVE_ROOMS_PER_PAGE || new Set(names).size !== names.length) return json(response, 400, { error: "room" });
    const rooms = names.map(name => ({ name, room: parseLiveRoom(name) }));
    if (rooms.some(one => one.room === null || one.room.kind === "update") || rooms.filter(one => one.room?.kind === "agent").length > AGENT_ROOMS_PER_STREAM || rooms.filter(one => one.room?.kind === "workspace").length > 1 || rooms.filter(one => one.room?.kind === "chat").length > 1 || rooms.filter(one => one.room?.kind === "team").length > 1 || rooms.filter(one => one.room?.kind === "summary").length > 1 || rooms.filter(one => one.room?.kind === "agents-live").length > 1 || rooms.filter(one => one.room?.kind === "roadmap").length > 1) return json(response, 400, { error: "room" });

    // Admit every room before the stream opens, with the answers each page's own stream gave.
    const remoteTerminal = who.via === "bearer" && who.principal !== undefined && isRemoteTerminalRequest(request);
    const remotePrincipal = remoteTerminal ? who.principal! : null;
    const remoteValid = (): boolean => remotePrincipal !== null && admitRemoteTerminalRequest(request, store, remotePrincipal, clock).ok;
    const remoteAllowsRepo = (repo: string | null): boolean => remotePrincipal !== null && remoteAllows(store, remotePrincipal, repo);
    const seesRepo = (repo: string | null): boolean => who.via === "cookie"
      ? rowVisible(liveCeiling(), repo) && store.accountCanAccess(who.name, repo)
      : rowVisible(liveCeiling(), repo) && remoteAllowsRepo(repo);
    const joins: Array<(connection: LiveConnection) => void> = [];
    let refusedJoin = false;
    for (const { name, room } of rooms as Array<{ name: string; room: LiveRoom }>) {
      const remoteRoomAllowed = room.kind === "workspace" || room.kind === "task" || room.kind === "agent" || room.kind === "agents-live" || room.kind === "chat" || room.kind === "roadmap";
      if (room.kind !== "team" && who.via !== "cookie" && !(remoteTerminal && remoteRoomAllowed)) return json(response, 403, { error: "session" });
      if (room.kind === "workspace") {
        const valid = who.via === "cookie" ? sameBrowser(request, who) : remoteValid;
        const localOwner = who.via === "cookie" && who.authority === "local-owner";
        const scopeId = remotePrincipal === null ? "cookie" : `token:${remotePrincipal.tokenId}`;
        const scopeTag = (): string | null => {
          const account = store.accountOf(who.name);
          if (account === null || account.revokedAt !== null) return null;
          const ceiling = liveCeiling();
          return JSON.stringify([account.generation, account.projects, remotePrincipal?.projects ?? null, runtime.identities.generation(), ceiling.repos, ceiling.roots]);
        };
        joins.push(connection => workspaceRooms.join("workspace", {
          name: who.name, room: name, connection, valid, scopeId, seesRepo, localOwner, scopeTag, lastScope: null,
        }));
      } else if (room.kind === "summary") {
        const browser = who as Who & { via: "cookie" };
        const scope = live.projectScopeFor(who.name);
        if (scope === null) return json(response, 404, { error: "summary" });
        const signedIn = sameBrowser(request, browser);
        joins.push(connection => summaryRooms.join(summaryKey(who.name, scope), { name: who.name, room: name, connection,
          valid: () => signedIn() && live.projectScopeFor(who.name) === scope }));
      } else if (room.kind === "agents-live") {
        const accountScope = live.projectScopeFor(who.name);
        if (accountScope === null) return json(response, 404, { error: "agents-live" });
        const tokenScope = remotePrincipal === null ? null : (remotePrincipal.projects === null ? "*" : [...remotePrincipal.projects].sort().join("\0"));
        const scope = tokenScope === null ? accountScope : `${accountScope}\u0001${tokenScope}`;
        const valid = who.via === "cookie"
          ? (() => { const signedIn = sameBrowser(request, who); return () => signedIn() && live.projectScopeFor(who.name) === accountScope; })()
          : () => remoteValid() && live.projectScopeFor(who.name) === accountScope;
        joins.push(connection => {
          // Proved before the room is made or read: an invalid viewer never causes a look at a file.
          let ok = false;
          try { ok = valid(); } catch { ok = false; }
          if (!ok) { connection.send(name, "gone"); refusedJoin = true; return; }
          // Each page's own room (its key carries this connection): a newcomer is never handed a digest computed earlier.
          const key = agentsLive.keyOf(who.name, scope, randomBytes(9).toString("hex"));
          if (who.via === "cookie") {
            const browser = who;
            liveLeads.set(key, () => { const again = readBrowser(request, browser); return again === null ? null : leadTilesFor(runtime, again); });
          } else if (remotePrincipal !== null) {
            liveTokenProjects.set(key, remotePrincipal.projects);
          }
          agentsLive.rooms.join(key, { name: who.name, room: name, connection, valid });
        });
      } else if (room.kind === "task") {
        const family = familyOf(room.task);
        if (family === null || family.problem !== null || !seesRepo(family.root.repo)
          || !family.versions.every(v => v.repo === family.root.repo && seesRepo(v.repo))) {
          return json(response, 404, { error: "task" });
        }
        const root = family.root.id;
        const localOwner = who.via === "cookie" && who.authority === "local-owner";
        const credentialValid = who.via === "cookie" ? sameBrowser(request, who) : remoteValid;
        // Re-prove family membership, current repo placement, and credential on every delivery (never capture repo at subscribe).
        const proveFamily = () => {
          if (!credentialValid()) return null;
          return requestContext.run(
            { actor: who.name, csrf: "", returnTo: "/", ...(remotePrincipal === null ? {} : { tokenProjects: remotePrincipal.projects }) },
            () => {
              const current = familyOf(room.task);
              if (current === null || current.problem !== null || current.root.id !== root) return null;
              if (!seesRepo(current.root.repo)) return null;
              if (!current.versions.every(v => v.repo === current.root.repo && seesRepo(v.repo))) return null;
              return current;
            },
          );
        };
        const valid = () => proveFamily() !== null;
        const admitsWave = (wave: LiveTaskNowWave): boolean => {
          const current = proveFamily();
          if (current === null || current.root.id !== wave.rootId || current.root.repo !== wave.repo || !seesRepo(wave.repo)) return false;
          const active = current.current;
          if (active.id !== wave.taskId || active.repo !== wave.repo) return false;
          const ref = store.refForId(active.refId);
          if (ref === null || ref.backend !== BUILT_IN || ref.externalId !== active.id || ref.repo !== wave.repo) return false;
          const run = store.getRun(wave.runId);
          return run !== null && run.outcome === null && run.taskRef === active.refId
            && store.currentLiveLease(run.taskRef, clock()) === run.leaseId;
        };
        joins.push(connection => taskRooms.join(root, { name: who.name, room: name, connection, valid, localOwner, admitsWave }));
      } else if (room.kind === "agent") {
        const run = store.getRun(room.run);
        const repo = run === null ? null : store.refForId(run.taskRef)?.repo ?? null;
        if (run === null || repo === null || !visible(repo) || !seesRepo(repo)) return json(response, 404, { error: "run" });
        // A repair is its build's own activity: its room is the build's.
        const runId = boardRunOf(store, run.id);
        const taskRef = run.taskRef;
        const credentialValid = who.via === "cookie" ? sameBrowser(request, who) : remoteValid;
        const valid = () => {
          if (!credentialValid()) return false;
          const currentRepo = store.refForId(taskRef)?.repo ?? null;
          return currentRepo !== null && seesRepo(currentRepo);
        };
        joins.push(connection => {
          agentRooms.join(runId, { name: who.name, room: name, connection, valid });
        });
      } else if (room.kind === "direct-chat") {
        const browser = who as Who & { via: "cookie" };
        if (!runtime.fromThisComputer(request)) return json(response, 403, { error: "session" });
        const row = store.handle.prepare(`SELECT owner, repo FROM direct_chat_thread WHERE id = ? AND archived_at IS NULL`).get(room.threadId) as Record<string, unknown> | undefined;
        if (!row || String(row["owner"]) !== browser.name) return json(response, 404, { error: "direct-chat" });
        const repo = String(row["repo"]);
        if (!visible(repo) || !store.accountCanAccess(browser.name, repo)) return json(response, 404, { error: "direct-chat" });
        const signedIn = sameBrowser(request, browser);
        joins.push(connection => directChatRooms.join(room.threadId, {
          name: browser.name,
          room: name,
          connection,
          valid: () => signedIn() && runtime.fromThisComputer(request) && rowVisible(liveCeiling(), repo) && store.accountCanAccess(browser.name, repo),
        }));
      } else if (room.kind === "roadmap") {
        const accountScope = live.projectScopeFor(who.name);
        if (accountScope === null) return json(response, 404, { error: "roadmap" });
        const tokenProjects = remotePrincipal?.projects ?? null;
        const tokenScope = tokenProjects === null ? "*" : [...tokenProjects].sort().join("\0");
        const scopeAccess = requestContext.run(
          { actor: who.name, csrf: "", returnTo: "/roadmap", ...(tokenProjects === null ? {} : { tokenProjects }) },
          () => ({ restricted: runtime.restricted(), repos: runtime.admissionList() }),
        );
        const initialFp = roadmapFingerprint(store, { repos: scopeAccess.repos, includeUnscoped: !scopeAccess.restricted }, room.boardId);
        if (initialFp === null) return json(response, 404, { error: "roadmap" });
        const key = JSON.stringify([who.name, accountScope, tokenScope, room.boardId]);
        const valid = who.via === "cookie"
          ? (() => { const signedIn = sameBrowser(request, who); return () => signedIn() && live.projectScopeFor(who.name) === accountScope; })()
          : () => remoteValid() && live.projectScopeFor(who.name) === accountScope;
        joins.push(connection => {
          roadmapScopes.set(key, { boardId: room.boardId, repos: scopeAccess.repos, includeUnscoped: !scopeAccess.restricted });
          roadmapRooms.join(key, { name: who.name, room: name, connection, valid });
        });
      } else if (room.kind === "steps") {
        const project = stepProject(store, who.name, room.card);
        if (who.via !== "cookie" || !project || !visible(project.flow.repo)) return json(response, 404, { error: "flow" });
        const signedIn = sameBrowser(request, who), repo = project.flow.repo;
        joins.push(connection => stepRooms.join(room.card, { name: who.name, room: name, connection,
          valid: () => signedIn() && rowVisible(liveCeiling(), repo) && stepProject(store, who.name, room.card)?.flow.repo === repo }));
      } else if (room.kind === "flow") {
        const browser = who as Who & { via: "cookie" };
        const flow = store.getFlow(room.flow);
        if (flow === null || flow.state !== "active" || !visible(flow.repo) || !seesFlow(flow, who.name)) return json(response, 404, { error: "flow" });
        const repo = flow.repo, signedIn = sameBrowser(request, browser);
        joins.push(connection => flowRooms.join(flow.id, { name: who.name, room: name, connection, card: room.card, editing: room.editing,
          valid: () => signedIn() && rowVisible(liveCeiling(), repo) && store.accountCanAccess(who.name, repo) } satisfies FlowRoomViewer));
      } else if (room.kind === "chat") {
        const resolveChatPrincipal = () => who.via === "cookie" || remoteValid() ? leadPrincipal(who, "read") : null;
        if (who.via === "cookie" && who.role !== "approver") return json(response, 403, { error: "session" });
        const initial = resolveChatPrincipal();
        if (initial === null) return json(response, 403, { error: "standing" });
        const focusRoot = room.task === null ? null : taskScopeRoot(room.task);
        if (room.task !== null && focusRoot === null) return json(response, 404, { error: "task" });
        const chatProject = focusRoot !== null ? null : live.chatProjectOf(room.project === null ? [] : [room.project]);
        if (chatProject === undefined) return json(response, 404, { error: "project" });
        const scope: LeadThreadScope = focusRoot !== null ? { kind: "task", key: focusRoot } : chatScopeOf(null, chatProject);
        const valid = (expectedThread?: number) => requestContext.run({ actor: who.name, csrf: "", returnTo: "/chat", ...(remotePrincipal === null ? {} : { tokenProjects: remotePrincipal.projects }) }, () => {
          let principal: ReturnType<typeof resolveChatPrincipal> = null;
          if (who.via === "cookie") {
            const again = readBrowser(request, who);
            if (again === null || again.role !== "approver") return false;
            principal = leadPrincipal(again);
          } else {
            principal = resolveChatPrincipal();
          }
          if (principal === null || principal.ceilingDigest !== initial.ceilingDigest) return false;
          const thread = store.liveLeadThreadFor(who.name, scope);
          // Live delivery stays pinned to the snapshot at subscription. A fresh read can resume the thread.
          if (thread !== null && !principal.acceptsHistory(thread.ceilingDigest)) return false;
          if (expectedThread !== undefined && thread?.id !== expectedThread) return false;
          if (scope.kind === "task") {
            return taskScopeRoot(room.task) === scope.key;
          }
          return scope.kind !== "project" || live.chatProjectOf([scope.key]) === scope.key;
        });
        const readDelta = (expectedThread: number | null, includeTimeline = false): ChatDeltaProjection | null => requestContext.run(
          { actor: who.name, csrf: "", returnTo: "/chat", ...(remotePrincipal === null ? {} : { tokenProjects: remotePrincipal.projects }) },
          () => {
            let currentWho: Who = who;
            let principal: ReturnType<typeof resolveChatPrincipal> = null;
            if (who.via === "cookie") {
              const again = readBrowser(request, who);
              if (again === null || again.role !== "approver") return null;
              currentWho = again;
              principal = leadPrincipal(again);
            } else {
              principal = resolveChatPrincipal();
            }
            if (principal === null || principal.ceilingDigest !== initial.ceilingDigest) return null;
            const thread = store.liveLeadThreadFor(who.name, scope);
            if (expectedThread === null) {
              if (thread !== null) return null;
            } else if (thread === null || thread.id !== expectedThread || !principal.acceptsHistory(thread.ceilingDigest)) {
              return null;
            }
            if (scope.kind === "task" && taskScopeRoot(room.task) !== scope.key) return null;
            if (scope.kind === "project" && live.chatProjectOf([scope.key]) !== scope.key) return null;
            return projectChatDelta(runtime, currentWho, principal, scope, expectedThread, clock(), includeTimeline);
          },
        );
        joins.push(connection => {
          deltaTracker.ensureChatBaseline(live.workspaceRevision.current(), clock());
          const thread = store.liveLeadThreadFor(who.name, scope);
          const cursorKey = chatCursorKey(who.name, initial.ceilingDigest, scope);
          const cursor = chatCursors.get(cursorKey) ?? 1;
          chatCursors.set(cursorKey, cursor);
          if (chatCursors.size > 4096) {
            const activeKeys = new Set([...chatViewers].map(one => one.cursorKey));
            for (const candidate of chatCursors.keys()) {
              if (!activeKeys.has(candidate) && candidate !== cursorKey) {
                chatCursors.delete(candidate);
                if (chatCursors.size <= 4096) break;
              }
            }
          }
          // Project baseline at join so opening `turn` carries `{ cursor, version, sessionId, threadId }` (H2/M3)
          // even before a task/project thread has its first message, and `messageDigests` tracks every visible message (M1).
          const initialProj = readDelta(thread?.id ?? null);
          const initialFp = thread === null ? null : threadChatFingerprints(store, thread.id, who.name, initial.repos);
          const viewer: ChatViewer = {
            repos: initial.repos,
            name: who.name, room: name, connection, scope, valid, detach: null, order: 0, cursor, cursorKey,
            threadId: thread?.id ?? null,
            lastThreadFp: initialFp?.content ?? null,
            lastReadMarkFp: initialFp?.readMarkRaw ?? null,
            messageDigests: thread === null || initialProj === null ? null : new Map(initialProj.messages.map(one => [one.id, messageDigest(one)])),
            readDelta,
            leave: () => {
              viewer.detach?.(); chatViewers.delete(viewer); unregister(); unprove();
              if (connection.rooms === 0) connection.close();
            },
          };
          chatViewers.add(viewer);
          const unregister = connection.onClose(() => { viewer.detach?.(); chatViewers.delete(viewer); });
          const unprove = connection.onKeepAlive(() => { admitted(viewer); });
          const anchor: ChatTurnAnchor = {
            cursor: viewer.cursor,
            version: initialProj?.version ?? null,
            sessionId: initialProj?.sessionId ?? 0,
            threadId: thread?.id ?? null,
          };
          const turn = thread === null ? undefined : liveTurns.get(thread.id);
          if (thread !== null && turn !== undefined && !turn.done) {
            follow(viewer, thread.id, connection.frames ? anchor : undefined);
            return;
          }
          // A frames reader (one that may hand over) always hears where the conversation stands before `synced`: the
          // reply that just finished (its last snapshot), or that none is running. A page replacing its stream then
          // never keeps a partial reply the old stream would have finished.
          if (!connection.frames || !admitted(viewer, thread?.id)) return;
          const order = viewer.order = liveOrderAfter(viewer.order);
          if (turn !== undefined) connection.send(name, "turn", { ...chatSnapshot(turn), ...anchor }, order);
          else connection.send(name, "turn", { state: "idle", ...anchor }, order);
        });
      } else if (room.kind === "team") {
        const proved = teamActorOf(request, who);
        if (proved === null) return json(response, 401, { version: 1, ok: false, code: "unauthenticated", message: "Sign in to continue." } satisfies TeamResponse);
        let initial: TeamResponse;
        try { initial = await team.execute(proved.actor, { operation: room.conversation ? "show" : "list", args: room.conversation ? { conversationId: room.conversation } : {} }); }
        catch { return json(response, 503, { version: 1, ok: false, code: "unavailable", message: "Conversation updates are unavailable." } satisfies TeamResponse); }
        if (!initial.ok || !initial.snapshot) return json(response, 403, initial);
        const key = JSON.stringify([proved.actor.name, proved.actor.generation, proved.key, room.conversation ?? ""]);
        teamActors.set(key, proved.actor);
        // The token or session proves itself again, then reads the room as it now stands: a narrowed project limit or a
        // lost membership is a lost room. The room's cursor reads as the latest proof.
        const valid = () => {
          if (!proved.valid()) return false;
          teamActors.set(key, proved.actor);
          return team.cursor(proved.actor, room.conversation ?? undefined) !== null;
        };
        joins.push(connection => teamRooms.join(key, { name: who.name, room: name, connection, valid }));
      }
    }
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", "x-content-type-options": "nosniff", "x-accel-buffering": "no" });
    response.flushHeaders();
    const frames = request.headers[LIVE_FRAMES_HEADER] === "1";
    // A browser session's frames stream gets a name its own page can probe (GET /live/ping), bound to this saved session.
    const sessionHash = frames && who.via === "cookie" ? runtime.sessions.hashOf(who.session) : null;
    const conn = sessionHash === null ? undefined : randomBytes(12).toString("hex");
    const connection = new LiveConnection(response, { frames, ...(conn === undefined ? {} : { conn }) });
    if (conn !== undefined && sessionHash !== null && who.via === "cookie") {
      const key = connKey(sessionHash, conn);
      conns.set(key, { connection, name: who.name, generation: who.session.generation, lastPing: -1 });
      connection.onEnd(() => { if (conns.get(key)?.connection === connection) conns.delete(key); });
    }
    connection.hello({ incarnation: INCARNATION, tick: KEEP_ALIVE_MS });
    // Each join below adds its room before the next speaks; a chat room alone keeps the stream open too.
    for (const join of joins) if (connection.open) join(connection);
    // An instance operator's stream also carries the update's status (never a remote terminal's, never anyone else's).
    if (connection.open && !remoteTerminal && store.isInstanceOperator(who.name)) watchUpdate(connection, () => store.isInstanceOperator(who.name));
    // A page whose only room was refused at its join ends now (`ended`), its keep-alive stopped, not left open.
    if (refusedJoin && connection.rooms === 0) connection.refuse(() => connection.close());
    // Every room has said where it stands (a running reply's first snapshot included): a page handing over from an older
    // stream may switch to this one.
    connection.synced();
    request.once("close", () => connection.close());
  }

  /**
   * GET /live/ping?conn=<name>&n=<k>: the page's probe of its own stream (eight/fluid plan v2 §9). The stream named
   * `conn` is looked up under the pinging session's own hash, so only a stream this same saved browser session opened
   * is found; unknown, ended and another session's streams take the same miss and hear the same 404. Before any lookup
   * or proof, the ping spends from this session's and the server's ping budget (429 with Retry-After when spent). `n`
   * must grow per stream (a replayed ping is refused). The pong is a delivery: every room on that stream proves its
   * viewer first, as before a tick. A ping is quiet: the live domain never touches the session (serve.ts noTouch) and
   * this writes nothing.
   */
  async function livePing(ctx: EdgeContext): Promise<void> {
    const { url, who, request, response } = ctx;
    request.resume();
    if (who === null) return json(response, 401, { error: "session" });
    if (who.via !== "cookie") return json(response, 403, { error: "session" });
    const params = url.searchParams, conn = params.get("conn") ?? "", n = params.get("n") ?? "";
    if ([...params.keys()].some(key => key !== "conn" && key !== "n") || params.getAll("conn").length !== 1 || params.getAll("n").length !== 1
      || !CONN_NAME.test(conn) || !PING_NUMBER.test(n)) return json(response, 400, { error: "ping" });
    // The pinging session still stands: its saved row, its account, its generation (not only the cookie in memory).
    const again = readBrowser(request, who);
    const hash = again === null ? null : runtime.sessions.hashOf(again.session);
    if (again === null || hash === null) return json(response, 401, { error: "session" });
    const spent = pingBudget.take(hash, clock().getTime());
    if (!spent.ok) {
      response.setHeader("Retry-After", String(Math.max(1, Math.ceil(spent.retryAfterMs / 1_000))));
      return json(response, 429, { error: "busy" });
    }
    const held = conns.get(connKey(hash, conn));
    if (held === undefined || !held.connection.open || held.name !== again.name || held.generation !== again.session.generation) return json(response, 404, { error: "conn" });
    const number = Number(n);
    if (number <= held.lastPing) return json(response, 409, { error: "ping" });
    held.lastPing = number;
    if (!held.connection.pong(number)) return json(response, 404, { error: "conn" });
    response.writeHead(204, { "cache-control": "no-store", "x-content-type-options": "nosniff" });
    response.end();
  }

  /**
   * A paired phone's room stream (companion workspace.events): the same rooms, fingerprints and settling as GET /live,
   * admitted with the same checks a page's are, proved by the device's own standing instead of a session. Each room is
   * re-proved on every signal and keep-alive; a phone that no longer passes hears `gone`. What goes out is only the
   * room and what happened (live-device.ts): never a snapshot, never presence. A lead conversation is a phone room of
   * its own (its thread's fingerprint, as the phone's chat watch reads it), since the page's chat room carries content.
   * A task, run or task conversation the phone can't have (deleted, or not this account's to see) doesn't refuse the
   * rest: the stream opens with the rooms that pass and says `gone` for each one that doesn't, exactly as a room that
   * stops passing later says it, with no content. Bad names, repeats, too many rooms and lost standing still refuse.
   */
  function deviceStream(device: LiveDevice, names: readonly string[], onRecord: (record: LiveDeviceRecord) => void, onEnd: () => void):
    { ok: true; close: () => void } | { ok: false; code: "invalid_params" | "not_found" | "not_approver" | "standing_revoked"; message: string } {
    if (names.length === 0 || names.length > LIVE_ROOMS_PER_PAGE || new Set(names).size !== names.length) return { ok: false, code: "invalid_params", message: `Ask for 1 to ${LIVE_ROOMS_PER_PAGE} different rooms.` };
    const rooms = names.map(name => ({ name, room: name === "threads" ? { kind: "threads" as const } : parseLiveRoom(name) }));
    if (rooms.some(one => one.room === null || !LIVE_DEVICE_ROOMS.has(one.room.kind))) return { ok: false, code: "invalid_params", message: "Unknown room." };
    for (const kind of ["workspace", "summary", "chat", "roadmap", "update"]) if (rooms.filter(one => one.room?.kind === kind).length > 1) return { ok: false, code: "invalid_params", message: "Ask for each room once." };
    if (rooms.filter(one => one.room?.kind === "agent").length > AGENT_ROOMS_PER_STREAM) return { ok: false, code: "invalid_params", message: `Ask for at most ${AGENT_ROOMS_PER_STREAM} runs.` };
    if (!device.stands()) return { ok: false, code: "standing_revoked", message: "This iPhone is no longer paired." };
    const seesRepo = (repo: string | null): boolean => device.as(() => visible(repo) && rowVisible(liveCeiling(), repo) && store.accountCanAccess(device.name, repo));
    const joins: Array<(connection: LiveConnection) => void> = [];
    /** Rooms asked for that this phone can't have now: each hears `gone` once the stream opens. */
    const gone: string[] = [];
    for (const { name, room } of rooms as Array<{ name: string; room: LiveRoom | { kind: "threads" } }>) {
      if (room.kind === "threads") {
        const watch = device.threads?.();
        if (!watch) { gone.push(name); continue; }
        const key = JSON.stringify(["threads", device.name, watch.key]);
        joins.push(connection => {
          deviceChats.set(key, watch.fingerprint);
          deviceThreadRooms.join(key, { name: device.name, room: name, connection, valid: () => device.stands() && watch.valid() });
        });
      } else if (room.kind === "workspace") {
        const deviceScopeTag = (): string | null => {
          const account = store.accountOf(device.name);
          if (account === null || account.revokedAt !== null) return null;
          const ceiling = liveCeiling();
          return JSON.stringify([account.generation, account.projects, runtime.identities.generation(), ceiling.repos, ceiling.roots]);
        };
        joins.push(connection => workspaceRooms.join("workspace", {
          name: device.name, room: name, connection, valid: device.stands, scopeId: "device", seesRepo, localOwner: false, scopeTag: deviceScopeTag, lastScope: null,
        }));
      } else if (room.kind === "summary") {
        const scope = live.projectScopeFor(device.name);
        if (scope === null) return { ok: false, code: "not_found", message: "No such account." };
        joins.push(connection => summaryRooms.join(summaryKey(device.name, scope), { name: device.name, room: name, connection,
          valid: () => device.stands() && live.projectScopeFor(device.name) === scope }));
      } else if (room.kind === "steps") {
        const valid = () => {
          const project = device.stands() && stepProject(store, device.name, room.card);
          return !!project && seesRepo(project.flow.repo);
        };
        if (!valid()) { gone.push(name); continue; }
        joins.push(connection => stepRooms.join(room.card, { name: device.name, room: name, connection, valid }));
      } else if (room.kind === "task") {
        const proveDeviceFamily = () => {
          if (!device.stands()) return null;
          const current = device.as(() => familyOf(room.task));
          if (current === null || current.problem !== null || !seesRepo(current.root.repo)) return null;
          if (!current.versions.every(v => v.repo === current.root.repo && seesRepo(v.repo))) return null;
          return current;
        };
        const family = proveDeviceFamily();
        if (family === null) { gone.push(name); continue; }
        const root = family.root.id;
        joins.push(connection => taskRooms.join(root, {
          name: device.name,
          room: name,
          connection,
          valid: () => { const current = proveDeviceFamily(); return current !== null && current.root.id === root; },
        }));
      } else if (room.kind === "agent") {
        const run = store.getRun(room.run);
        const repo = run === null ? null : store.refForId(run.taskRef)?.repo ?? null;
        if (run === null || repo === null || !seesRepo(repo)) { gone.push(name); continue; }
        const runId = boardRunOf(store, run.id);
        const taskRef = run.taskRef;
        joins.push(connection => agentRooms.join(runId, {
          name: device.name,
          room: name,
          connection,
          valid: () => {
            if (!device.stands()) return false;
            const currentRepo = store.refForId(taskRef)?.repo ?? null;
            return currentRepo !== null && seesRepo(currentRepo);
          },
        }));
      } else if (room.kind === "roadmap") {
        const readRoadmapScope = (): { repos: string[] | null; includeUnscoped: boolean; key: string } | null => {
          const account = store.accountOf(device.name);
          if (account === null || account.revokedAt !== null) return null;
          const includeUnscoped = account.projects === null && device.as(() => visible(null) && rowVisible(liveCeiling(), null));
          const admitted = requestContext.run(
            { actor: device.name, csrf: "", returnTo: "/roadmap" },
            () => device.as(() => runtime.admissionList()),
          );
          const repos = admitted === null
            ? (account.projects === null ? null : [...new Set(account.projects)].filter(repo => seesRepo(repo)).sort())
            : [...new Set(admitted)].filter(repo => seesRepo(repo)).sort();
          const scopeKey = repos === null ? "*" : repos.join("\0");
          return { repos, includeUnscoped, key: JSON.stringify(["device", device.name, scopeKey, includeUnscoped ? "u" : "s", room.boardId]) };
        };
        const initialScope = readRoadmapScope();
        if (initialScope === null) { gone.push(name); continue; }
        const initialFp = roadmapFingerprint(store, { repos: initialScope.repos, includeUnscoped: initialScope.includeUnscoped }, room.boardId);
        if (initialFp === null) { gone.push(name); continue; }
        joins.push(connection => {
          roadmapScopes.set(initialScope.key, { boardId: room.boardId, repos: initialScope.repos, includeUnscoped: initialScope.includeUnscoped });
          roadmapRooms.join(initialScope.key, {
            name: device.name,
            room: name,
            connection,
            valid: () => {
              if (!device.stands()) return false;
              const currentScope = readRoadmapScope();
              return currentScope !== null && currentScope.key === initialScope.key;
            },
          });
        });
      } else if (room.kind === "chat") {
        if (room.project !== null) return { ok: false, code: "invalid_params", message: "Project conversations aren't on the phone." };
        const chat = device.chat?.(room.task) ?? null;
        if (chat === null && device.chat !== undefined && room.task !== null) { gone.push(name); continue; }
        if (chat === null) return { ok: false, code: device.chat === undefined ? "invalid_params" : room.task === null ? "not_approver" : "not_found", message: "Can't watch that conversation." };
        const key = JSON.stringify([device.name, chat.key]);
        joins.push(connection => {
          deviceChats.set(key, chat.fingerprint);
          deviceChatRooms.join(key, { name: device.name, room: name, connection, valid: () => device.stands() && chat.valid() });
        });
      } else if (room.kind === "update") {
        if (!store.isInstanceOperator(device.name)) {
          return { ok: false, code: "not_approver", message: "Only an instance operator can watch Toolroll updates." };
        }
        joins.push(connection => {
          watchUpdate(connection, () => device.stands() && store.isInstanceOperator(device.name), name);
        });
      }
    }
    if (joins.length === 0) return { ok: false, code: "not_found", message: "None of those rooms is here." };
    const sink = new LiveDeviceSink(onRecord, onEnd);
    const connection = new LiveConnection(sink);
    for (const name of gone) connection.send(name, "gone");
    for (const join of joins) if (connection.open) join(connection);
    return { ok: true, close: () => sink.close() };
  }

  const deliverChatDelta = (viewer: ChatViewer, revision: string | null, bumpedKeys: Map<string, number>): void => {
    const nextCursor = (): number => {
      const existing = bumpedKeys.get(viewer.cursorKey);
      if (existing !== undefined) { viewer.cursor = existing; return existing; }
      const next = (chatCursors.get(viewer.cursorKey) ?? viewer.cursor) + 1;
      chatCursors.set(viewer.cursorKey, next);
      bumpedKeys.set(viewer.cursorKey, next);
      viewer.cursor = next;
      return next;
    };
    const thread = store.liveLeadThreadFor(viewer.name, viewer.scope);
    if (thread === null) {
      if (viewer.threadId !== null) {
        viewer.threadId = null;
        viewer.lastThreadFp = null;
        viewer.lastReadMarkFp = null;
        viewer.messageDigests = null;
        if (admitted(viewer)) {
          viewer.connection.send(viewer.room, "change", { at: "ended", revision, cursor: nextCursor(), delta: { kind: "resync" } satisfies LiveDelta },
            viewer.order = liveOrderAfter(viewer.order));
        }
      }
      return;
    }
    if (viewer.threadId !== null && viewer.threadId !== thread.id) {
      const switchedFp = threadChatFingerprints(store, thread.id, viewer.name, viewer.repos);
      viewer.threadId = thread.id;
      viewer.lastThreadFp = switchedFp.content;
      viewer.lastReadMarkFp = switchedFp.readMarkRaw;
      viewer.messageDigests = null;
      if (admitted(viewer, thread.id)) {
        viewer.connection.send(viewer.room, "change", { at: `thread:${thread.id}`, revision, cursor: nextCursor(), delta: { kind: "resync" } satisfies LiveDelta },
          viewer.order = liveOrderAfter(viewer.order));
      }
      return;
    }
    const fp = threadChatFingerprints(store, thread.id, viewer.name, viewer.repos);
    if (viewer.threadId === thread.id && fp.content === viewer.lastThreadFp) {
      if (fp.readMarkRaw === viewer.lastReadMarkFp) return;
      // N7: read-receipt-only write emits a narrow `chat-read` delta with zero full chat projections or resyncs.
      if (!admitted(viewer, thread.id)) return;
      viewer.lastReadMarkFp = fp.readMarkRaw;
      if (!admitted(viewer, thread.id)) return;
      viewer.connection.send(viewer.room, "change", {
        at: `read:${fp.readMark === null ? "none" : `${fp.readMark.key}:${fp.readMark.at}`}`,
        revision,
        cursor: nextCursor(),
        entityId: `lead:${thread.id}`,
        delta: { kind: "chat-read", threadId: thread.id, readMark: fp.readMark } satisfies LiveDelta,
      }, viewer.order = liveOrderAfter(viewer.order));
      return;
    }
    if (!admitted(viewer, thread.id)) return;
    const projected = viewer.readDelta(thread.id, true);
    if (projected === null) {
      if (!admitted(viewer, thread.id)) return;
      viewer.threadId = thread.id;
      viewer.lastThreadFp = fp.content;
      viewer.lastReadMarkFp = fp.readMarkRaw;
      viewer.messageDigests = null;
      viewer.connection.send(viewer.room, "change", { at: `thread:${thread.id}`, revision, cursor: nextCursor(), delta: { kind: "resync" } satisfies LiveDelta },
        viewer.order = liveOrderAfter(viewer.order));
      return;
    }
    const nextDigests = new Map(projected.messages.map(one => [one.id, messageDigest(one)]));
    // When `messageDigests` is absent (e.g. thread started after join), emit every visible message so no changed card is skipped.
    const changedMessages = viewer.messageDigests === null
      ? projected.messages
      : projected.messages.filter(one => viewer.messageDigests!.get(one.id) !== nextDigests.get(one.id));
    viewer.threadId = thread.id;
    viewer.lastThreadFp = fp.content;
    viewer.lastReadMarkFp = fp.readMarkRaw;
    viewer.messageDigests = nextDigests;
    // Re-prove right before sending so no message delta crosses a revoked or narrowed boundary.
    if (!admitted(viewer, thread.id)) return;
    viewer.connection.send(viewer.room, "change", {
      at: projected.version,
      revision,
      cursor: nextCursor(),
      entityId: `lead:${thread.id}`,
      delta: {
        kind: "chat-message",
        sessionId: projected.sessionId,
        threadId: thread.id,
        messages: changedMessages,
        messageIds: projected.messages.map(one => one.id),
        pendingTurnId: projected.pendingTurnId,
        version: projected.version,
        failure: projected.failure,
        readMark: projected.readMark,
        ...(projected.older === undefined ? {} : { older: projected.older }),
        ...(projected.extras === undefined ? {} : { extras: projected.extras }),
      } satisfies LiveDelta,
    }, viewer.order = liveOrderAfter(viewer.order));
  };

  const detachChat = live.bus.subscribe(change => {
    const chatMoved = chatViewers.size > 0 && deltaTracker.chatChanged(change.revision, clock());
    const bumpedKeys = new Map<string, number>();
    for (const viewer of [...chatViewers]) {
      if (!admitted(viewer)) continue;
      if (chatMoved) {
        try { deliverChatDelta(viewer, change.revision, bumpedKeys); } catch { /* next signal or full read heals */ }
      }
    }
    if (updateWatchers.size > 0) pollUpdate();
  });
  return {
    registrations: handlersOf("live", {}, { live: liveStream, "live.ping": livePing }),
    turnStarted,
    deviceStream,
    close(): void {
      detachChat();
      workspaceRooms.close();
      summaryRooms.close();
      teamRooms.close();
      agentRooms.close();
      stepRooms.close();
      directChatRooms.close();
      roadmapRooms.close();
      roadmapScopes.clear();
      deviceThreadRooms.close();
      deviceChatRooms.close();
      agentsLive.rooms.close();
      for (const viewer of [...chatViewers]) viewer.connection.close();
    },
  };
}
