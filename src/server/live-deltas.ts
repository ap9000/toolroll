/**
 * Server-side delta computation for `/live` SSE rooms (`workspace` and `chat`).
 *
 * Reads existing tables (`engine_dirty`, `housekeeping_cursor`, `service_cursor`,
 * `task`, `task_ref`, `task_archive`, `run`, `run_activity`, `agent_now`,
 * `lead_message`, `mate_turn`, `lead_proposal`, `lead_queue`, `lead_thread`) with
 * zero schema migrations.
 *
 * Security boundary: this module produces candidate deltas; every item is filtered
 * against each viewer's live access predicate (`seesRepo`, `localOwner`, `admitted`)
 * inside `server/live.ts` right before delivery. Nothing unauthorized is ever sent.
 */
import { createHash } from "node:crypto";
import type { RunActivity } from "../activity-line.js";
import type { BrowserMessage } from "../browser-workspace.js";
import type { TaskStateDeltaItem } from "../live-delta.js";
import { projectName } from "../project.js";
import { BUILT_IN, type LeadThreadScope, type Run, type Store, type TaskState } from "../store.js";
import { runActivityOf } from "../task-activity.js";
import { ENGINE_DIRTY_OVERFLOW_KEY } from "../engine-triggers-schema.js";
import { WORKSPACE_PLACEMENT_KEY } from "../workspace-revision.js";
import { leadBrowserMessages, leadChatVersion, NOT_STARTED_SESSION } from "./chat-projection.js";
import { taskHref } from "./http.js";
import type { ServerRuntime } from "./runtime.js";
import type { Who } from "./session.js";

const MAX_DIRTY_ROWS = 32;
const MAX_DELTA_TASKS = 16;

export type WorkspaceWatermark = {
  dirtySeq: number;
  overflow: string;
  placement: string;
  activityAt: string;
  nowAt: string;
  nowSig: string;
  chatSig: string;
};

/** Shared wave prepared ONCE per `workspace` change tick, then filtered per viewer in `viewerFrame`. */
export type WorkspaceWave =
  | { kind: "noop" }
  | { kind: "resync" }
  | { kind: "task-state"; tasks: TaskStateDeltaItem[] }
  | { kind: "task-now"; repo: string | null; taskId: string; rootId: string; runId: number; activityFor: (localLive: boolean) => RunActivity };

const AGENT_NOW_AT = "MAX(COALESCE(plan_at,''), COALESCE(step_at,''), COALESCE(intent_at,''), COALESCE(said_at,''), COALESCE(tool_at,''), COALESCE(stuck_at,''), COALESCE(state_at,''))";

const WATERMARK_SQL = `SELECT
  COALESCE((SELECT MAX(seq) FROM engine_dirty), 0) AS dirty_seq,
  COALESCE((SELECT value FROM housekeeping_cursor WHERE key = '${ENGINE_DIRTY_OVERFLOW_KEY}'), '0') AS overflow,
  COALESCE((SELECT CAST(value AS TEXT) FROM service_cursor WHERE key = '${WORKSPACE_PLACEMENT_KEY}'), '0') AS placement,
  COALESCE((SELECT MAX(at) FROM run_activity), '') AS activity_at,
  COALESCE((SELECT MAX(${AGENT_NOW_AT}) FROM agent_now), '') AS now_at,
  COALESCE((SELECT COUNT(*) || ':' || COALESCE(SUM(length(COALESCE(plan_json,'')) + length(COALESCE(step_text,'')) + length(COALESCE(intent_text,'')) + length(COALESCE(said_note,'')) + COALESCE(diff_files, 0)), 0) FROM agent_now), '0:0') AS now_sig,
  (COALESCE((SELECT MAX(id) FROM lead_message), 0) || ':' ||
   COALESCE((SELECT COUNT(*) FROM lead_message), 0) || ':' ||
   COALESCE((SELECT MAX(id) FROM mate_turn), 0) || ':' ||
   COALESCE((SELECT COUNT(*) FROM mate_turn WHERE finished_at IS NOT NULL), 0) || ':' ||
   (SELECT COALESCE(MAX(id), 0) || ':' || COUNT(*) || ':' || COALESCE(SUM(state <> 'pending'), 0) FROM lead_proposal) || ':' ||
   (SELECT COALESCE(MAX(revision), 0) || ':' || COUNT(*) FROM lead_queue) || ':' ||
   (SELECT COALESCE(MAX(id), 0) || ':' || COUNT(*) || ':' || COALESCE(SUM(closed_at IS NOT NULL), 0) FROM lead_thread)) AS chat_sig`;

