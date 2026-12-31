/**
 * Bounded exponential-backoff retry for SQLite writes on SQLITE_BUSY: yields the event loop via `writerFree` / timers
 * between attempts so watch lease heartbeats and other timers never starve. Non-busy errors rethrow immediately, and
 * a persistent lock past `budgetMs` returns `{ ok: false, error }` instead of silently swallowing SQLITE_BUSY.
 */
import { SaveChanged } from "./asked-first.js";
import { markWriterBusy, writerFree, writerRecentlyBusy, WriterBusy, WRITER_WAIT_MS } from "./loop-yield.js";
import { briefly, CONTROL_WRITER_WAIT_MS, isDatabaseBusy, type Store } from "./store.js";

const asError = (error: unknown): Error => (error instanceof Error ? error : new WriterBusy());

export async function retryWriteOnBusy<T>(
  store: Store,
  write: () => T,
  options: {
    budgetMs?: number;
    attemptWaitMs?: number;
    initialDelayMs?: number;
    maxDelayMs?: number;
    shouldStop?: () => boolean;
    onBusy?: (error: Error, attempt: number) => void;
  } = {},
): Promise<{ ok: true; value: T } | { ok: false; error: Error }> {
  const budgetMs = Math.max(0, options.budgetMs ?? WRITER_WAIT_MS);
  const attemptWaitMs = Math.max(0, options.attemptWaitMs ?? 25);
  const maxDelayMs = Math.max(1, options.maxDelayMs ?? 250);
  let delayMs = Math.max(1, options.initialDelayMs ?? 25);
  const deadline = performance.now() + budgetMs;
  // A closed store (shutdown) never takes the write: waiting for it would only hold up the stop.
  const over = (): boolean => store.isClosed || options.shouldStop?.() === true;
  let attempt = 0;
  // Past the budget, one zero-wait try (it can't block the loop): a stale busy mark must never skip it, or a lease
  // release at a shutdown deadline is left to expire even though the lock has cleared.
  const lastChance = (busyError: Error): { ok: true; value: T } | { ok: false; error: Error } => {
    try {
      return { ok: true, value: briefly(store, write, 0) };
    } catch (lastError) {
      if (lastError instanceof SaveChanged) return { ok: false, error: lastError };
      if (!isDatabaseBusy(lastError)) throw lastError;
      markWriterBusy(store);
      return { ok: false, error: asError(lastError ?? busyError) };
    }
  };

  for (;;) {
    attempt++;
    let busyError: Error;
    // Check SQLite's write lock off-loop (0 ms wait) before attempting a synchronous write so concurrent callers on
    // the worker event loop never stack synchronous busy_timeout waits while another process holds the lock.
    const free = (await writerFree(store, 0, { shouldStop: over }))
      && !writerRecentlyBusy(store);
    // A stop or handoff can arrive while we awaited the lock check: re-check synchronously right before the write.
    if (over()) return { ok: false, error: new WriterBusy() };
    if (free) {
      try {
        return { ok: true, value: briefly(store, write, attemptWaitMs) };
      } catch (error) {
        if (error instanceof SaveChanged) return { ok: false, error };
        if (!isDatabaseBusy(error)) throw error;
        markWriterBusy(store);
        busyError = asError(error);
      }
    } else {
      busyError = new WriterBusy();
    }
    options.onBusy?.(busyError, attempt);
    if (over()) return { ok: false, error: busyError };
    if (performance.now() >= deadline) return lastChance(busyError);
    // Wait asynchronously (yielding the event loop) until the write lock is free or our bounded backoff slice elapses.
    for (;;) {
      const remaining = deadline - performance.now();
      if (remaining <= 0 || over()) break;
      const waitMs = Math.min(delayMs, remaining);
      const start = performance.now();
      const ready = await writerFree(store, waitMs, { shouldStop: over });
      const waited = performance.now() - start;
      delayMs = Math.min(maxDelayMs, delayMs * 2);
      // If writerFree returned immediately, whatever it said, wait on a timer so we never hot-spin.
      if (waited < Math.min(waitMs, 10) && !over()) {
        const rest = Math.min(waitMs - waited, Math.max(0, deadline - performance.now()));
        if (rest > 0) await new Promise(done => setTimeout(done, rest));
      }
      if (ready) break;
    }
    if (over()) return { ok: false, error: busyError };
    if (performance.now() >= deadline) return lastChance(busyError);
  }
}

