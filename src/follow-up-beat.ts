/**
 * The follow-up beat (operate.ts, each watch loop's `followUps`) without every project doing the whole store's work.
 *
 * 0.9.152 ran the whole pass in every project loop every 5 s: every step reads the whole store (waiting checks, batch
 * cohorts, release checks, trusted mains, GitHub nightlies, the learning reads), so eleven loops did the same work
 * eleven times on the worker's one event loop and their slices piled into second-long blocks (85 s of the worker's CPU
 * in 5 minutes on the owner's setup). Now:
 *
 * - each loop runs its own project's checks (batch and individual), so one long check never holds another project's;
 * - the store-wide parts run once per process and database, each part under its own claim (`claimPart`), so one part
 *   that waits (a local land, a GitHub read) never holds another part, and checks of a project no loop here watches
 *   are run by whichever loop claims `orphans`.
 */

import type { Store } from "./store.js";

// Bound cold scans too. Start at the next real row so gaps in ledger ids cost no extra turns.
export function ledgerPageEnd(store: Store, through: number, top: number): number {
  const size = 4096;
  if (top - through <= size) return top;
  const first = store.handle.prepare("SELECT id FROM action_ledger WHERE id > ? ORDER BY id LIMIT 1").get(through);
  return Math.min(top, Number(first?.["id"] ?? top) + size - 1);
}

/** How often the slow reads (trusted mains, GitHub nightlies, learning) look whether one is due: each acts at most
 * every 30 minutes per project. */
export const SLOW_EVERY_MS = 60_000;

type Part = { running: boolean; startedAt: number };
type Shared = { parts: Map<string, Part>; projects: Map<string, number> };
const shared = new Map<string, Shared>();

export type FollowUpMember = {
  /** This process's turn at a store-wide part for this database: a release to call once it is done, or null when
   * another loop runs it now or ran it within `everyMs`. */
  claimPart: (part: string, everyMs: number) => (() => void) | null;
  /** Whether a result of `repo` is this loop's to check. */
  mine: (repo: string | null) => boolean;
  /** Whether a result of `repo` belongs to no project a loop here watches (the `orphans` part checks those). */
  orphan: (repo: string | null) => boolean;
  /** The loop stops: its project's checks become orphans until a loop watches it again. */
  leave: () => void;
};

/**
 * Join the follow-up beat of `database` as the loop of `own` (its project's paths). A ":memory:" store is a test's own
 * and never shared: its loop runs every part itself and checks every project's results, as before. `now` is wall time:
 * this is only how often a part runs.
 */
export function joinFollowUps(database: string, own: readonly string[], now: () => number = Date.now): FollowUpMember {
  const ownSet = new Set(own);
  if (database === ":memory:" || database === "") {
    return { claimPart: () => () => {}, mine: () => true, orphan: () => false, leave: () => {} };
  }
  let one = shared.get(database);
  if (one === undefined) { one = { parts: new Map(), projects: new Map() }; shared.set(database, one); }
  const at = one;
  for (const path of ownSet) at.projects.set(path, (at.projects.get(path) ?? 0) + 1);
  let left = false;
  return {
    claimPart: (name, everyMs) => {
      let part = at.parts.get(name);
      if (part === undefined) { part = { running: false, startedAt: -Infinity }; at.parts.set(name, part); }
      const started = now();
      // A little under the beat: two loops whose timers fire a few ms apart are one run, not two.
      if (part.running || started - part.startedAt < everyMs * 0.9) return null;
      const held = part;
      held.running = true;
      held.startedAt = started;
      let released = false;
      return () => { if (!released) { released = true; held.running = false; } };
    },
    mine: repo => repo !== null && ownSet.has(repo),
    orphan: repo => repo === null || !at.projects.has(repo),
    leave: () => {
      if (left) return;
      left = true;
      for (const path of ownSet) {
        const count = (at.projects.get(path) ?? 1) - 1;
        if (count <= 0) at.projects.delete(path); else at.projects.set(path, count);
      }
      if (at.projects.size === 0 && ![...at.parts.values()].some(part => part.running) && shared.get(database) === at) {
        shared.delete(database);
      }
    },
  };
}
