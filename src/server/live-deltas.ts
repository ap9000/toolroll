/**
 * Server-side delta computation for `/live` SSE rooms (`workspace` and `chat`).
 *
 * Reads existing tables (`engine_dirty`, `housekeeping_cursor`, `service_cursor`,
 * `sqlite_sequence`, `task`, `task_ref`, `task_archive`, `run`, `run_activity`,
 * `agent_now`, `action_ledger`, `lead_message`, `mate_turn`, `lead_proposal`,
 * `lead_queue`, `lead_ask`, `lead_thread`, `decision`) with zero schema migrations.
 *
 * Correctness and access come before speed:
 * - Every query uses primary keys or indexed predicates (no full scans of
 *   `agent_now`, `mate_turn`, `lead_proposal`, `lead_queue` or `lead_thread`).
 * - Whenever dirty history is incomplete/drained, writes mix change categories,
 *   provenance is broken, or continuity cannot be proved, this module returns
 *   `{ kind: "resync" }` so the client performs a full authorized re-read.
 * - Security boundary: every emitted item is filtered against each viewer's live
 *   access predicate (`seesRepo`, `localOwner`, `admitted`) inside `server/live.ts`
 *   right before delivery. Nothing unauthorized ever leaves the server.
 */
import { overlapStamp } from "../file-overlap.js";
import { CHAT_PAGE_MESSAGES, prepareReplyWindow, REPLY_CARDS, REPLY_TASK_FINGERPRINT } from "../lead-reply-status.js";
import { createHash } from "node:crypto";
import type { RunActivity } from "../activity-line.js";
import type { BrowserMessage, BrowserThreadExtra } from "../browser-workspace.js";
import type { ChatReadMark, TaskStateDeltaItem } from "../live-delta.js";
import { queueSlot } from "../lead-queue-order.js";
import { machineChecked } from "../machine-check.js";
import { projectName } from "../project.js";
import { DEFAULT_LIVENESS_MS } from "../runner.js";
import { BUILT_IN, type Statement, type LeadThreadScope, type Store, type TaskState } from "../store.js";
import { runActivityOf } from "../task-activity.js";
import { ENGINE_DIRTY_OVERFLOW_KEY } from "../engine-triggers-schema.js";
import {
  parseWorkspaceRevision,
  WORKSPACE_PLACEMENT_KEY,
  WORKSPACE_REVISION_KEY,
  workspaceCommitTables,
  workspaceWrittenTables,
} from "../workspace-revision.js";
import { leadBrowserMessages, leadChatVersion, NOT_STARTED_SESSION } from "./chat-projection.js";
import { taskHref } from "./http.js";
import type { ServerRuntime } from "./runtime.js";
import type { Who } from "./session.js";

const MAX_DIRTY_ROWS = 32;
const MAX_DELTA_TASKS = 16;
const ENGINE_DIRTY_CURSOR_KEY = "engine-dirty:v1";

const CHAT_ONLY_TABLES: ReadonlySet<string> = new Set([
  "lead_message",
  "lead_turn_page_ref",
  "mate_turn",
  "lead_proposal",
  "lead_queue",
  "lead_ask",
  "lead_thread",
  "thread_read",
  "thread_pin",
  "thread_aside",
  "decision_anchor",
]);
const CHAT_READ_AUDIT_ACTION = "chat thread read";
const CHAT_AND_AUDIT_TABLES: ReadonlySet<string> = new Set([
  ...CHAT_ONLY_TABLES,
  "action_ledger", "action_ledger:chat-read",
]);
const CHAT_WATCH_TABLES: ReadonlySet<string> = new Set([
  ...CHAT_ONLY_TABLES,
  "task", "task:meta", "task_ref", "task_act", "task_scope", "run", "run_check", "hold",
  "decision", "task_archive", "proof_verdict", "proof_acceptance", "finding", "finding_answer",
]);
const LIVE_NOW_TABLES: ReadonlySet<string> = new Set([
  "run_activity",
  "agent_now",
]);
const TASK_STATE_TABLES: ReadonlySet<string> = new Set([
  "task",
  "task_archive",
  "notification",
  "notification_actor",
  "task_act",
  "hold",
  "task_steer",
  "pending_agent_change",
  "task_replacement",
  "route_exposure",
  "route_exposure_event",
  "route_trial_reservation",
  "coordinator_event",
]);

export type WorkspaceWatermark = {
  rev: number | null;
  dirtySeq: number;
  dirtyDrained: number;
  overflow: string;
  placement: string;
  ledgerMax: number;
  leadMsgMax: number;
  leadThreadMax: number;
  liveNowSig: string;
  liveNowByRun: Map<number, string>;
};

