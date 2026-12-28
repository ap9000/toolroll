/**
 * What a worker had already taken from a build's agent when it died.
 *
 * Settling a build reads the agent's handoff and removes it, then commits and checks the work. A worker that died after
 * that left an open run whose agent had ended and whose handoff was gone, so the next worker called it a no-op and
 * charged a strike, with the work already committed. This is written before the handoff goes, and again with the commit
 * Toolroll then made, so the next worker hands the attempt back instead and the attempt after it can finish that commit.
 *
 * It lives in Toolroll's own database, never in the checkout: a build can't claim a commit of its own was Toolroll's.
 */
import { buildCatchUpOf } from "./revision-catch-up.js";
import { endedInterrupted } from "./run-ending.js";
import type { Run, Store } from "./store.js";

const keyOf = (runId: number): string => `handoff-taken:${runId}`;

/** The handoff is about to be removed (`commit` null), or Toolroll committed the work it described. */
export function recordTakenHandoff(store: Store, runId: number, commit: string | null, now: Date): void {
  store.handle.prepare(`INSERT INTO housekeeping_cursor(key,value,updated_at) VALUES(?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`).run(keyOf(runId), commit ?? "", now.toISOString());
}

/** Null when no worker took this run's handoff; `commit` is null when none was recorded after it. */
export function takenHandoff(store: Store, runId: number): { commit: string | null } | null {
  const row = store.handle.prepare("SELECT value FROM housekeeping_cursor WHERE key = ?").get(keyOf(runId));
  return row === undefined ? null : { commit: String(row["value"]) || null };
}

/**
 * Whether `head` is the commit Toolroll made for an earlier attempt on this branch that it then lost. A worker can die
 * between committing and writing the commit down. Nothing of the build runs in between, so there the commit is known by
 * its one parent: the base that attempt started from. `parentsOf` reads them, or null. The self-check's own merge of
 * main into that commit counts too, by its record.
 */
export async function isLostAttemptsCommit(
  store: Store, at: { taskRef: number; runId: number; branch: string; head: string }, parentsOf: (commit: string) => Promise<string[] | null>,
): Promise<boolean> {
  const lost = store.runsFor(at.taskRef).find((one: Run) => one.id < at.runId && one.role === "builder" && one.branch === at.branch
    && endedInterrupted(one) && takenHandoff(store, one.id) !== null);
  if (lost === undefined) return false;
  const { commit } = takenHandoff(store, lost.id)!;
  if (commit !== null) {
    const moved = commit === at.head ? null : store.latestBranchBaseMove(at.taskRef, at.branch);
    return commit === at.head || (moved?.from === at.head && moved.afterRun >= lost.id && buildCatchUpOf(store, at.taskRef, at.branch, moved) !== null);
  }
  const parents = lost.baseRevision === null ? null : await parentsOf(at.head);
  return parents?.length === 1 && parents[0] === lost.baseRevision;
}