/** A write whose loss would lose finished work: short tries, with every wait between them off the event loop. It goes on
 * for two of the connection's own waits at the lock and WRITER_WAIT_MS between them, or `keepMs` when that is longer
 * (what was paid for has a deadline of its own). Still busy after that, it throws like any other. */
export async function writeOrWait<T>(store: Store, write: () => T | Promise<T>, keepMs = 0): Promise<T> {
  const own = Number(store.raw().prepare("PRAGMA busy_timeout").get()?.["timeout"] ?? 0);
  const until = performance.now() + Math.max(keepMs, 2 * own + WRITER_WAIT_MS);
  for (;;) {
    const tried = await retryWriteOnBusy(store, write, { budgetMs: until - performance.now() });
    if (!tried.ok) throw tried.error;
    // A write that does other work first (handing a checkout back) meets the lock after its try returned.
    try { return await tried.value; } catch (error) {
      if (!isDatabaseBusy(error) || performance.now() >= until) throw error;
      markWriterBusy(store);
    }
  }
}

/** Another worker took this very attempt over: its rows, its checkout and its claim are that worker's now. Not a busy
 * database: nobody hands anything back or cleans up for it. */
export class AttemptLost extends Error {
  constructor() { super("another worker took this attempt over; it goes on there"); this.name = "AttemptLost"; }
}

/** The attempt was stopped, or stopped being this worker's to finish, while a save of it waited. Not a busy database either:
 * by then it's free again. */
class AttemptOver extends Error {
  constructor(what: string, why: string) { super(`${why} while Toolroll waited to save ${what}`); this.name = "AttemptOver"; }
}

class SaveBusy extends WriterBusy {
  constructor(what: string, waitedMs: number) {
    super();
    this.message = `database is locked: another process held it for ${Math.max(1, Math.round(waitedMs / 1000))} s while Toolroll saved ${what}`;
  }
}

/** A save that gave up, for any of its reasons, or another write that met the lock. Its caller writes nothing more about
 * the attempt and makes no result of its own out of it: the error goes on to the one that hands the attempt back. */
export function saveGaveUp(error: unknown): boolean {
  return error instanceof AttemptLost || error instanceof AttemptOver || error instanceof SaveChanged || isDatabaseBusy(error);
}

/** How long a save goes on trying once its worker is stopping: well inside the time a stop has. */
const STOPPING_WAIT_MS = 1_000;
/** How long the hand-back after such a save tries. One look isn't enough: another writer holds the lock for a moment all the time. */
export const STOPPING_HAND_BACK_MS = 250;

/** `shouldStop`: whether this worker is ending this attempt's project, which is less than its own shutdown. */
type Owner = { runner: string; incarnation: string | null; shouldStop?: () => boolean };
/** Whose each attempt is, as its worker opened it or took it over, by that worker's connection. */
const owners = new WeakMap<Store, Map<number, Owner>>();

/** This worker opened the attempt, or just took it over, under its own claim. Said where that happens and never worked
 * out later: by then the database may already name someone else. */
export function attemptOpened(store: Store, runId: number, owner: Owner): void {
  const known = owners.get(store) ?? new Map<number, Owner>();
  owners.set(store, known.set(runId, owner));
}

/** A hand-back after a failed save shares the worker's stop budget, even for a single project stopping. */
export function attemptStopping(store: Store, runId: number | null): boolean {
  return store.workerShutdown !== undefined || (runId !== null && owners.get(store)?.get(runId)?.shouldStop?.() === true);
}

/** An attempt opened inside another one (a repair, a committee's member) has the same owner. */
export function attemptOpenedWithin(store: Store, parent: number, runId: number): void {
  const owner = owners.get(store)?.get(parent);
  if (owner !== undefined) attemptOpened(store, runId, owner);
}

/** `held`: open, under its newest claim, unexpired, and still its owner's. `taken`: its claim names another worker. */
function standing(store: Store, runId: number, owner: Owner, now: Date): "held" | "taken" | "over" {
  const row = store.handle.prepare(`SELECT claim.runner, claim.incarnation, run.outcome IS NULL AND claim.released_at IS NULL AND claim.expires_at > ?
      AND NOT EXISTS (SELECT 1 FROM claim newer WHERE newer.task_ref = claim.task_ref AND newer.lease_generation > claim.lease_generation) AS held
    FROM run JOIN claim ON claim.lease_id = run.lease_id WHERE run.id = ?`).get(now.toISOString(), runId);
  if (row === undefined) return "over";
  if (row["runner"] !== owner.runner || (row["incarnation"] ?? null) !== owner.incarnation) return "taken";
  return Number(row["held"]) === 1 ? "held" : "over";
}