function readWorkspaceWatermark(store: Store): WorkspaceWatermark {
  const row = store.handle.prepare(WATERMARK_SQL).get() as Record<string, unknown> | undefined;
  return {
    dirtySeq: Number(row?.["dirty_seq"] ?? 0),
    overflow: String(row?.["overflow"] ?? "0"),
    placement: String(row?.["placement"] ?? "0"),
    activityAt: String(row?.["activity_at"] ?? ""),
    nowAt: String(row?.["now_at"] ?? ""),
    nowSig: String(row?.["now_sig"] ?? "0:0"),
    chatSig: String(row?.["chat_sig"] ?? ""),
  };
}

/** Resolve family roots, repos, states and archive status for up to MAX_DELTA_TASKS changed task ids or ref ids in one query. */
function readChangedTasks(
  store: Store,
  taskIds: readonly string[],
  refIds: readonly number[],
  pureStateUpdateIds: ReadonlySet<string>,
  createdOrScopeIds: ReadonlySet<string>,
  refDirtyIds: ReadonlySet<number>,
): TaskStateDeltaItem[] | null {
  const idSet = new Set(taskIds);
  const items: TaskStateDeltaItem[] = [];
  if (idSet.size === 0 && refIds.length === 0) return [];
  const rows = store.handle.prepare(`WITH target_tasks(task_id, ref_id) AS (
      SELECT t.id, tr.id
        FROM task t
        LEFT JOIN task_ref tr ON tr.backend = ?3 AND tr.external_id = t.id
        WHERE t.id IN (SELECT value FROM json_each(?1))
      UNION
      SELECT tr.external_id, tr.id
        FROM task_ref tr
        WHERE tr.backend = ?3 AND tr.id IN (SELECT value FROM json_each(?2))
    ),
    anc(ext, root, depth) AS (
      SELECT tt.task_id, tt.task_id, 0 FROM target_tasks tt
      UNION ALL
      SELECT anc.ext, cur.revision_of, anc.depth + 1
        FROM anc
        JOIN task_ref cur ON cur.backend = ?3 AND cur.external_id = anc.root
        WHERE cur.revision_of IS NOT NULL AND anc.depth < 63
    ),
    roots AS (
      SELECT ext, root FROM anc a WHERE depth = (SELECT MAX(depth) FROM anc b WHERE b.ext = a.ext)
    )
    SELECT tt.task_id, COALESCE(r.root, tt.task_id) AS root_id,
           t.state, t.updated_at, tr.id AS ref_id, tr.repo,
           EXISTS(SELECT 1 FROM task_archive ta WHERE ta.task_ref = tr.id) AS archived
      FROM target_tasks tt
      LEFT JOIN task t ON t.id = tt.task_id
      LEFT JOIN task_ref tr ON tr.backend = ?3 AND tr.external_id = tt.task_id
      LEFT JOIN roots r ON r.ext = tt.task_id`).all(JSON.stringify([...idSet]), JSON.stringify(refIds), BUILT_IN) as Record<string, unknown>[];

  const seen = new Set<string>();
  for (const row of rows) {
    const taskId = String(row["task_id"]);
    if (seen.has(taskId)) continue;
    seen.add(taskId);
    const rootId = String(row["root_id"] ?? taskId);
    const refId = row["ref_id"] == null ? null : Number(row["ref_id"]);
    const repo = row["repo"] == null ? null : String(row["repo"]);
    const project = repo === null ? null : projectName(repo);
    const archived = Number(row["archived"] ?? 0) === 1;
    const rawState = row["state"];
    if (rawState == null) {
      // Task deleted.
      items.push({ taskId, rootId, state: "cancelled", updatedAt: new Date(0).toISOString(), repo, project, archived: true });
      continue;
    }
    const state = String(rawState) as TaskState;
    const updatedAt = String(row["updated_at"] ?? "");
    const touchedByRef = refId !== null && refDirtyIds.has(refId);
    const pureUpdate = pureStateUpdateIds.has(taskId) && !touchedByRef;
    const createdOrScope = createdOrScopeIds.has(taskId);
    if (archived) {
      items.push({ taskId, rootId, state, updatedAt, repo, project, archived: true });
    } else if (pureUpdate) {
      items.push({ taskId, rootId, state, updatedAt, repo, project });
    } else if (createdOrScope && !touchedByRef) {
      items.push({ taskId, rootId, state, updatedAt, repo, project, created: true, structural: true });
    } else {
      items.push({ taskId, rootId, state, updatedAt, repo, project, structural: true });
    }
  }
  // Deleted tasks that no longer exist in `task` or `task_ref` won't appear in target_tasks: fail safe to resync.
  for (const taskId of idSet) {
    if (!seen.has(taskId)) return null;
  }
  return items.length > MAX_DELTA_TASKS ? null : items;
}

