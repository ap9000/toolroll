/**
 * What a worker had already taken from a build's agent when it died.
 *
 * Settling a build reads the agent's handoff and removes it, then commits and checks the work. A worker that died after
 * that left an open run whose agent had ended and whose handoff was gone, so the next worker called it a no-op and
 * charged a strike, with the work already committed. This is written before the handoff goes, before Toolroll commits
 * and after it, so the next worker hands the attempt back instead and the attempt after it can finish that commit.
 *
 * It lives in Toolroll's own database, never in the checkout: a build can't claim a commit of its own was Toolroll's.
 * One record per attempt, gone once a later attempt has read it or its own run has settled.
 */
import { recordBuildCatchUp } from "./revision-catch-up.js";
import { endedInterrupted } from "./run-ending.js";
import { getRunCrashRecoveries, type Run, type Store } from "./store.js";

type Taken = {
  /** The handoff was read, and is about to be removed. */
  taken: boolean;
  /** The branch's newest commit Toolroll made, here or in the attempt this one took over from. */
  commit: string | null;
  /** The commit Toolroll is about to make: its files and the commit they go on, or its finished merge of main. */
  next: { tree: string; onto: string } | { merge: string; main: string; onto: string } | null;
};
/** A commit as its own object says it. */
export type CommitFacts = { commit: string; tree: string; parents: readonly string[] };

const keyOf = (runId: number): string => `handoff-taken:${runId}`;

function read(store: Store, runId: number): Taken {
  const row = store.handle.prepare("SELECT value FROM housekeeping_cursor WHERE key = ?").get(keyOf(runId));
  return row === undefined ? { taken: false, commit: null, next: null } : JSON.parse(String(row["value"])) as Taken;
}

function save(store: Store, runId: number, change: Partial<Taken>, now: Date): void {
  store.transact(() => {
    // A slow worker can wake after its attempt was recovered: that record is over.
    if (store.getRun(runId)?.outcome !== null) return;
    store.handle.prepare(`INSERT INTO housekeeping_cursor(key,value,updated_at) VALUES(?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`).run(keyOf(runId), JSON.stringify({ ...read(store, runId), ...change }), now.toISOString());
  });
}

function forget(store: Store, runId: number): void {
  store.handle.prepare("DELETE FROM housekeeping_cursor WHERE key = ?").run(keyOf(runId));
}

/** The handoff is about to be removed. */
export function recordTakenHandoff(store: Store, runId: number, now: Date): void {
  save(store, runId, { taken: true }, now);
}

/** Toolroll is about to move the branch to exactly this. */
export function recordNextCommit(store: Store, runId: number, next: NonNullable<Taken["next"]>, now: Date): void {
  save(store, runId, { next }, now);
}

/** The branch now stands at `commit`, which Toolroll made. */
export function recordOwnCommit(store: Store, runId: number, commit: string, now: Date): void {
  save(store, runId, { commit, next: null }, now);
}

export function handoffTaken(store: Store, runId: number): boolean {
  return read(store, runId).taken;
}

/** Whether this attempt started on a commit Toolroll made for the attempt it took over from. */
export function startedOnOwnCommit(store: Store, runId: number, base: string): boolean {
  return read(store, runId).commit === base;
}

/**
 * As an attempt starts, before anything of the project's runs: when the attempt just before it on the branch was
 * interrupted and the branch stands at the commit Toolroll made there, that exact commit goes into this attempt's own
 * record. So it survives any number of interruptions in a row, and nobody looks further back than one attempt.
 *
 * Toolroll's commit is the one it recorded; or, when the worker died before recording it, a commit of exactly the files
 * it was about to commit, on exactly the commit they were to go on; or exactly the merge of main it had just made.
 */
export async function carryOwnCommit(
  store: Store, at: { repo: string; taskId: string; taskRef: number; runId: number; branch: string }, readHead: () => Promise<CommitFacts | null>, now: () => Date,
): Promise<void> {
  const before = store.runsFor(at.taskRef).find(one => one.id < at.runId && one.role === "builder" && one.branch === at.branch);
  if (before === undefined) return;
  const { commit, next } = read(store, before.id);
  const head = lostMidway(before) && (commit !== null || next !== null) ? await readHead() : null;
  const merged = head !== null && next !== null && "merge" in next && head.commit === next.merge ? next : null;
  const made = head !== null && next !== null && "tree" in next && head.tree === next.tree && head.parents.length === 1 && head.parents[0] === next.onto;
  store.transact(() => {
    if (merged !== null) recordBuildCatchUp(store, { ...at, head: merged.onto }, { commit: merged.merge, main: merged.main }, now());
    if (head !== null && (head.commit === commit || made || merged !== null)) recordOwnCommit(store, at.runId, head.commit, now());
    forget(store, before.id);
  });
}

/** Interrupted, or the interruption that reached the limit: its run is sealed as a failure, its work kept the same way. */
function lostMidway(run: Run): boolean {
  return endedInterrupted(run) || (run.outcome === "failed" && run.reason === "retryable-infra");
}

/** How often in a row the task's builds, up to this one, were lost after their handoff was taken or with their host. */
export function lostInARow(store: Store, taskRef: number, runId: number): number {
  let most = 0;
  for (const one of store.runsFor(taskRef)) {
    if (one.role !== "builder" || one.id >= runId) continue;
    if (!endedInterrupted(one)) break;
    most = Math.max(most, getRunCrashRecoveries(store, one.id));
  }
  return most;
}

/** A settled run's record is of no more use; an interrupted run's waits for the attempt after it. */
export function forgetSettledHandoff(store: Store, runId: number): void {
  const run = store.getRun(runId);
  if (run !== null && run.outcome !== null && !endedInterrupted(run)) forget(store, runId);
}