/**
 * One of the few saves right after an agent ends, whose loss would throw away finished, paid work: how its process
 * ended, what its answer brought, the lease proved again, and that its handoff was taken. One transaction, never around
 * the start of a process, so made again it does nothing twice.
 *
 * Only an attempt this worker registered (attemptOpened) waits for a locked database, off the event loop and for about five
 * and a half seconds, or one second once the worker or its work on this project stops. It ends at once when a person
 * presses Stop meanwhile or the attempt is no longer held. After a wait, the write happens only if neither came true, both
 * read under the lock. Without a wait it happens as any other write of the attempt would, except that another worker's
 * attempt is never written to: AttemptLost.
 *
 * What the write needs to know from outside the database (is that process gone?) can take a program, and everyone waits
 * for the database while one runs under the lock. So `ask` gets it before each try, with no transaction open.
 */
export async function saveAttempt<T>(store: Store, runId: number, what: string, clock: () => Date, write: () => T): Promise<T>;
export async function saveAttempt<T, A>(store: Store, runId: number, what: string, clock: () => Date, write: (asked: A) => T, ask: () => A): Promise<T>;
export async function saveAttempt<T>(store: Store, runId: number, what: string, clock: () => Date, write: (asked: unknown) => T, ask?: () => unknown): Promise<T> {
  const owner = owners.get(store)?.get(runId);
  if (owner === undefined) {
    const asked = ask?.();
    return store.transact(() => write(asked));
  }
  const began = performance.now();
  const now = () => standing(store, runId, owner, clock());
  // A Stop that stood before the save is why the agent ended, and this save is what settles it.
  const stoppedBefore = store.applicableStopFor(runId) !== null;
  const over = (): AttemptOver | null => !stoppedBefore && store.applicableStopFor(runId) !== null ? new AttemptOver(what, "the attempt was stopped")
    : now() === "held" ? null : new AttemptOver(what, "the attempt ended");
  let waited = false;
  let stoppingSince: number | null = null;
  /** A stop of the worker or of its project leaves a short lock time to clear. Given up on the first refusal, the finished
   * attempt would stay open until the next start. */
  const stopped = (): boolean => {
    if (!attemptStopping(store, runId)) return false;
    return performance.now() - (stoppingSince ??= performance.now()) >= STOPPING_WAIT_MS;
  };
  /** Whose attempt it is comes before anything else that can go wrong: read before the look, after one that failed, and under the lock. */
  const stillOurs = () => {
    if (now() === "taken") throw new AttemptLost();
    const ended = waited ? over() : null;
    if (ended !== null) throw ended;
  };
  const saved = await retryWriteOnBusy(store, () => {
    let asked: unknown;
    if (ask !== undefined) {
      stillOurs();
      try { asked = ask(); } catch (error) {
        if (!isDatabaseBusy(error)) stillOurs();
        throw error;
      }
    }
    return store.transact(() => {
      stillOurs();
      return write(asked);
    });
  }, {
    // The control loop's round, whatever this connection's own wait: a build's thread has fifteen seconds, which would make it 35.
    budgetMs: 2 * CONTROL_WRITER_WAIT_MS + WRITER_WAIT_MS,
    onBusy: () => { waited = true; },
    shouldStop: () => waited && (over() !== null || stopped()),
  });
  if (saved.ok) return saved.value;
  if (!store.isClosed) {
    if (now() === "taken") throw new AttemptLost();
    const ended = over();
    if (ended !== null) throw ended;
  }
  if (saved.error instanceof SaveChanged) throw saved.error;
  throw new SaveBusy(what, performance.now() - began);
}

/** Any other write of an attempt that met a locked database: its error says how far the attempt was, for the log. */
export function nameBusyWrite(store: Store, runId: number | null, error: unknown): void {
  if (runId === null || !isDatabaseBusy(error) || !(error instanceof Error) || error instanceof SaveBusy || store.isClosed) return;
  const phase = store.getRun(runId)?.phase;
  if (phase != null) error.message += ` (the attempt was at: ${phase.replaceAll("-", " ")})`;
}