/** Resolve the live run whose `run_activity` or `agent_now` moved most recently, with memoized `runActivityOf`. */
function readChangedLiveNow(store: Store, prevActivityAt: string, prevNowAt: string, now: Date): WorkspaceWave {
  const row = store.handle.prepare(`WITH candidates AS (
      SELECT r.id AS run_id, r.task_ref, r.runner, r.role, r.started_at, r.finished_at, r.outcome, r.reason, r.handoff, a.at AS changed_at
        FROM run_activity a JOIN run r ON r.id = a.run
        WHERE r.outcome IS NULL AND a.at > ?1
      UNION ALL
      SELECT r.id AS run_id, r.task_ref, r.runner, r.role, r.started_at, r.finished_at, r.outcome, r.reason, r.handoff,
             MAX(COALESCE(n.plan_at,''), COALESCE(n.step_at,''), COALESCE(n.intent_at,''), COALESCE(n.said_at,''), COALESCE(n.tool_at,''), COALESCE(n.stuck_at,''), COALESCE(n.state_at,'')) AS changed_at
        FROM agent_now n JOIN run r ON r.id = n.run
        WHERE r.outcome IS NULL AND MAX(COALESCE(n.plan_at,''), COALESCE(n.step_at,''), COALESCE(n.intent_at,''), COALESCE(n.said_at,''), COALESCE(n.tool_at,''), COALESCE(n.stuck_at,''), COALESCE(n.state_at,'')) > ?2
    ),
    picked AS (SELECT * FROM candidates ORDER BY changed_at DESC, run_id DESC LIMIT 2),
    top AS (SELECT * FROM picked LIMIT 1),
    anc(ext, root, depth) AS (
      SELECT tr.external_id, tr.external_id, 0 FROM top JOIN task_ref tr ON tr.id = top.task_ref AND tr.backend = ?3
      UNION ALL
      SELECT anc.ext, cur.revision_of, anc.depth + 1
        FROM anc JOIN task_ref cur ON cur.backend = ?3 AND cur.external_id = anc.root
        WHERE cur.revision_of IS NOT NULL AND anc.depth < 63
    ),
    root_row AS (SELECT root FROM anc ORDER BY depth DESC LIMIT 1)
    SELECT top.*, tr.external_id AS task_id, tr.repo, COALESCE((SELECT root FROM root_row), tr.external_id) AS root_id,
           (SELECT COUNT(DISTINCT run_id) FROM picked) AS run_count
      FROM top JOIN task_ref tr ON tr.id = top.task_ref`).get(prevActivityAt, prevNowAt, BUILT_IN) as Record<string, unknown> | undefined;
  if (row === undefined) return { kind: "noop" };
  if (Number(row["run_count"] ?? 1) > 1) return { kind: "resync" };
  const runId = Number(row["run_id"]);
  const taskId = String(row["task_id"]);
  const rootId = String(row["root_id"] ?? taskId);
  const repo = row["repo"] == null ? null : String(row["repo"]);
  const run: Pick<Run, "id" | "runner" | "startedAt"> & Partial<Run> = {
    id: runId,
    runner: String(row["runner"]),
    role: row["role"] as Run["role"],
    startedAt: String(row["started_at"]),
    finishedAt: row["finished_at"] == null ? null : String(row["finished_at"]),
    outcome: (row["outcome"] ?? null) as Run["outcome"],
    reason: row["reason"] == null ? null : String(row["reason"]),
    handoff: row["handoff"] == null ? null : String(row["handoff"]),
  };
  let plain: RunActivity | null = null;
  let local: RunActivity | null = null;
  return {
    kind: "task-now",
    repo,
    taskId,
    rootId,
    runId,
    activityFor: (localLive: boolean) => {
      if (localLive) return local ??= runActivityOf(store, run, now, true);
      return plain ??= runActivityOf(store, run, now, false);
    },
  };
}

