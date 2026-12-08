/**
 * The follow-up pass (operate.ts, the watch loop's `followUps` beat) once per process and database, not once per
 * project. Every step of that pass reads the whole store (waiting checks, batch cohorts, release checks, trusted mains,
 * GitHub nightlies, the learning reads), so eleven project loops each running it every 5 s did the same work eleven
 * times on the worker's one event loop, and their slices piled into second-long blocks (0.9.152: 85 s of the worker's
 * CPU in 5 minutes on the owner's setup). Each loop's beat still fires; the first one due runs the pass for all of
 * them, and the others only move their own project's cards when that pass settled something.
 *
 * The slow reads (trusted mains, GitHub nightlies, learning) act at most every 30 minutes per project; their look at
 * whether anything is due scans the action ledger, so it runs at most every SLOW_EVERY_MS.
 */

/** How often the pass looks whether a slow read is due. */
export const SLOW_EVERY_MS = 60_000;

type Shared = { running: boolean; startedAt: number; slowAt: number; settled: number };
const passes = new Map<string, Shared>();

export type FollowUpTurn = {
  /** This beat runs the pass for every project. */
  lead: boolean;
  /** The pass may run the slow reads (the lead's only). */
  slow: boolean;
  /** How many results the process's passes have settled so far: a loop moves its cards when this grew since its last look. */
  settled: number;
  /** The lead records what its pass settled and lets the next beat due run it. */
  done: (settled: number) => void;
};

/**
 * This loop's turn at the follow-up pass for `database` (its file; a ":memory:" store is a test's own and never shared):
 * it leads when no pass runs for that database and none started within `everyMs`. `now` is wall time: this is only how
 * often the pass runs.
 */
export function followUpTurn(database: string, everyMs: number, now: () => number = Date.now): FollowUpTurn {
  if (database === ":memory:" || database === "") return { lead: true, slow: true, settled: 0, done: () => {} };
  let shared = passes.get(database);
  if (shared === undefined) { shared = { running: false, startedAt: -Infinity, slowAt: -Infinity, settled: 0 }; passes.set(database, shared); }
  const at = now();
  // A little under the beat: two loops whose timers fire a few ms apart are one pass, not two.
  if (shared.running || at - shared.startedAt < everyMs * 0.9) return { lead: false, slow: false, settled: shared.settled, done: () => {} };
  const one = shared;
  one.running = true;
  one.startedAt = at;
  const slow = at - one.slowAt >= SLOW_EVERY_MS;
  if (slow) one.slowAt = at;
  let finished = false;
  return {
    lead: true, slow, settled: one.settled,
    done: settled => { if (finished) return; finished = true; one.running = false; one.settled += settled; },
  };
}
