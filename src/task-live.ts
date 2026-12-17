/**
 * The live task page (live tasks): a task open in several browsers stays the
 * same in all of them, and each shows who else has it open. The same design
 * as the live canvas (flow-live.ts):
 *
 * - A change nudge. When the live bus says the workspace was written
 *   (live-bus.ts), one indexed read keyed by the task family's root takes
 *   the family's fingerprint (its versions' states, runs, decisions,
 *   progress checkpoints, what the agent did last, and whether each live
 *   run's worker still answers); when it changed, every open page hears
 *   "change" and reads the task again the usual way. The nudge carries no
 *   task data. With nothing written, an open page costs no reads; a
 *   30-second check heals a missed signal (and notices a lapsed worker).
 * - Who's here. Everyone else with the task open, by name, one line per
 *   person however many pages they have. Memory only; it goes when the page
 *   closes or hides.
 *
 * Streams are refresh hints only: nothing here writes, and a page that can't
 * keep one open reads itself on its usual beat.
 */
import { createHash } from "node:crypto";
import type { RunActivity } from "./activity-line.js";
import { createLiveRooms, type LiveRoomOptions, type LiveRooms, type LiveViewer } from "./live-bus.js";
import { DEFAULT_LIVENESS_MS } from "./runner.js";
import { BUILT_IN, type Run, type Store } from "./store.js";
import { runActivityOf } from "./task-activity.js";

export type TaskViewer = LiveViewer & {
  /** Local owner on this computer: matches task-views.ts `localLive` gate for live command text. */
  localOwner?: boolean;
};

export type TaskFingerprintParts = {
  /** Combined 16-hex digest over the whole family (identical to taskFingerprint). */
  at: string;
  /** Digest of structural columns (tasks, runs, decisions, progress checkpoints, ledger). */
  structural: string;
  /** Digest of live-now columns (run_activity, agent_now, worker liveness). */
  now: string;
};

const shortHash = (values: readonly unknown[]): string =>
  createHash("sha256").update(values.map(String).join("|")).digest("hex").slice(0, 16);

/** What changes when anything on the task page changes: one read over the family, split into structural vs live-now digests. */
export function taskFingerprintParts(store: Store, root: string, now: Date, livenessMs = DEFAULT_LIVENESS_MS): TaskFingerprintParts | null {
  const row = store.handle.prepare(`WITH RECURSIVE family(ref, ext, depth) AS (
      SELECT id, external_id, 0 FROM task_ref WHERE backend = ?3 AND external_id = ?1
      UNION
      SELECT child.id, child.external_id, family.depth + 1 FROM family
        JOIN task_ref child ON child.backend = ?3 AND child.revision_of = family.ext WHERE family.depth < 63
    )
    SELECT (SELECT count(*) || ':' || group_concat(t.state || '@' || t.updated_at, ',') FROM family JOIN task t ON t.id = family.ext) AS tasks,
      (SELECT count(*) || ':' || coalesce(max(r.id), 0) || ':' || coalesce(sum(r.outcome IS NULL), 0) || ':' || coalesce(max(coalesce(r.finished_at, r.started_at)), '') || ':' || coalesce(group_concat(r.phase), '')
         FROM run r WHERE r.task_ref IN (SELECT ref FROM family)) AS runs,
      (SELECT count(*) || ':' || coalesce(max(d.id), 0) || ':' || coalesce(sum(d.state = 'answered'), 0) FROM decision d JOIN run r ON r.id = d.run WHERE r.task_ref IN (SELECT ref FROM family)) AS decisions,
      (SELECT coalesce(max(c.id), 0) FROM run_checkpoint c WHERE c.task_ref IN (SELECT ref FROM family)) AS progress,
      (SELECT coalesce(max(a.at), '') FROM run_activity a JOIN run r ON r.id = a.run WHERE r.task_ref IN (SELECT ref FROM family) AND r.outcome IS NULL) AS activity,
      (SELECT group_concat(json_array(n.run,n.said,n.said_note,n.said_at,n.blocked_on,n.intent_text,n.intent_item,n.intent_at,
        n.plan_json,n.step_text,n.step_at,n.stuck_at,n.tool_at,n.question_note,n.diff_files))
        FROM agent_now n WHERE n.task_ref IN (SELECT ref FROM family)) AS board,
      (SELECT coalesce(group_concat(w.heartbeat_at > ?2), '') FROM run r JOIN runner w ON w.name = r.runner WHERE r.task_ref IN (SELECT ref FROM family) AND r.outcome IS NULL) AS workers,
      (SELECT coalesce(max(l.id), 0) FROM action_ledger l WHERE l.task_id IN (SELECT ext FROM family)) AS ledger
    WHERE EXISTS (SELECT 1 FROM family)`).get(root, new Date(now.getTime() - livenessMs).toISOString(), BUILT_IN) as Record<string, unknown> | undefined;
  if (row === undefined) return null;
  return {
    at: shortHash(Object.values(row)),
    structural: shortHash([row["tasks"], row["runs"], row["decisions"], row["progress"], row["ledger"]]),
    now: shortHash([row["activity"], row["board"], row["workers"]]),
  };
}