/** Shared wave prepared ONCE per `workspace` change tick, then filtered per viewer in `viewerFrame`. */
export type WorkspaceWave =
  | { kind: "noop"; readers?: Set<string> }
  | { kind: "resync" }
  | { kind: "task-state"; tasks: TaskStateDeltaItem[] }
  | {
      kind: "task-now";
      backend: string;
      taskRef: number;
      repo: string | null;
      taskId: string;
      rootId: string;
      runId: number;
      activityFor: (localLive: boolean) => RunActivity;
    };

/**
 * Indexed single-statement watermark read: zero scans of `agent_now`, `mate_turn`,
 * `lead_proposal`, `lead_queue`, `lead_thread`, `claim`, `runner`, or `thread_read`.
 * Open runs use partial index `run_live_open` (`WHERE outcome IS NULL AND id > 0`) with PK joins,
 * and hash every `runActivityOf` / `projectNow` input plus live claim and worker liveness (N4/N5).
 */
export const WATERMARK_SQL = `SELECT
  COALESCE((SELECT CAST(value AS INTEGER) FROM service_cursor WHERE key = '${WORKSPACE_REVISION_KEY}'), 0) AS rev,
  COALESCE((SELECT MAX(seq) FROM engine_dirty), 0) AS dirty_max,
  COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'engine_dirty'), 0) AS dirty_head,
  COALESCE((SELECT CAST(value AS INTEGER) FROM housekeeping_cursor WHERE key = '${ENGINE_DIRTY_CURSOR_KEY}'), 0) AS dirty_drained,
  COALESCE((SELECT value FROM housekeeping_cursor WHERE key = '${ENGINE_DIRTY_OVERFLOW_KEY}'), '0') AS overflow,
  COALESCE((SELECT CAST(value AS TEXT) FROM service_cursor WHERE key = '${WORKSPACE_PLACEMENT_KEY}'), '0') AS placement,
  COALESCE((SELECT MAX(id) FROM action_ledger), 0) AS ledger_max,
  COALESCE((SELECT MAX(id) FROM lead_message), 0) AS lead_msg_max,
  COALESCE((SELECT MAX(id) FROM lead_thread), 0) AS lead_thread_max,
  COALESCE((SELECT group_concat(sig, char(10)) FROM (
    SELECT r.id || '|' || json_array(
      EXISTS(SELECT 1 FROM claim c WHERE c.lease_id = r.lease_id AND c.task_ref = r.task_ref AND c.released_at IS NULL AND c.expires_at > ?1),
      COALESCE((SELECT w.heartbeat_at > ?2 FROM runner w WHERE w.name = r.runner), 1),
      a.at, a.kind,
      n.run, n.attempt_key, n.state, n.state_at, n.transcript_at, n.stuck_at,
      n.said, n.said_note, n.said_at, n.blocked_on,
      n.plan_json, n.plan_at, n.step_text, n.step_at,
      n.intent_text, n.intent_item, n.intent_at,
      ${overlapStamp("r.id")},
      n.diff_files, n.tool_kind, n.tool_at, n.question_note
    ) AS sig
    FROM run r
    LEFT JOIN run_activity a ON a.run = r.id
    LEFT JOIN agent_now n ON n.task_ref = r.task_ref AND n.run = r.id AND n.attempt_key = r.attempt_key
    WHERE r.outcome IS NULL AND r.id > 0
    ORDER BY r.id ASC
  )), '') AS live_now_sig`;

function parseLiveNowByRun(raw: string): Map<number, string> {
  const out = new Map<number, string>();
  if (raw === "") return out;
  for (const entry of raw.split("\n")) {
    const cut = entry.indexOf("|");
    if (cut <= 0) continue;
    const runId = Number(entry.slice(0, cut));
    if (Number.isSafeInteger(runId) && runId > 0) out.set(runId, entry);
  }
  return out;
}

function readWorkspaceWatermark(store: Store, now: Date): WorkspaceWatermark {
  const nowIso = now.toISOString();
  const aliveIso = new Date(now.getTime() - DEFAULT_LIVENESS_MS).toISOString();
  const row = store.handle.prepare(WATERMARK_SQL).get(nowIso, aliveIso) as Record<string, unknown> | undefined;
  const revRaw = Number(row?.["rev"] ?? NaN);
  const dirtyMax = Number(row?.["dirty_max"] ?? 0);
  const dirtyHead = Number(row?.["dirty_head"] ?? 0);
  const liveNowSig = String(row?.["live_now_sig"] ?? "");
  return {
    rev: Number.isSafeInteger(revRaw) && revRaw >= 0 ? revRaw : null,
    dirtySeq: Math.max(dirtyMax, dirtyHead),
    dirtyDrained: Number(row?.["dirty_drained"] ?? 0),
    overflow: String(row?.["overflow"] ?? "0"),
    placement: String(row?.["placement"] ?? "0"),
    ledgerMax: Number(row?.["ledger_max"] ?? 0),
    leadMsgMax: Number(row?.["lead_msg_max"] ?? 0),
    leadThreadMax: Number(row?.["lead_thread_max"] ?? 0),
    liveNowSig,
    liveNowByRun: parseLiveNowByRun(liveNowSig),
  };
}

