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
import { overlapStamp } from "./file-overlap.js";
import { createHash } from "node:crypto";
import type { RunActivity } from "./activity-line.js";
import { createLiveRooms, type LiveRoomOptions, type LiveRooms, type LiveViewer } from "./live-bus.js";
import { machineChecked } from "./machine-check.js";
import { DEFAULT_LIVENESS_MS } from "./runner.js";
import { BUILT_IN, type Run, type Store } from "./store.js";
import { runActivityOf } from "./task-activity.js";

export type TaskViewer = LiveViewer & {
  /** Local owner on this computer: matches task-views.ts `localLive` gate for live command text. */
  localOwner?: boolean;
  /** Re-prove right before delivering a `task-now` wave that this viewer currently admits the wave's family, repo and run. */
  admitsWave?: (wave: LiveTaskNowWave) => boolean;
};

export type TaskFingerprintParts = {
  /** Combined 16-hex digest over the whole family (identical to taskFingerprint). */
  at: string;
  /** Digest of structural columns (tasks, repo, leases, runs, decisions, progress checkpoints, ledger). */
  structural: string;
  /** Digest of live-now columns (run_activity, agent_now, worker liveness). */
  now: string;
};

const shortHash = (values: readonly unknown[]): string =>
  createHash("sha256").update(values.map(String).join("|")).digest("hex").slice(0, 16);

