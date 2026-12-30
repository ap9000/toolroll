/**
 * Planning and scouting pick up where they left off after a restart. The agent's conversation is on this computer, so a
 * new attempt continues it instead of reading the whole project again. Anything that doesn't match starts fresh.
 */

import { claudeConfigDir } from "./provider-home.js";
import { carryClaudeTranscript } from "./send-back-resume.js";
import { endedInterrupted } from "./run-ending.js";
import { BUILDER_SESSION_ID, RELIABLE_RESTART_RESUME_PROVIDERS, type Run, type Store } from "./store.js";

/** Put first in the brief of a continued conversation: the brief itself is whole and current, its file names are new. */
export const PICK_UP_NOTE = `Toolroll restarted while you were working on this, and this is the same conversation. Don't start over: use what you
already read and decided, and finish what is left. The instructions below are current. Where they differ from the earlier
ones (the output file's name always does, and the folder may), follow these.

`;

/** The newest attempt before `run` whose agent started, with whether it was the same planning round and who released it. */
const earlierAttempt = (store: Store, run: Run): Record<string, unknown> | undefined => store.handle.prepare(
  `SELECT r.id, r.planning_generation IS (SELECT planning_generation FROM run WHERE id = ?2) AS same_round, c.released_by
   FROM run r LEFT JOIN claim c ON c.lease_id = r.lease_id AND c.task_ref = r.task_ref AND c.released_at IS NOT NULL
   WHERE r.task_ref = ?1 AND r.role = ?3 AND r.id < ?2 AND (r.provider_started_at IS NOT NULL OR r.outcome IS NOT 'failed' OR r.reason IS NOT 'interrupted')
   ORDER BY r.id DESC LIMIT 1`,
).get(run.taskRef, run.id, run.role);

/**
 * The conversation this attempt continues, recorded on its run, or null to start fresh. Only the newest earlier attempt
 * whose agent started can supply it, and only when Toolroll lost it: never past a failure, a finished plan, a correction
 * or a person's stop. Same agent, model, commit, terms and planning round, and the same folder for a plan.
 */
export function pickUpInterrupted(store: Store, runId: number): string | null {
  const attempt = store.getRun(runId), before = attempt === null ? undefined : earlierAttempt(store, attempt);
  return store.settling(null, () => {
    const run = store.getRun(runId);
    if (run === null || (run.role !== "planner" && run.role !== "scout") || run.outcome !== null || run.sessionId !== null ||
        run.parentRun !== null || run.providerStartedAt !== null || run.baseRevision === null || store.applicableStopFor(runId) !== null) return null;
    if (!RELIABLE_RESTART_RESUME_PROVIDERS.has(run.provider)) return null;
    const earlier = earlierAttempt(store, run);
    const lost = earlier === undefined ? null : store.getRun(Number(earlier["id"]));
    if (lost === null || !endedInterrupted(lost) || earlier?.["same_round"] !== 1 ||
        !["interrupted", "recovered", "reaped"].includes(String(earlier["released_by"]))) return null;
    if (lost.parentRun !== null || lost.provider !== run.provider || lost.model !== run.model || lost.worktree === null || run.worktree === null ||
        (run.role === "planner" && (lost.worktree !== run.worktree || lost.branch !== run.branch)) || lost.baseRevision !== run.baseRevision) return null;
    // Rewritten terms start over: the old conversation may hold what the new ones leave out.
    if ((lost.scopeDigest ?? "") !== (run.scopeDigest ?? "") || (lost.profileDigest ?? "") !== (run.profileDigest ?? "") || (run.role === "scout" && !run.scopeDigest)) return null;
    if (lost.sessionId === null || !BUILDER_SESSION_ID.test(lost.sessionId)) return null;
    if (store.applicableStopFor(lost.id) !== null || store.stopQuiescenceProblem(lost.id) !== null) return null;
    // Research gets a fresh folder every time. Claude keeps conversations by folder, so this one is copied over; Codex by task.
    if (lost.worktree !== run.worktree && run.provider !== "codex" &&
        (run.provider !== "claude" || carryClaudeTranscript(claudeConfigDir(), lost.worktree, run.worktree, lost.sessionId) !== null)) return null;
    store.stampRun(runId, { sessionId: lost.sessionId });
    return lost.sessionId;
  }, { runs: before === undefined ? [] : [Number(before["id"])] });
}
