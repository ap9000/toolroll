/**
 * What a worker had already taken from a build's agent when it died, and the commit Toolroll made of it.
 *
 * Settling a build reads the agent's handoff and removes it, then commits and checks the work. A worker that died after
 * that left an open run whose agent had ended and whose handoff was gone, so the next worker called it a no-op and
 * charged a strike, with the work already committed. This is written before the handoff goes, before Toolroll commits
 * and after it, so the next worker hands the attempt back instead and a later attempt can finish that commit.
 *
 * It lives in Toolroll's own database, never in the checkout: a build can't claim a commit of its own was Toolroll's.
 * One record per task. It stays through every ending that settles nothing (an interruption, a timeout, a used-up plan,
 * a hand-back), and goes when a build settles, the task closes, or its branch stands anywhere else.
 */
import { recordBuildCatchUp } from "./revision-catch-up.js";
import { cutOff } from "./run-ending.js";
import { getRunCrashRecoveries, type Store } from "./store.js";

type Taken = {
  branch: string;
  /** The newest attempt whose handoff was read, and then removed. */
  taken: number | null;
  /** The commit Toolroll made last, which no build has settled on yet. */
  commit: string | null;
  /** The commit Toolroll is about to make: its files and the commit they go on, or its finished merge of main. */
  next: { tree: string; onto: string } | { merge: string; main: string; onto: string } | null;
};
/** A commit as its own object says it. */
export type CommitFacts = { commit: string; tree: string; parents: readonly string[] };

const PREFIX = "handoff-taken:";

function read(store: Store, taskRef: number, branch: string | null): Taken | null {
  const row = store.handle.prepare("SELECT value FROM housekeeping_cursor WHERE key = ?").get(`${PREFIX}${taskRef}`);
  const saved = row === undefined ? null : JSON.parse(String(row["value"])) as Taken;
  return saved?.branch === branch ? saved : null;
}

function save(store: Store, runId: number, change: Partial<Taken>, now: Date): void {
  store.transact(() => {
    const run = store.getRun(runId);
    // A slow worker can wake after its attempt was recovered: it says nothing about the branch any more.
    if (run === null || run.outcome !== null || run.branch === null) return;
    const value = { ...(read(store, run.taskRef, run.branch) ?? { branch: run.branch, taken: null, commit: null, next: null }), ...change };
    store.handle.prepare(`INSERT INTO housekeeping_cursor(key,value,updated_at) VALUES(?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`).run(`${PREFIX}${run.taskRef}`, JSON.stringify(value), now.toISOString());
  });
}

function forget(store: Store, taskRef: number): void {
  store.handle.prepare("DELETE FROM housekeeping_cursor WHERE key = ?").run(`${PREFIX}${taskRef}`);
}

/** The handoff is about to be removed. */
export function recordTakenHandoff(store: Store, runId: number, now: Date): void {
  save(store, runId, { taken: runId }, now);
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
  const run = store.getRun(runId);
  return run !== null && read(store, run.taskRef, run.branch)?.taken === runId;
}

/** Whether `base`, where this attempt started, is a commit Toolroll made that no build has settled on yet. */
export function startedOnOwnCommit(store: Store, at: { taskRef: number; branch: string }, base: string): boolean {
  return read(store, at.taskRef, at.branch)?.commit === base;
}

/**
 * As an attempt starts, before anything of the project's runs: whether the branch still stands at the commit Toolroll
 * made there. That is the one it recorded; or, when the worker died before recording it, a commit of exactly the files
 * it was about to commit, on exactly the commit they were to go on; or exactly the merge of main it had just made. From
 * anywhere else the record goes. False when the branch couldn't be read: nothing is known, so the attempt can't go on.
 */
export async function confirmOwnCommit(
  store: Store, at: { repo: string; taskId: string; taskRef: number; runId: number; branch: string }, readHead: () => Promise<CommitFacts | "elsewhere" | null>, now: () => Date,
): Promise<boolean> {
  const saved = read(store, at.taskRef, at.branch);
  if (saved === null || (saved.commit === null && saved.next === null)) return true;
  const head = await readHead();
  if (head === null) return false;
  // Another branch is checked out: the build refuses that itself, and this branch's record still holds.
  if (head === "elsewhere") return true;
  const { commit, next } = saved;
  const merged = next !== null && "merge" in next && head.commit === next.merge ? next : null;
  const made = next !== null && "tree" in next && head.tree === next.tree && head.parents.length === 1 && head.parents[0] === next.onto;
  store.transact(() => {
    if (merged !== null) recordBuildCatchUp(store, { ...at, head: merged.onto }, { commit: merged.merge, main: merged.main }, now());
    if (head.commit === commit || made || merged !== null) recordOwnCommit(store, at.runId, head.commit, now());
    else forget(store, at.taskRef);
  });
  return true;
}

/** How often in a row the task's builds, up to this one, were lost after their handoff was taken or with their host. */
export function lostInARow(store: Store, taskRef: number, runId: number): number {
  let most = 0;
  for (const one of store.runsFor(taskRef)) {
    // An earlier one still open is waiting for its own recovery: it ends nothing.
    if (one.role !== "builder" || one.id >= runId || one.outcome === null) continue;
    if (!cutOff(one)) break;
    most = Math.max(most, getRunCrashRecoveries(store, one.id));
  }
  return most;
}

/** Once a build settled on the work, its commit is that build's result, and the record is of no more use. */
export function forgetSettledHandoff(store: Store, runId: number): void {
  const run = store.getRun(runId);
  if (run !== null && (run.outcome === "built" || run.outcome === "no-change")) forget(store, run.taskRef);
}

/** The records of tasks closed any other way (cancelled, completed by a person, deleted). A failed task keeps its own: Retry goes on from it. */
export function forgetClosedHandoffs(store: Store): void {
  const closed = store.handle.prepare(`SELECT h.key FROM housekeeping_cursor h
    LEFT JOIN task_ref r ON r.id = CAST(substr(h.key, ${PREFIX.length + 1}) AS INTEGER)
    LEFT JOIN task t ON r.backend = 'built-in' AND t.id = r.external_id
    WHERE h.key >= '${PREFIX}' AND h.key < '${PREFIX.slice(0, -1)};' AND (r.id IS NULL OR t.state IN ('done','cancelled')) LIMIT 200`).all();
  for (const row of closed) store.handle.prepare("DELETE FROM housekeeping_cursor WHERE key = ?").run(row["key"]!);
}