/**
 * Tracks workspace write watermarks so `workspace` and `chat` rooms classify each bus tick
 * in 1–3 indexed SQL statements (never re-scanning the database).
 */
export class WorkspaceDeltaTracker {
  private last: WorkspaceWatermark | null = null;
  private lastChatSig: string | null = null;
  private cached: { revision: string | null; watermark: WorkspaceWatermark } | null = null;

  constructor(private readonly store: Store) {}

  private read(revision: string | null): WorkspaceWatermark {
    if (revision !== null && this.cached !== null && this.cached.revision === revision) {
      return this.cached.watermark;
    }
    const watermark = readWorkspaceWatermark(this.store);
    this.cached = { revision, watermark };
    return watermark;
  }

  /** Capture baseline when the first workspace viewer joins. */
  ensureBaseline(revision: string | null): void {
    if (this.last !== null) return;
    try {
      const current = this.read(revision);
      this.last = current;
      this.lastChatSig ??= current.chatSig;
    } catch { /* fallback to resync on next change */ }
  }

  reset(): void {
    this.last = null;
    this.cached = null;
  }

  /** Whether any chat table (`lead_message`, `mate_turn`, `lead_proposal`, `lead_queue`, `lead_thread`) changed since last check. */
  chatChanged(revision: string | null): boolean {
    try {
      const current = this.read(revision);
      if (this.lastChatSig === null) {
        this.lastChatSig = current.chatSig;
        return true;
      }
      if (current.chatSig === this.lastChatSig) return false;
      this.lastChatSig = current.chatSig;
      return true;
    } catch {
      return true;
    }
  }

  /** Initialize chat watermark when the first chat viewer joins (without triggering a spurious delta). */
  ensureChatBaseline(revision: string | null): void {
    if (this.lastChatSig !== null) return;
    try { this.lastChatSig = this.read(revision).chatSig; } catch { /* next tick checks */ }
  }

  /** Classify what changed since the previous emitted `workspace` wave. */
  advance(revision: string | null, clockMovedOnly: boolean, now: Date): WorkspaceWave {
    if (clockMovedOnly) return { kind: "resync" };
    let current: WorkspaceWatermark;
    try { current = this.read(revision); } catch { return { kind: "resync" }; }
    const prev = this.last;
    this.last = current;
    if (prev === null) return { kind: "resync" };
    if (current.overflow !== prev.overflow || current.placement !== prev.placement) return { kind: "resync" };
    if (current.dirtySeq > prev.dirtySeq) {
      try {
        const rows = this.store.handle.prepare(
          "SELECT kind, key_id FROM engine_dirty WHERE seq > ? AND seq <= ? ORDER BY seq ASC LIMIT ?",
        ).all(prev.dirtySeq, current.dirtySeq, MAX_DIRTY_ROWS + 1) as Record<string, unknown>[];
        if (rows.length > MAX_DIRTY_ROWS) return { kind: "resync" };
        const taskIds = new Set<string>();
        const blockerTaskIds = new Set<string>();
        const refIds = new Set<number>();
        for (const row of rows) {
          const kind = String(row["kind"]);
          const keyId = String(row["key_id"]);
          if (kind === "gate") return { kind: "resync" };
          if (kind === "task_id") taskIds.add(keyId);
          else if (kind === "blocker_task") blockerTaskIds.add(keyId);
          else if (kind === "task") {
            const parsed = Number(keyId);
            if (!Number.isSafeInteger(parsed) || parsed <= 0) return { kind: "resync" };
            refIds.add(parsed);
          } else {
            return { kind: "resync" };
          }
        }
        const pureStateUpdateIds = new Set<string>();
        const createdOrScopeIds = new Set<string>();
        for (const id of taskIds) {
          if (blockerTaskIds.has(id)) pureStateUpdateIds.add(id);
          else createdOrScopeIds.add(id);
        }
        for (const id of blockerTaskIds) {
          if (!taskIds.has(id)) pureStateUpdateIds.add(id);
        }
        const allTaskIds = [...new Set([...taskIds, ...blockerTaskIds])];
        if (allTaskIds.length + refIds.size > MAX_DELTA_TASKS) return { kind: "resync" };
        const tasks = readChangedTasks(this.store, allTaskIds, [...refIds], pureStateUpdateIds, createdOrScopeIds, refIds);
        if (tasks === null || tasks.length === 0) return { kind: "resync" };
        return { kind: "task-state", tasks };
      } catch {
        return { kind: "resync" };
      }
    }
    if (current.activityAt !== prev.activityAt || current.nowAt !== prev.nowAt || current.nowSig !== prev.nowSig) {
      const sameMsNow = current.nowAt === prev.nowAt && current.nowSig !== prev.nowSig;
      try { return readChangedLiveNow(this.store, prev.activityAt, sameMsNow ? "" : prev.nowAt, now); } catch { return { kind: "resync" }; }
    }
    if (current.chatSig !== prev.chatSig) {
      // Handled directly by the approver's `chat` room (`chat-message` delta).
      return { kind: "noop" };
    }
    return { kind: "resync" };
  }
}

