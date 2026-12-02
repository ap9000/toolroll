/**
 * Plane-enforced quiet while a release check runs (self-healing plan, wave 3 / Codex round 1: "quiet scheduling only").
 *
 * A release check sizes itself from the load it finds and is judged against its own time limit (check-load.ts), so
 * another build starting beside it on the same machine is what made checks fail and ask a person to approve again.
 * Until now keeping the machine quiet was a person's rule. Here the plane holds it: while a release check is running,
 * no new build or research claim starts on this plane, on every dispatch road that shares acquireIfReady.
 *
 * "Running" is a plane fact, never the candidate's word: a sealed release check attempt (release_check_attempt, written
 * by the builder before the check command is spawned) that isn't settled, whose run hasn't finished, and whose claim is
 * still live (not released, lease not expired). A check that ended, was settled, or whose builder died and let its lease
 * lapse holds nothing: the hold lifts by itself, never on a person's act. A release is a check of a task with signed
 * release terms or a release check purpose, or one sealed under a release authority; the nightly check of main is not a
 * release check and holds nothing.
 *
 * Never held: the release check itself (its own task), work already running (only new claims wait), planners (they only
 * talk to a model), and anything outside acquireIfReady's roads (a conformance check, check cleanup). Every claim road
 * today is local, so "this plane" is "this Mac" (docs/plans/heavy-jobs.md, layer 3 is deferred).
 */
import type { Store } from "./store.js";

/** The words every surface shows for a task that waits for a release check. */
export const RELEASE_CHECK_WAIT = "Waiting: a release check is running on this Mac";
/** The longer form, for the task page and dispatch detail. */
export const RELEASE_CHECK_WAIT_DETAIL = `${RELEASE_CHECK_WAIT}. This task starts by itself when the check ends.`;

export type RunningReleaseCheck = { run: number; taskRef: number; since: string };

/**
 * The release check running on this plane now, other than `exceptTaskRef`'s own, or null. Read in one statement, so a
 * caller inside a write transaction (acquireIfReady) sees the rows its lock pinned.
 */
export function runningReleaseCheck(store: Store, now: Date, exceptTaskRef: number | null = null): RunningReleaseCheck | null {
  const row = store.handle.prepare(`SELECT a.run AS run, r.task_ref AS task_ref, a.created_at AS since
      FROM release_check_attempt a
      JOIN run r ON r.id = a.run
      JOIN claim c ON c.lease_id = r.lease_id
      JOIN task_ref tr ON tr.id = r.task_ref
     WHERE a.settled_at IS NULL AND r.finished_at IS NULL AND r.outcome IS NULL
       AND c.released_at IS NULL AND c.expires_at > ?
       AND (? IS NULL OR r.task_ref <> ?)
       AND (a.authority IS NOT NULL OR EXISTS (SELECT 1 FROM task_scope s WHERE s.task_id = tr.external_id
             AND (s.release_terms_json IS NOT NULL OR s.release_check_json IS NOT NULL)))
     ORDER BY a.run LIMIT 1`).get(now.toISOString(), exceptTaskRef, exceptTaskRef);
  return row === undefined ? null : { run: Number(row["run"]), taskRef: Number(row["task_ref"]), since: String(row["since"]) };
}

/** Whether a new claim of `role` waits for a running release check: builds and research do; planning never does. */
export function quietHolds(role: "builder" | "planner" | "scout"): boolean {
  return role !== "planner";
}

/** The same fact as a SQL predicate over a task row aliased `f` with `ref_id` (work-index.ts), for the Tasks list. */
export const RELEASE_CHECK_RUNNING_SQL = `EXISTS (SELECT 1 FROM release_check_attempt qa JOIN run qr ON qr.id = qa.run
    JOIN claim qc ON qc.lease_id = qr.lease_id JOIN task_ref qt ON qt.id = qr.task_ref
   WHERE qa.settled_at IS NULL AND qr.finished_at IS NULL AND qr.outcome IS NULL AND qc.released_at IS NULL AND qc.expires_at > $now
     AND qr.task_ref <> f.ref_id
     AND (qa.authority IS NOT NULL OR EXISTS (SELECT 1 FROM task_scope qs WHERE qs.task_id = qt.external_id
           AND (qs.release_terms_json IS NOT NULL OR qs.release_check_json IS NOT NULL))))`;
