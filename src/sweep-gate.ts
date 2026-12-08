/** Assignment sweeps re-project every owned root on each pass. A pass is
 * skipped when nothing has moved since the last full cycle began: the store's
 * wake sequence is unchanged and that cycle started under a minute ago. The
 * minute covers changes that don't bump wake (time-based lease expiry, some
 * ledger-only writes). A cycle in progress (its cursor past 0) always goes on,
 * and a restarted process sweeps at once. */
import type { Store } from "./store.js";
import { WORKSPACE_REVISION_KEY } from "./workspace-revision.js";

export const SWEEP_FALLBACK_MS = 60_000;
const cycles = new WeakMap<Store, Map<string, { seq: number; at: number }>>();

/** Runs `sweep` unless the cycle under `cursorKey` would see what its last start saw. Returns whether it ran. */
export function sweepIfMoved(store: Store, cursorKey: string, now: Date, sweep: () => void): boolean {
  const cycle = cycleStart(store, cursorKey, now);
  if (cycle === null) return false;
  sweep();
  // Recorded only once the pass returns: a pass that threw is retried next time.
  cycle.record();
  return true;
}

/** sweepIfMoved for a sweep that gives its event loop turns between roots (the console's lead follow scan). */
export async function sweepIfMovedAsync(store: Store, cursorKey: string, now: Date, sweep: () => Promise<void>): Promise<boolean> {
  const cycle = cycleStart(store, cursorKey, now);
  if (cycle === null) return false;
  await sweep();
  cycle.record();
  return true;
}

/** Whether the cycle under `cursorKey` runs now (null: it would see what its last start saw), and how to record it. */
function cycleStart(store: Store, cursorKey: string, now: Date): { record: () => void } | null {
  const seq = store.wakeSeq();
  const startsCycle = store.serviceCursor(cursorKey) === 0;
  const seen = cycles.get(store) ?? new Map<string, { seq: number; at: number }>();
  cycles.set(store, seen);
  const last = seen.get(cursorKey);
  const elapsed = last === undefined ? Infinity : now.getTime() - last.at;
  if (startsCycle && last?.seq === seq && elapsed >= 0 && elapsed < SWEEP_FALLBACK_MS) return null;
  return { record: () => { if (startsCycle) seen.set(cursorKey, { seq, at: now.getTime() }); } };
}

/**
 * One root of a sweep, written in a short write transaction with no projection inside it. `read` projects the root with
 * plain reads (its folder and artifact checks included) before any lock is taken; `unchanged` says, still without the
 * lock, that there is nothing to write. The write transaction writes what was read only when no meaningful commit landed
 * since it was read (the workspace revision, workspace-revision.ts, didn't move), so what is written is always decided
 * from the state as it stands at the commit. When one did, the lock is let go and the root is read again outside it;
 * after OBSERVE_ROUNDS such rounds the root is left for the sweep's next pass (false), never projected under the lock.
 * Projecting a page of roots inside one BEGIN IMMEDIATE held the write lock for seconds every few seconds (lead-follow.ts
 * observe, assignment.ts syncAssignmentHandoffs), and every other process's writes waited behind it.
 */
export function commitObserved<T>(store: Store, read: () => T | null, write: (value: T) => void, unchanged: (value: T) => boolean = () => false): boolean {
  for (let round = 0; round < OBSERVE_ROUNDS; round++) {
    const revision = store.serviceCursor(WORKSPACE_REVISION_KEY);
    const seen = read();
    if (seen === null || unchanged(seen)) return true;
    if (writeObserved(store, revision, seen, write)) return true;
  }
  return false;
}

/** The write half of commitObserved for a root read elsewhere (a read worker) at `revision`: written, or false when a
 * meaningful commit landed since (nothing is written; the caller reads it again). */
export function writeObserved<T>(store: Store, revision: number, seen: T, write: (value: T) => void,
  /** Whether the revision as it stands now still vouches for a read made at `revision` (default: only itself). */
  stands: (now: number) => boolean = now => now === revision): boolean {
  return store.transact(() => {
    if (!stands(store.serviceCursor(WORKSPACE_REVISION_KEY))) return false;
    write(seen);
    return true;
  });
}

/**
 * A sweep's own writes, so they don't spoil the rest of its page: after a write that was the only commit in between
 * (the revision moved by exactly one, inside the write's own transaction), a read made before it still stands. Use only
 * when the sweep's writes can't change what its other roots read (a root's own status event).
 */
export class OwnWrites {
  readonly #before = new Map<number, number>();
  /** Whether a read made at `readAt` still stands at `now`. */
  stands(readAt: number, now: number): boolean {
    for (let at: number | undefined = now, hops = 0; at !== undefined && hops < 256; at = this.#before.get(at), hops++) if (at === readAt) return true;
    return false;
  }
  /** After a write validated at `at`: the revision it left, when it was the only commit. */
  wrote(store: Store, at: number): void {
    const after = store.serviceCursor(WORKSPACE_REVISION_KEY);
    if (after === at + 1) this.#before.set(after, at);
  }
}
/** How many times commitObserved reads a root before leaving it for the next pass. */
export const OBSERVE_ROUNDS = 3;

/** Moves a sweep's page cursor, in a write transaction of its own and only when it changes. */
export function moveSweepCursor(store: Store, key: string, value: number, now: Date): void {
  if (store.serviceCursor(key) !== value) store.transact(() => store.setServiceCursor(key, value, now));
}