/** What changes when anything on the task page changes: one read over the provenance-checked same-project family, split into structural vs live-now digests. */
export function taskFingerprintParts(store: Store, root: string, now: Date, livenessMs = DEFAULT_LIVENESS_MS): TaskFingerprintParts | null {
  const row = store.handle.prepare(`WITH RECURSIVE family(ref, ext, repo, depth) AS (
      SELECT id, external_id, repo, 0 FROM task_ref WHERE backend = ?3 AND external_id = ?1
      UNION
      SELECT child.id, child.external_id, child.repo, family.depth + 1 FROM family
        JOIN task_ref child ON child.backend = ?3 AND child.revision_of = family.ext AND child.repo IS family.repo
        JOIN task ct ON ct.id = child.external_id
        JOIN artifact brief ON brief.id = child.revision_brief_artifact AND brief.kind = 'revision-brief'
        JOIN run source_run ON source_run.id = brief.run AND source_run.task_ref = family.ref
        WHERE family.depth < 63
    )
    SELECT (SELECT count(*) || ':' || group_concat(t.state || '@' || t.updated_at || '@' || COALESCE(family.repo, ''), ',') FROM family JOIN task t ON t.id = family.ext) AS tasks,
      (SELECT count(*) || ':' || coalesce(max(r.id), 0) || ':' || coalesce(sum(r.outcome IS NULL), 0) || ':' || coalesce(max(coalesce(r.finished_at, r.started_at)), '') || ':' || coalesce(group_concat(r.phase), '')
         FROM run r WHERE r.task_ref IN (SELECT ref FROM family)) AS runs,
      (SELECT coalesce(group_concat(c.task_ref || ':' || c.lease_id || ':' || c.lease_generation), '')
         FROM claim c WHERE c.task_ref IN (SELECT ref FROM family) AND c.released_at IS NULL AND c.expires_at > ?4) AS leases,
      (SELECT count(*) || ':' || coalesce(max(d.id), 0) || ':' || coalesce(sum(d.state = 'answered'), 0) FROM decision d JOIN run r ON r.id = d.run WHERE r.task_ref IN (SELECT ref FROM family)) AS decisions,
      (SELECT group_concat(json_array(r.id, k.updated_at, a.kind, a.at))
         FROM run r LEFT JOIN run_check k ON k.run=r.id LEFT JOIN run_activity a ON a.run=r.id
         WHERE r.task_ref IN (SELECT ref FROM family) AND r.outcome IS NULL AND (r.role='reviewer' OR r.phase='verifying-proof')) AS watching,
      (SELECT coalesce(max(c.id), 0) FROM run_checkpoint c WHERE c.task_ref IN (SELECT ref FROM family)) AS progress,
      (SELECT coalesce(group_concat(r.id || ':' || coalesce(a.kind, '') || ':' || coalesce(a.at, '')), '')
         FROM run r LEFT JOIN run_activity a ON a.run = r.id WHERE r.task_ref IN (SELECT ref FROM family) AND r.outcome IS NULL) AS activity,
      (SELECT group_concat(json_array(n.run,n.attempt_key,n.state,n.state_at,n.transcript_at,n.said,n.said_note,n.said_at,n.blocked_on,n.intent_text,n.intent_item,n.intent_at,
        n.plan_json,n.plan_at,n.step_text,n.step_at,n.stuck_at,n.tool_kind,n.tool_at,n.question_note,n.diff_files,
        ${overlapStamp("n.run")}))
        FROM agent_now n WHERE n.task_ref IN (SELECT ref FROM family)) AS board,
      (SELECT coalesce(group_concat(w.heartbeat_at > ?2), '') FROM run r JOIN runner w ON w.name = r.runner WHERE r.task_ref IN (SELECT ref FROM family) AND r.outcome IS NULL) AS workers,
      (SELECT coalesce(max(l.id), 0) FROM action_ledger l WHERE l.task_id IN (SELECT ext FROM family)) AS ledger
    WHERE EXISTS (SELECT 1 FROM family)`).get(root, new Date(now.getTime() - livenessMs).toISOString(), BUILT_IN, now.toISOString()) as Record<string, unknown> | undefined;
  if (row === undefined) return null;
  return {
    at: shortHash(Object.values(row)),
    structural: shortHash([row["tasks"], row["runs"], row["leases"], row["decisions"], row["progress"], row["watching"], row["ledger"]]),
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
  repo: string | null;
  runId: number;
  activityFor: (localLive: boolean) => RunActivity;
};

/** Build a memoized `task-now` delta wave for a task family's currently running build, if any.
 * Uses the exact `taskFamilyOf` provenance, `currentLiveLease` liveness (`task-views.ts:370`),
 * `runActivityOf` projection, and `localLive` separation as full task page reads. */
export function liveTaskNowWave(store: Store, root: string, now: Date): LiveTaskNowWave | null {
  const family = store.taskFamilyOf(root, null, true);
  if (family === null || family.problem !== null || family.root.id !== root) return null;
  const repo = family.root.repo;
  if (family.versions.some(one => one.repo !== repo)) return null;
  let picked: { taskId: string; run: Run } | null = null;
  for (const version of family.versions) {
    const liveLease = store.currentLiveLease(version.refId, now);
    if (liveLease === null) continue;
    for (const run of store.runsFor(version.refId)) {
      if (run.outcome !== null || run.leaseId !== liveLease) continue;
      if (picked !== null) return null;
      picked = { taskId: version.id, run };
    }
  }
  if (picked === null || picked.taskId !== family.current.id) return null;
  const ref = store.refForId(picked.run.taskRef);
  if (ref === null || ref.backend !== BUILT_IN || ref.id !== family.current.refId || ref.externalId !== family.current.id || ref.repo !== repo) {
    return null;
  }
  const liveClaim = store.handle.prepare(
    "SELECT 1 FROM claim WHERE lease_id = ? AND task_ref = ? AND released_at IS NULL AND expires_at > ?",
  ).get(picked.run.leaseId, picked.run.taskRef, now.toISOString());
  if (liveClaim === undefined) return null;
  if (machineChecked(store, picked.taskId)) return null;
  const { taskId, run } = picked;
  let plain: RunActivity | null = null;
  return {
    taskId,
    rootId: root,
    repo,
    runId: run.id,
    activityFor: (localLive: boolean) => {
      if (localLive) return runActivityOf(store, run, now, true);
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