/** What changes when anything on the task page changes: one read over the family, kept short and opaque. */
export function taskFingerprint(store: Store, root: string, now: Date, livenessMs = DEFAULT_LIVENESS_MS): string | null {
  return taskFingerprintParts(store, root, now, livenessMs)?.at ?? null;
}

/** Encode parts into a single string for LiveRooms change detection while exposing `at` on the wire. */
export function encodeTaskParts(parts: TaskFingerprintParts | null): string | null {
  return parts === null ? null : `${parts.at}|${parts.structural}|${parts.now}`;
}

export function decodeTaskParts(raw: string | null): TaskFingerprintParts | null {
  if (raw === null) return null;
  const parts = raw.split("|");
  if (parts.length !== 3) return { at: raw, structural: raw, now: "" };
  return { at: parts[0]!, structural: parts[1]!, now: parts[2]! };
}

export type LiveTaskNowWave = {
  taskId: string;
  rootId: string;
  runId: number;
  activityFor: (localLive: boolean) => RunActivity;
};

/** Build a memoized `task-now` delta wave for a task family's currently running build, if any.
 * Uses the exact `runActivityOf` projection and `localLive` separation as `server/task-views.ts`. */
export function liveTaskNowWave(store: Store, root: string, now: Date): LiveTaskNowWave | null {
  const row = store.handle.prepare(`WITH RECURSIVE family(ref, ext, depth) AS (
      SELECT id, external_id, 0 FROM task_ref WHERE backend = ?2 AND external_id = ?1
      UNION
      SELECT child.id, child.external_id, family.depth + 1 FROM family
        JOIN task_ref child ON child.backend = ?2 AND child.revision_of = family.ext WHERE family.depth < 63
    )
    SELECT r.id, r.runner, r.role, r.started_at, r.finished_at, r.outcome, r.reason, r.handoff, f.ext AS task_id
      FROM run r JOIN family f ON f.ref = r.task_ref
      WHERE r.outcome IS NULL
      ORDER BY r.id DESC LIMIT 1`).get(root, BUILT_IN) as Record<string, unknown> | undefined;
  if (row === undefined) return null;
  const runId = Number(row["id"]);
  const taskId = String(row["task_id"]);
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
    taskId,
    rootId: root,
    runId,
    activityFor: (localLive: boolean) => {
      if (localLive) return local ??= runActivityOf(store, run, now, true);
      return plain ??= runActivityOf(store, run, now, false);
    },
  };
}

export type TaskRooms = LiveRooms<string, TaskViewer>;

/** Rooms keyed by the task family's root. With a bus, a write reaches every open page at once; without one, only the safety net. */
export function createTaskRooms<W = undefined>(fingerprint: (root: string) => string | null, options: LiveRoomOptions<string, TaskViewer, W> = {}): TaskRooms {
  // Everyone on the task but you, once each, by name.
  return createLiveRooms<string, TaskViewer, W>(fingerprint,
    (viewers, me) => [...new Set(viewers.map(one => one.name).filter(name => name !== me))].sort((a, b) => a.localeCompare(b)), options);
}
