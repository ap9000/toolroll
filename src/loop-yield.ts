/**
 * Turns for the worker's one event loop (loop-lag.ts names any block over a second). Every project the worker watches
 * shares this loop, so a pass that walks many rows, folders or checkouts gives it a turn between steps: `loopSlicer`
 * returns a step that yields (setImmediate, so timers, I/O and the other projects' passes run) once `sliceMs` of
 * synchronous work has gone by since its last turn, and costs nothing otherwise.
 */
import type { Database, Store } from "./store.js";

/** How much synchronous work a pass does between turns of the loop. */
const LOOP_SLICE_MS = 20;

/** One turn of the event loop: timers and I/O run before the caller goes on. */
function loopTurn(): Promise<void> {
  return new Promise(done => setImmediate(done));
}

// Start one project per turn. Pick the next caller *when the turn arrives* so a lease can
// overtake queued work. Stopped callers needn't wait for either queue to drain.
const projects = new Set<() => void>();
const leases = new Set<() => void>();
const cancellable = new Map<() => void, { shouldStop: () => boolean; reject: (error: unknown) => void }>();

function giveTurn(): void {
  for (const [done, waiter] of cancellable) {
    try {
      if (!waiter.shouldStop()) continue;
      done();
    } catch (error) { waiter.reject(error); }
    leases.delete(done);
    projects.delete(done);
    cancellable.delete(done);
  }
  const queue = leases.size ? leases : projects;
  const next = queue.values().next().value;
  if (next) {
    queue.delete(next);
    cancellable.delete(next);
    next();
  }
  if (leases.size || projects.size) setImmediate(giveTurn);
}

export function projectTurn(priority: WriterPriority = "normal", shouldStop?: () => boolean): Promise<void> {
  return new Promise((done, reject) => {
    if (!leases.size && !projects.size) setImmediate(giveTurn);
    (priority === "high" ? leases : projects).add(done);
    if (shouldStop) cancellable.set(done, { shouldStop, reject });
  });
}

/** A step to await between units of work: a turn of the loop once `sliceMs` has gone by since the last one. */
export function loopSlicer(sliceMs: number = LOOP_SLICE_MS): () => Promise<void> {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < sliceMs) return;
    await loopTurn();
    since = performance.now();
  };
}

/** How often writerFree looks at SQLite's write lock again while another connection holds it. */
const WRITER_POLL_MS = 25;
/** Faster poll interval for high-priority writers (watch lease proofs) so they win the lock before background passes. */
const HIGH_PRIORITY_POLL_MS = 10;
/** When a writerFree in this process last found each connection's write lock held by another. */
const lastBusy = new WeakMap<object, number>();
/** Number of high-priority writers (lease proofs) currently waiting on each connection's write lock. */
const priorityWaiters = new WeakMap<object, number>();

export type WriterPriority = "high" | "normal";

/** Record that another process currently holds `store`'s write lock so sibling loops on this event loop yield
 * off-loop right away instead of each hitting a synchronous `SQLITE_BUSY` wait back-to-back. */
export function markWriterBusy(store: Pick<Store, "raw">): void {
  if (typeof store.raw !== "function") return;
  lastBusy.set(store.raw() as object, performance.now());
}

/** True when another pass on this connection observed SQLite's write lock held within `windowMs`. */
export function writerRecentlyBusy(store: Pick<Store, "raw">, windowMs: number = HIGH_PRIORITY_POLL_MS): boolean {
  if (typeof store.raw !== "function") return false;
  const busyAt = lastBusy.get(store.raw() as object);
  return busyAt !== undefined && performance.now() - busyAt < windowMs;
}

/**
 * Mark a high-priority writer (e.g. a watch lease renewal) active on `store`'s connection while `body` runs:
 * normal-priority `writerFree` / `awaitWriter` callers on the same connection yield instead of racing ahead of it.
 */
export async function withPriorityWriter<T>(store: Pick<Store, "raw">, body: () => Promise<T>): Promise<T> {
  if (typeof store.raw !== "function") return body();
  const db = store.raw() as object;
  priorityWaiters.set(db, (priorityWaiters.get(db) ?? 0) + 1);
  try {
    return await body();
  } finally {
    const remaining = (priorityWaiters.get(db) ?? 1) - 1;
    if (remaining <= 0) priorityWaiters.delete(db);
    else priorityWaiters.set(db, remaining);
  }
}

/** Whether another connection holds SQLite's write lock right now: a BEGIN IMMEDIATE with no wait, let go at once.
 * SQLITE_BUSY in any extended form is a yes; anything else is the caller's own statements' to meet. */