/** Fast per-thread fingerprint (1 indexed query) so a chat write in thread A never projects thread B. */
export function threadChatFingerprint(store: Store, threadId: number): string {
  const row = store.handle.prepare(`SELECT
      (SELECT COALESCE(MAX(id), 0) || ':' || COUNT(*) || ':' || COALESCE(SUM(pending), 0) FROM lead_message WHERE thread = ?1) AS msgs,
      (SELECT COALESCE(MAX(id), 0) || ':' || COUNT(*) || ':' || COALESCE(SUM(state IN ('queued','running')), 0) || ':' || COALESCE(MAX(finished_at), '') || ':' || COALESCE(MAX(failure_reason), '') FROM mate_turn WHERE thread = ?1) AS turns,
      (SELECT COUNT(*) || ':' || COALESCE(MAX(id), 0) || ':' || COALESCE(SUM(state <> 'pending'), 0) || ':' || COALESCE(MAX(resolved_at), '') FROM lead_proposal WHERE thread = ?1) AS props,
      (SELECT COUNT(*) || ':' || COALESCE(MAX(revision), 0) || ':' || COALESCE(group_concat(status), '') FROM lead_queue WHERE thread = ?1) AS queue`).get(threadId) as Record<string, unknown> | undefined;
  return `${String(row?.["msgs"] ?? "")}|${String(row?.["turns"] ?? "")}|${String(row?.["props"] ?? "")}|${String(row?.["queue"] ?? "")}`;
}

export type ChatDeltaProjection = {
  sessionId: number;
  threadId: number;
  messages: BrowserMessage[];
  pendingTurnId: number | null;
  version: string;
  failure: string | null;
};

/**
 * Project the current message window for an already-admitted `chat` room viewer using the exact
 * same `leadConversationRows` + `leadBrowserMessages` + `leadChatVersion` pipeline as full `/chat` reads.
 * Caller MUST invoke inside the viewer's `requestContext` after proving `admitted(viewer, threadId)`.
 */
export function projectChatDelta(
  runtime: ServerRuntime,
  who: Who,
  principal: NonNullable<ReturnType<ServerRuntime["leadPrincipal"]>>,
  scope: LeadThreadScope,
  threadId: number,
  now: Date,
): ChatDeltaProjection | null {
  const chatProject = scope.kind === "project" ? scope.key : null;
  const focusTask = scope.kind === "task" ? runtime.taskChatFocus(scope.key, now, who, { mintNonce: false }) : null;
  if (scope.kind === "task" && focusTask === null) return null;
  const enabled = runtime.chatEnablement(chatProject);
  const found = enabled.ok ? runtime.store.activeLeadSession(who.name, enabled.credentialKey) : null;
  const session = found !== null && principal.acceptsCeiling(found.ceilingDigest) && found.approverGeneration === principal.generation ? found : null;
  const rows = runtime.leadConversationRows(who, principal, focusTask, now, chatProject);
  if (rows.thread !== threadId) return null;
  const back = scope.kind === "task" ? taskHref(scope.key) : scope.kind === "project" ? `/chat?project=${encodeURIComponent(scope.key)}` : "/chat";
  const messages = leadBrowserMessages(rows, back, { task: focusTask?.id ?? null, project: chatProject });
  return {
    sessionId: session?.id ?? NOT_STARTED_SESSION,
    threadId,
    messages,
    pendingTurnId: rows.pending?.id ?? null,
    version: leadChatVersion({ ...rows, focusTask }),
    failure: rows.pending === null ? rows.failure : null,
  };
}

/** Stable short digest of a projected `BrowserMessage` for diffing updated cards/queue states. */
export function messageDigest(message: BrowserMessage): string {
  return createHash("sha256").update(JSON.stringify(message)).digest("hex").slice(0, 16);
}
