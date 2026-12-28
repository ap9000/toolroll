/**
 * Bounded exponential-backoff retry for SQLite writes on SQLITE_BUSY: yields the event loop via `writerFree` / timers
 * between attempts so watch lease heartbeats and other timers never starve. Non-busy errors rethrow immediately, and
 * a persistent lock past `budgetMs` returns `{ ok: false, error }` instead of silently swallowing SQLITE_BUSY.
 */
import { markWriterBusy, writerFree, writerRecentlyBusy, WriterBusy, WRITER_WAIT_MS } from "./loop-yield.js";
import { briefly, isDatabaseBusy, type Store } from "./store.js";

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
  let attempt = 0;
  // Past the budget, one zero-wait try (it can't block the loop): a stale busy mark must never skip it, or a lease
  // release at a shutdown deadline is left to expire even though the lock has cleared.
  const lastChance = (busyError: Error): { ok: true; value: T } | { ok: false; error: Error } => {
    try {
      return { ok: true, value: briefly(store, write, 0) };
    } catch (lastError) {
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
    const free = (await writerFree(store, 0, options.shouldStop === undefined ? {} : { shouldStop: options.shouldStop }))
      && !writerRecentlyBusy(store);
    // A stop or handoff can arrive while we awaited the lock check: re-check synchronously right before the write.
    if (options.shouldStop?.() === true) return { ok: false, error: new WriterBusy() };
    if (free) {
      try {
        return { ok: true, value: briefly(store, write, attemptWaitMs) };
      } catch (error) {
        if (!isDatabaseBusy(error)) throw error;
        markWriterBusy(store);
        busyError = asError(error);
      }
    } else {
      busyError = new WriterBusy();
    }
    options.onBusy?.(busyError, attempt);
    if (options.shouldStop?.() === true) return { ok: false, error: busyError };
    if (performance.now() >= deadline) return lastChance(busyError);
    // Wait asynchronously (yielding the event loop) until the write lock is free or our bounded backoff slice elapses.
    for (;;) {
      const remaining = deadline - performance.now();
      if (remaining <= 0 || options.shouldStop?.() === true) break;
      const waitMs = Math.min(delayMs, remaining);
      const start = performance.now();
      const ready = await writerFree(store, waitMs, options.shouldStop === undefined ? {} : { shouldStop: options.shouldStop });
      const waited = performance.now() - start;
      delayMs = Math.min(maxDelayMs, delayMs * 2);
      if (ready) {
        // If writerFree returned immediately (race or synthetic busy error), yield briefly so we never hot-spin.
        if (waited < Math.min(waitMs, 10)) {
          const rest = Math.min(waitMs - waited, Math.max(0, deadline - performance.now()));
          if (rest > 0) await new Promise(done => setTimeout(done, rest));
        }
        break;
      }
    }
    if (options.shouldStop?.() === true) return { ok: false, error: busyError };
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