export function writerHeld(store: Pick<Store, "raw">): boolean {
  const db = store.raw() as Database & { isTransaction?: boolean; isOpen?: boolean };
  if (db.isTransaction === true) return false;
  const wait = Number(db.prepare("PRAGMA busy_timeout").get()?.["timeout"] ?? 0);
  db.exec("PRAGMA busy_timeout = 0");
  try {
    db.exec("BEGIN IMMEDIATE");
    db.exec("ROLLBACK");
    return false;
  } catch (error) {
    return (Number((error as { errcode?: unknown } | null)?.errcode) & 0xff) === 5;
  } finally {
    if (db.isOpen !== false) db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(wait))}`);
  }
}

/**
 * Waits, without holding the event loop, until no other connection holds the database's write lock, or `budgetMs` has
 * gone by: a BEGIN IMMEDIATE with no wait, let go at once, tried every WRITER_POLL_MS. Every statement on a Store waits
 * at that lock synchronously (busy_timeout), and while it waits nothing else in the process runs: a pass about to do a
 * stretch of synchronous writes looks first, so they rarely wait at all. It promises nothing (another process may take
 * the lock right after) and changes nothing: true when the lock was free (or this connection already holds it), false
 * when the budget ran out; either way the caller goes on exactly as before, its statements keeping their own wait.
 *
 * Normal-priority callers also yield while a high-priority writer (lease proof) is waiting on the same connection.
 */
export async function writerFree(
  store: Pick<Store, "raw">,
  budgetMs = 15_000,
  options: { priority?: WriterPriority; shouldStop?: () => boolean; perProject?: boolean } = {},
): Promise<boolean> {
  if (options.shouldStop?.() === true) return false;
  if (typeof store.raw !== "function") return true;
  const db = store.raw() as Database & { isTransaction?: boolean; isOpen?: boolean };
  const isClosed = (): boolean => db.isOpen === false;
  if (isClosed()) return false;
  try {
    if (db.isTransaction === true) return true;
  } catch {
    return false;
  }
  const high = options.priority === "high";
  const pollMs = high ? HIGH_PRIORITY_POLL_MS : WRITER_POLL_MS;
  const deadline = performance.now() + budgetMs;
  // A shared wake or overdue timers can start every project together. Stagger even the
  // uncontended path, before probing, so neither stale probes nor slow commits pile up.
  let waited = false;
  for (;;) {
    if (options.perProject) await projectTurn(options.priority, options.shouldStop);
    if (options.shouldStop?.() === true || isClosed()) return false;
    // Yield to waiting high-priority lease proofs before competing for SQLite's write lock.
    if (!high && (priorityWaiters.get(db) ?? 0) > 0) {
      waited = true;
      if (performance.now() >= deadline) return false;
      await new Promise(done => setTimeout(done, WRITER_POLL_MS));
      continue;
    }
    let busy = false;
    // While the lock is held, one look per poll for normal callers, not one per waiting pass (a dozen project loops
    // waiting together each probed every 25 ms): a busy look another pass made within the poll answers for this one.
    // High-priority callers probe at their shorter interval so they catch the moment the lock frees.
    const busyAt = lastBusy.get(db);
    if (busyAt !== undefined && performance.now() - busyAt < pollMs) {
      waited = true;
      if (performance.now() >= deadline) return false;
      await new Promise(done => setTimeout(done, pollMs));
      continue;
    }
    try { busy = writerHeld(store); } catch { return !isClosed(); /* closed: stop waiting; otherwise let the caller's statements say what's wrong */ }
    if (!busy) {
      lastBusy.delete(db);
      // Give timers and I/O a turn when waking after contention so waiting passes don't stack synchronously.
      if (waited && !high && !options.perProject) {
        // An external writer can take the lock during the turn without leaving a local busy mark.
        waited = false;
        await projectTurn();
        continue;
      }
      return options.shouldStop?.() !== true && !isClosed();
    }
    waited = true;
    lastBusy.set(db, performance.now());
    if (performance.now() >= deadline) return false;
    await new Promise(done => setTimeout(done, pollMs));
  }
}

/** How long a worker pass waits (asynchronously) for another process's write lock before it lets this round go. */
export const WRITER_WAIT_MS = 5_000;

/** A pass let its round go because another process held the write lock past WRITER_WAIT_MS: SQLITE_BUSY to every
 * reader of one (store.ts isDatabaseBusy, the watch's busy retry), so it is handled exactly as a statement's would be. */
export class WriterBusy extends Error {
  readonly errcode = 5;
  constructor() {
    super("database is locked: another process held the write lock, so this pass tries again next time");
    this.name = "WriterBusy";
  }
}

/** writerFree, or WriterBusy once `budgetMs` has gone by with the lock still held: a pass's round is let go instead of
 * waiting it out synchronously, statement by statement, with the whole worker stopped behind it. */
export async function awaitWriter(store: Pick<Store, "raw">, budgetMs: number = WRITER_WAIT_MS, options: { perProject?: boolean } = {}): Promise<void> {
  if (!(await writerFree(store, budgetMs, options))) throw new WriterBusy();
}