/**
 * Resolve family roots, repos, states and archive status for up to MAX_DELTA_TASKS changed
 * task ids or ref ids in one query, enforcing the exact same-project and revision-brief
 * provenance constraints of `store.ts:taskFamilyOf`. Any broken provenance, cross-repo
 * parent, missing ref, deleted task, or cycle fails closed (`null` -> `resync`).
 */
function readChangedTasks(
  store: Store,
  taskIds: readonly string[],
  refIds: readonly number[],
  pureStateUpdateIds: ReadonlySet<string>,
  createdOrScopeIds: ReadonlySet<string>,
  refDirtyIds: ReadonlySet<number>,
): TaskStateDeltaItem[] | null {
  const idSet = new Set(taskIds);
  const refSet = new Set(refIds);
  const items: TaskStateDeltaItem[] = [];
  if (idSet.size === 0 && refSet.size === 0) return [];
  const rows = store.handle.prepare(`WITH RECURSIVE target_tasks(task_id, ref_id) AS (
      SELECT t.id, tr.id
        FROM task t
        LEFT JOIN task_ref tr ON tr.backend = ?3 AND tr.external_id = t.id
        WHERE t.id IN (SELECT value FROM json_each(?1))
      UNION
      SELECT tr.external_id, tr.id
        FROM task_ref tr
        WHERE tr.backend = ?3 AND tr.id IN (SELECT value FROM json_each(?2))
    ),
    anc(ext, cur_ext, cur_ref, repo, depth, broken, trail) AS (
      SELECT tt.task_id, tr.external_id, tr.id, tr.repo, 0,
             CASE WHEN tr.revision_of IS NOT NULL AND (p.id IS NULL OR sr.task_ref IS NOT p.id) THEN 1 ELSE 0 END,
             ',' || tr.external_id || ','
        FROM target_tasks tt
        JOIN task_ref tr ON tr.backend = ?3 AND tr.external_id = tt.task_id
        LEFT JOIN task_ref p ON p.backend = ?3 AND p.external_id = tr.revision_of AND p.repo IS tr.repo
        LEFT JOIN artifact br ON br.id = tr.revision_brief_artifact AND br.kind = 'revision-brief'
        LEFT JOIN run sr ON sr.id = br.run
      UNION ALL
      SELECT anc.ext, p.external_id, p.id, p.repo, anc.depth + 1,
             CASE WHEN p.revision_of IS NOT NULL AND (gp.id IS NULL OR gsr.task_ref IS NOT gp.id) THEN 1 ELSE 0 END,
             anc.trail || p.external_id || ','
        FROM anc
        JOIN task_ref cur ON cur.id = anc.cur_ref
        JOIN task_ref p ON p.backend = ?3 AND p.external_id = cur.revision_of AND p.repo IS cur.repo
        JOIN artifact br ON br.id = cur.revision_brief_artifact AND br.kind = 'revision-brief'
        JOIN run sr ON sr.id = br.run AND sr.task_ref = p.id
        LEFT JOIN task_ref gp ON gp.backend = ?3 AND gp.external_id = p.revision_of AND gp.repo IS p.repo
        LEFT JOIN artifact gbr ON gbr.id = p.revision_brief_artifact AND gbr.kind = 'revision-brief'
        LEFT JOIN run gsr ON gsr.id = gbr.run
        WHERE anc.broken = 0 AND cur.revision_of IS NOT NULL AND anc.depth < 63
          AND instr(anc.trail, ',' || p.external_id || ',') = 0
    ),
    roots AS (
      SELECT a.ext, a.cur_ext AS root, a.broken, a.depth, rtr.revision_of AS root_rev_of, rtr.repo AS root_repo
        FROM anc a
        JOIN task_ref rtr ON rtr.id = a.cur_ref
        WHERE a.depth = (SELECT MAX(depth) FROM anc b WHERE b.ext = a.ext)
    )
    SELECT tt.task_id, r.root AS root_id, r.broken AS root_broken, r.depth AS root_depth,
           r.root_rev_of, r.root_repo,
           t.state, t.updated_at, tr.id AS ref_id, tr.repo,
           EXISTS(SELECT 1 FROM task_archive ta WHERE ta.task_ref = tr.id) AS archived,
           EXISTS(SELECT 1 FROM task_edge te WHERE te.blocker = tt.task_id) AS has_dependents
      FROM target_tasks tt
      LEFT JOIN task t ON t.id = tt.task_id
      LEFT JOIN task_ref tr ON tr.backend = ?3 AND tr.external_id = tt.task_id
      LEFT JOIN roots r ON r.ext = tt.task_id`).all(JSON.stringify([...idSet]), JSON.stringify([...refSet]), BUILT_IN) as Record<string, unknown>[];

  const seenIds = new Set<string>();
  const seenRefs = new Set<number>();
  for (const row of rows) {
    const taskId = String(row["task_id"]);
    if (seenIds.has(taskId)) continue;
    seenIds.add(taskId);
    const refId = row["ref_id"] == null ? null : Number(row["ref_id"]);
    if (refId === null) return null;
    seenRefs.add(refId);
    // Fail closed on any broken provenance, cross-repo ancestry, cycle, deleted task, or blocker with dependents.
    if (row["root_id"] == null || Number(row["root_broken"] ?? 1) !== 0 || Number(row["root_depth"] ?? 63) >= 63 || row["root_rev_of"] != null) {
      return null;
    }
    if (Number(row["has_dependents"] ?? 0) === 1) return null;
    const repo = row["repo"] == null ? null : String(row["repo"]);
    const rootRepo = row["root_repo"] == null ? null : String(row["root_repo"]);
    if (repo !== rootRepo) return null;
    const rawState = row["state"];
    if (rawState == null) return null;
    const rootId = String(row["root_id"]);
    const project = repo === null ? null : projectName(repo);
    const archived = Number(row["archived"] ?? 0) === 1;
    const state = String(rawState) as TaskState;
    const updatedAt = String(row["updated_at"] ?? "");
    const touchedByRef = refDirtyIds.has(refId);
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
  // Missing task or ref (e.g. deleted) fails closed to resync.
  for (const taskId of idSet) {
    if (!seenIds.has(taskId)) return null;
  }
  for (const refId of refSet) {
    if (!seenRefs.has(refId)) return null;
  }
  return items.length > MAX_DELTA_TASKS ? null : items;
}

/**
 * Read `engine_dirty` rows in `(prev.dirtySeq, current.dirtySeq]` only when complete,
 * contiguous history is provably retained (no drain past `prev.dirtySeq`, no deleted gaps).
 */
function readContiguousDirtyTasks(store: Store, prev: WorkspaceWatermark, current: WorkspaceWatermark): WorkspaceWave {
  if (current.dirtyDrained > prev.dirtySeq) return { kind: "resync" };
  if (current.dirtySeq <= prev.dirtySeq) return { kind: "resync" };
  const expected = current.dirtySeq - prev.dirtySeq;
  if (expected > MAX_DIRTY_ROWS) return { kind: "resync" };
  try {
    const rows = store.handle.prepare(
      "SELECT seq, kind, key_id FROM engine_dirty WHERE seq > ? AND seq <= ? ORDER BY seq ASC LIMIT ?",
    ).all(prev.dirtySeq, current.dirtySeq, MAX_DIRTY_ROWS + 1) as Record<string, unknown>[];
    if (rows.length !== expected) return { kind: "resync" };
    if (Number(rows[0]?.["seq"]) !== prev.dirtySeq + 1 || Number(rows.at(-1)?.["seq"]) !== current.dirtySeq) {
      return { kind: "resync" };
    }
    const taskIds = new Set<string>();
    const blockerTaskIds = new Set<string>();
    const refIds = new Set<number>();
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      if (Number(row["seq"]) !== prev.dirtySeq + 1 + i) return { kind: "resync" };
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
    const tasks = readChangedTasks(store, allTaskIds, [...refIds], pureStateUpdateIds, createdOrScopeIds, refIds);
    if (tasks === null || tasks.length === 0) return { kind: "resync" };
    // Verify any `action_ledger` rows written in this window are strictly the `task` trigger's
    // own `'task state changed'` audit rows for these exact tasks (and every pure state update
    // actually moved `task.state`, never a priority-only update).
    if (current.ledgerMax < prev.ledgerMax) return { kind: "resync" };
    if (pureStateUpdateIds.size > 0) {
      if (current.ledgerMax === prev.ledgerMax) return { kind: "resync" };
      const ledgerRows = store.handle.prepare(
        "SELECT action, task_id FROM action_ledger WHERE id > ?1 AND id <= ?2",
      ).all(prev.ledgerMax, current.ledgerMax) as Record<string, unknown>[];
      const allowedIds = new Set(tasks.map(one => one.taskId));
      const stateMovedIds = new Set<string>();
      for (const row of ledgerRows) {
        const tid = row["task_id"] == null ? null : String(row["task_id"]);
        if (String(row["action"]) !== "task state changed" || tid === null || !allowedIds.has(tid)) {
          return { kind: "resync" };
        }
        stateMovedIds.add(tid);
      }
      for (const id of pureStateUpdateIds) {
        if (!stateMovedIds.has(id)) return { kind: "resync" };
      }
    } else if (current.ledgerMax !== prev.ledgerMax) {
      return { kind: "resync" };
    }
    return { kind: "task-state", tasks };
  } catch {
    return { kind: "resync" };
  }
}

/**
 * Resolve the single open run whose `run_activity` or `agent_now` moved, verifying:
 * - the set of open runs itself did not change (a new or finished run resyncs),
 * - exactly one run's live-now signature changed,
 * - the run holds the task's current live lease (`task-views.ts:370`),
 * - the task's family provenance (`store.taskFamilyOf`) is intact and same-project,
 * - the run belongs to `family.current` and is not `machineChecked`.
 */
function readChangedLiveNow(
  store: Store,
  prevByRun: ReadonlyMap<number, string>,
  nextByRun: ReadonlyMap<number, string>,
  now: Date,
): WorkspaceWave {
  if (prevByRun.size !== nextByRun.size) return { kind: "resync" };
  let changedRunId: number | null = null;
  for (const [runId, sig] of nextByRun) {
    const before = prevByRun.get(runId);
    if (before === undefined) return { kind: "resync" };
    if (before === sig) continue;
    if (changedRunId !== null) return { kind: "resync" };
    changedRunId = runId;
  }
  if (changedRunId === null) return { kind: "resync" };
  const run = store.getRun(changedRunId);
  if (run === null || run.outcome !== null) return { kind: "resync" };
  // Prove live lease matching both `store.liveRuns(now)` and `task-views.ts` (`currentLiveLease`).
  const liveClaim = store.handle.prepare(
    "SELECT 1 FROM claim WHERE lease_id = ? AND task_ref = ? AND released_at IS NULL AND expires_at > ?",
  ).get(run.leaseId, run.taskRef, now.toISOString());
  if (liveClaim === undefined || store.currentLiveLease(run.taskRef, now) !== run.leaseId) return { kind: "resync" };
  // N1: prove exact backend (`built-in`), task_ref, external_id, and repo of this run before projecting activity.
  const ref = store.refForId(run.taskRef);
  if (ref === null || ref.backend !== BUILT_IN) return { kind: "resync" };
  const family = store.taskFamilyOf(ref.externalId, null, true);
  if (family === null || family.problem !== null) return { kind: "resync" };
  if (family.current.refId !== ref.id || family.current.id !== ref.externalId || family.current.repo !== ref.repo) {
    return { kind: "resync" };
  }
  if (family.root.repo !== ref.repo || family.versions.some(one => one.repo !== ref.repo)) return { kind: "resync" };
  if (machineChecked(store, ref.externalId)) return { kind: "resync" };
  let plain: RunActivity | null = null;
  return {
    kind: "task-now",
    backend: ref.backend,
    taskRef: ref.id,
    repo: ref.repo,
    taskId: ref.externalId,
    rootId: family.root.id,
    runId: run.id,
    activityFor: (localLive: boolean) => {
      if (localLive) return runActivityOf(store, run, now, true);
      return plain ??= runActivityOf(store, run, now, false);
    },
  };
}

/** Verify a pure chat write only touched main `lead` threads (so sidebar `workspace.chats` project/task links did not move). */
function leadThreadOnlyChatWrite(
  store: Store,
  prev: WorkspaceWatermark,
  current: WorkspaceWatermark,
  tables: ReadonlySet<string>,
): boolean {
  if (!tables.has("lead_message") && !tables.has("lead_thread")) return true;
  // Closing or modifying an existing thread without inserting a message can affect `chats` / `earlier`.
  if (tables.has("lead_thread") && current.leadMsgMax <= prev.leadMsgMax && current.leadThreadMax <= prev.leadThreadMax) {
    return false;
  }
  if (current.leadThreadMax > prev.leadThreadMax) {
    const nonLeadThreads = Number((store.handle.prepare(
      "SELECT COUNT(*) AS n FROM lead_thread WHERE id > ? AND id <= ? AND (scope_kind <> 'lead' OR closed_at IS NOT NULL)",
    ).get(prev.leadThreadMax, current.leadThreadMax) as { n?: number } | undefined)?.n ?? 1);
    if (nonLeadThreads > 0) return false;
  }
  if (tables.has("lead_message")) {
    if (current.leadMsgMax <= prev.leadMsgMax) return false;
    const nonLeadMsgs = Number((store.handle.prepare(
      "SELECT COUNT(*) AS n FROM lead_message m JOIN lead_thread t ON t.id = m.thread WHERE m.id > ? AND m.id <= ? AND (t.scope_kind <> 'lead' OR t.closed_at IS NOT NULL)",
    ).get(prev.leadMsgMax, current.leadMsgMax) as { n?: number } | undefined)?.n ?? 1);
    if (nonLeadMsgs > 0) return false;
  }
  return true;
}

/**
 * Tracks workspace write watermarks so `workspace` and `chat` rooms classify each bus tick
 * using indexed queries and in-process table provenance, failing closed to `resync` whenever
 * dirty history is incomplete or writes mix categories.
 */
export class WorkspaceDeltaTracker {
  private last: WorkspaceWatermark | null = null;
  private lastChatRev: number | null = null;
  private cached: { revision: string | null; nowMs: number; watermark: WorkspaceWatermark } | null = null;

  constructor(private readonly store: Store) {}

  private read(revision: string | null, now: Date): WorkspaceWatermark {
    const nowMs = now.getTime();
    if (revision !== null && this.cached !== null && this.cached.revision === revision && this.cached.nowMs === nowMs) {
      return this.cached.watermark;
    }
    const watermark = readWorkspaceWatermark(this.store, now);
    this.cached = { revision, nowMs, watermark };
    return watermark;
  }

  /** Capture baseline when the first workspace viewer joins. */
  ensureBaseline(revision: string | null, now: Date = new Date()): void {
    if (this.last !== null) return;
    try {
      const current = this.read(revision, now);
      this.last = current;
      this.lastChatRev ??= current.rev;
    } catch { /* fallback to resync on next change */ }
  }

  reset(): void {
    this.last = null;
    this.cached = null;
  }

  /**
   * Whether any chat-affecting table (`lead_message`, `mate_turn`, `lead_proposal`,
   * `lead_queue`, `lead_ask`, `lead_thread`, `thread_read`, `decision`) may have changed since last check.
   * Uses the in-process table write log first (0 SQL on non-chat writes) and falls back
   * to `true` for cross-process writes so each open chat viewer checks its own indexed fingerprint.
   */
  chatChanged(revision: string | null, now: Date = new Date()): boolean {
    try {
      const curRev = parseWorkspaceRevision(revision) ?? this.read(revision, now).rev;
      if (this.lastChatRev === null || curRev === null) {
        this.lastChatRev = curRev;
        return true;
      }
      if (curRev <= this.lastChatRev) return false;
      const tables = workspaceWrittenTables(this.store.handle, this.lastChatRev, curRev);
      this.lastChatRev = curRev;
      if (tables === null) return true;
      for (const table of tables) {
        if (CHAT_WATCH_TABLES.has(table)) return true;
      }
      return false;
    } catch {
      return true;
    }
  }

  /** Initialize chat revision baseline when the first chat viewer joins (without triggering a spurious delta). */
  ensureChatBaseline(revision: string | null, now: Date = new Date()): void {
    if (this.lastChatRev !== null) return;
    try {
      this.lastChatRev = parseWorkspaceRevision(revision) ?? this.read(revision, now).rev;
    } catch { /* next tick checks */ }
  }

  /** Classify what changed since the previous emitted `workspace` wave. */
  advance(revision: string | null, expiryCrossed: boolean, now: Date): WorkspaceWave {
    let current: WorkspaceWatermark;
    try { current = this.read(revision, now); } catch { this.last = null; return { kind: "resync" }; }
    const prev = this.last;
    // Every path below either returns a complete delta representing all changes in (prev, current]
    // or returns `{ kind: "resync" }`, so advancing `this.last` never skips an unrepresented change
    // (including when a crossed expiry boundary coincides with a write, N5).
    this.last = current;
    if (expiryCrossed || prev === null) return { kind: "resync" };
    if (current.overflow !== prev.overflow || current.placement !== prev.placement) return { kind: "resync" };

    const dirtyMoved = current.dirtySeq !== prev.dirtySeq || current.dirtyDrained !== prev.dirtyDrained;
    const liveNowMoved = current.liveNowSig !== prev.liveNowSig;
    const ledgerMoved = current.ledgerMax !== prev.ledgerMax;

    const commits = prev.rev !== null && current.rev !== null && current.rev > prev.rev
      ? workspaceCommitTables(this.store.handle, prev.rev, current.rev)
      : null;

    // N4: when per-transaction table provenance is unavailable (cross-process write, ring overflow,
    // script exec, or placement bump), fail closed to resync rather than guessing single-category scope.
    if (commits === null || commits.length === 0) return { kind: "resync" };

    // An opening can mark the finished run in the same commit. Its HTTP audits alone change no badge.
    if (!dirtyMoved && !liveNowMoved) {
      const readers = new Set<string>();
      const receipts = commits.every(tx => {
        let opened = false;
        for (const tag of tx) {
          if (tag.startsWith("thread_read:")) { readers.add(tag.slice("thread_read:".length)); opened = true; }
          else if (tag !== "action_ledger:chat-read" && tag !== "agent_seen") return false;
        }
        return opened || !tx.has("agent_seen");
      });
      if (receipts) return { kind: "noop", readers };
    }
    const allChat = commits.every(tx => tx.size > 0 && [...tx].every(t => CHAT_AND_AUDIT_TABLES.has(t) || t.startsWith("thread_read:")));
    const allLiveNow = commits.every(tx => tx.size > 0 && [...tx].every(t => LIVE_NOW_TABLES.has(t)));
    const allTaskState = commits.every(tx => tx.size > 0
      && (tx.has("task") || tx.has("task_archive"))
      && [...tx].every(t => TASK_STATE_TABLES.has(t)));

    if (allChat && !dirtyMoved && !liveNowMoved) {
      try {
        if (ledgerMoved) {
          if (current.ledgerMax < prev.ledgerMax) return { kind: "resync" };
          const ledgerRows = this.store.handle.prepare(
            "SELECT action, task_id, run_id, source FROM action_ledger WHERE id > ?1 AND id <= ?2",
          ).all(prev.ledgerMax, current.ledgerMax) as Record<string, unknown>[];
          if (ledgerRows.length === 0 || ledgerRows.some(row =>
            String(row["action"]) !== CHAT_READ_AUDIT_ACTION
            || row["task_id"] != null
            || row["run_id"] != null
            || String(row["source"]) !== "request",
          )) {
            return { kind: "resync" };
          }
        }
        const union = new Set<string>();
        for (const tx of commits) for (const t of tx) union.add(t);
        return leadThreadOnlyChatWrite(this.store, prev, current, union) ? { kind: "noop" } : { kind: "resync" };
      } catch {
        return { kind: "resync" };
      }
    }
    if (allLiveNow && !dirtyMoved && !ledgerMoved && liveNowMoved) {
      try { return readChangedLiveNow(this.store, prev.liveNowByRun, current.liveNowByRun, now); } catch { return { kind: "resync" }; }
    }
    if (allTaskState && !liveNowMoved && dirtyMoved) {
      return readContiguousDirtyTasks(this.store, prev, current);
    }
    // Mixed categories, non-state task updates (`task:meta`), or untracked tables: fail closed to resync.
    return { kind: "resync" };
  }
}

/**
 * Indexed per-thread chat fingerprint (zero table scans; captures message edits,
 * turn state/steps, proposal states/outcomes, asks, exact `queueSlot` queue order,
 * and referenced decision states). Merge the four ordered mate_turn_live ranges
 * so SQLite can stop at 16 instead of sorting the entire turn history.
 */
export const THREAD_CHAT_FINGERPRINT_SQL = `WITH ${REPLY_CARDS}
SELECT
  (SELECT COALESCE(MAX(id), 0) || ':' || COUNT(*) || ':' || COALESCE(SUM(pending), 0) || ':' || COALESCE(SUM(chars), 0)
     FROM visible) AS msgs,
  (SELECT COALESCE(MAX(id),0) || ':' || COALESCE(SUM(revision),0) FROM pages) AS pages,
  (SELECT COALESCE(group_concat(id || ':' || state || ':' || steps || ':' || COALESCE(finished_at, '') || ':' || COALESCE(failure_reason, '')), '')
     FROM (${["queued", "running", "answered", "failed"].map(state => `
       SELECT id, state, steps, finished_at, failure_reason FROM mate_turn
       WHERE approver=?5 AND state='${state}' AND thread=?1`).join(" UNION ALL ")}
       ORDER BY id DESC LIMIT 16)) AS turns,
  (SELECT COALESCE(group_concat(id || ':' || state || ':' || COALESCE(resolved_at, '') || ':' || length(COALESCE(outcome_json, '')) || ':' || COALESCE(crew, '')), '')
     FROM (SELECT id, state, resolved_at, outcome_json, crew
             FROM cards ORDER BY id ASC)) AS props,
  ${REPLY_TASK_FINGERPRINT} AS tasks,
  (SELECT COALESCE(MAX(turn), 0) || ':' || COUNT(*) FROM lead_ask WHERE thread = ?1) AS asks,
  (SELECT COALESCE(group_concat(message || ':' || status || ':' || revision || ':' || COALESCE(error, '')), '')
     FROM (SELECT message, status, revision, error
             FROM lead_queue q WHERE q.approver = ?5 AND q.thread = ?1
             ORDER BY ${queueSlot("q")})) AS queue,
  (SELECT COALESCE(group_concat(d.id || ':' || d.state || ':' || COALESCE(d.choice, '') || ':' || COALESCE(d.superseded_reason, '')), '')
     FROM cards p JOIN decision d ON d.id = json_extract(p.payload_json, '$.decision')
     CROSS JOIN run b ON b.id=d.run CROSS JOIN task_ref r ON r.id=b.task_ref
     WHERE p.kind = 'answer' AND r.repo IN (SELECT value FROM json_each(?4))) AS decisions,
  (SELECT COALESCE(MAX(id), 0) || ':' || COUNT(*) || ':' || COALESCE(SUM(revision), 0) || ':' || COALESCE(MAX(refreshed_at), '')
     FROM thread_pin WHERE thread_key = 'lead:' || CAST(?1 AS INTEGER)) AS pins,
  (SELECT COALESCE(MAX(id), 0) || ':' || COUNT(*) || ':' || COALESCE(SUM(length(text)), 0)
     FROM thread_aside WHERE thread_key = 'lead:' || CAST(?1 AS INTEGER)) AS asides,
  (SELECT COALESCE(MAX(id), 0) || ':' || COUNT(*) || ':' || COALESCE(MAX(COALESCE(dismissed_at, '')), '')
     FROM decision_anchor WHERE thread_key = 'lead:' || CAST(?1 AS INTEGER)) AS anchors,
  (SELECT COALESCE(last_read_key || char(31) || last_read_at, '')
     FROM thread_read WHERE thread_key = 'lead:' || CAST(?1 AS INTEGER) AND account = ?5) AS read_mark`;

export type ThreadChatFingerprints = {
  content: string;
  readMarkRaw: string;
  readMark: ChatReadMark | null;
};

const threadStatements = new WeakMap<Store, { query: Statement; window: ReturnType<typeof prepareReplyWindow> }>();

/** Fast indexed per-thread fingerprint split into content vs per-person read mark (N7). */
export function threadChatFingerprints(store: Store, threadId: number, approver: string, repos: readonly string[]): ThreadChatFingerprints {
  let statements = threadStatements.get(store);
  if (!statements) {
    statements = {
      query: store.handle.prepare(THREAD_CHAT_FINGERPRINT_SQL),
      window: prepareReplyWindow(store, thread => store.listVisibleLeadMessages(thread, CHAT_PAGE_MESSAGES)),
    };
    threadStatements.set(store, statements);
  }
  const { messages, cards } = statements.window(threadId);
  const row = statements.query.get(threadId, messages, cards, JSON.stringify(repos), approver);
  const content = `${String(row?.["tasks"] ?? "")}|${String(row?.["msgs"] ?? "")}|${String(row?.["pages"] ?? "")}|${String(row?.["turns"] ?? "")}|${String(row?.["props"] ?? "")}|${String(row?.["asks"] ?? "")}|${String(row?.["queue"] ?? "")}|${String(row?.["decisions"] ?? "")}|${String(row?.["pins"] ?? "")}|${String(row?.["asides"] ?? "")}|${String(row?.["anchors"] ?? "")}`;
  const readMarkRaw = String(row?.["read_mark"] ?? "");
  const sep = readMarkRaw.indexOf("\u001f");
  const readMark: ChatReadMark | null = sep > 0
    ? { key: readMarkRaw.slice(0, sep), at: readMarkRaw.slice(sep + 1) }
    : null;
  return { content, readMarkRaw, readMark };
}

/** Fast indexed per-thread fingerprint so a chat write in thread A never projects thread B. */
export function threadChatFingerprint(store: Store, threadId: number, approver: string, repos: readonly string[] = []): string {
  return threadChatFingerprints(store, threadId, approver, repos).content;
}

export type ChatDeltaProjection = {
  sessionId: number;
  threadId: number | null;
  messages: BrowserMessage[];
  pendingTurnId: number | null;
  version: string;
  failure: string | null;
  readMark: ChatReadMark | null;
  older?: string | null;
  extras?: BrowserThreadExtra[];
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
  threadId: number | null,
  now: Date,
  includeTimeline = false,
): ChatDeltaProjection | null {
  const chatProject = scope.kind === "project" ? scope.key : null;
  const focusTask = scope.kind === "task" ? runtime.taskChatFocus(scope.key, now, who, { mintNonce: false }) : null;
  if (scope.kind === "task" && focusTask === null) return null;
  const enabled = runtime.chatEnablement(chatProject, () => who.via === "cookie" && scope.kind === "lead" && principal.allProjects && runtime.store.isInstanceOperator(who.name));
  const found = enabled.ok ? runtime.store.activeLeadSession(who.name, enabled.credentialKey) : null;
  const session = found !== null && principal.acceptsCeiling(found.ceilingDigest) && found.approverGeneration === principal.generation ? found : null;
  const rows = runtime.leadConversationRows(who, principal, focusTask, now, chatProject, null, includeTimeline);
  if (rows.thread !== threadId) return null;
  // Matches `server/chat.ts:2063` (lead thread uses `back = null`, project uses `/chat?project=...`, docked task uses `taskHref`).
  const back = scope.kind === "task" ? taskHref(scope.key) : scope.kind === "project" ? `/chat?project=${encodeURIComponent(scope.key)}` : null;
  const messages = leadBrowserMessages(rows, back, { task: focusTask?.id ?? null, project: chatProject });
  return {
    sessionId: session?.id ?? NOT_STARTED_SESSION,
    threadId,
    messages,
    pendingTurnId: rows.pending?.id ?? null,
    version: leadChatVersion({ ...rows, focusTask }),
    failure: rows.pending === null ? rows.failure : null,
    readMark: rows.readMark,
    ...(includeTimeline ? { older: rows.older, extras: rows.extras } : {}),
  };
}

/** Stable short digest of a projected `BrowserMessage` for diffing updated cards/queue states. */
export function messageDigest(message: BrowserMessage): string {
  return createHash("sha256").update(JSON.stringify(message)).digest("hex").slice(0, 16);
}
