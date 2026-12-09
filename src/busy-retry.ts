/**
 * Bounded exponential-backoff retry for SQLite writes on SQLITE_BUSY: yields the event loop via `writerFree` / timers
 * between attempts so watch lease heartbeats and other timers never starve. Non-busy errors rethrow immediately, and
 * a persistent lock past `budgetMs` returns `{ ok: false, error }` instead of silently swallowing SQLITE_BUSY.
 */
import { writerFree, WriterBusy, WRITER_WAIT_MS } from "./loop-yield.js";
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
  const attemptWaitMs = Math.max(0, options.attemptWaitMs ?? 50);
  const maxDelayMs = Math.max(1, options.maxDelayMs ?? 250);
  let delayMs = Math.max(1, options.initialDelayMs ?? 25);
  const deadline = performance.now() + budgetMs;
  let attempt = 0;

  for (;;) {
    attempt++;
    try {
      return { ok: true, value: briefly(store, write, attemptWaitMs) };
    } catch (error) {
      if (!isDatabaseBusy(error)) throw error;
      const busyError = asError(error);
      options.onBusy?.(busyError, attempt);
      if (performance.now() >= deadline || options.shouldStop?.() === true) {
        return { ok: false, error: busyError };
      }
      // Wait asynchronously (yielding the event loop) until the write lock is free or our bounded backoff slice elapses.
      for (;;) {
        const remaining = deadline - performance.now();
        if (remaining <= 0 || options.shouldStop?.() === true) break;
        const waitMs = Math.min(delayMs, remaining);
        const start = performance.now();
        const free = await writerFree(store, waitMs, options.shouldStop === undefined ? {} : { shouldStop: options.shouldStop });
        const waited = performance.now() - start;
        delayMs = Math.min(maxDelayMs, delayMs * 2);
        if (free) {
          // If writerFree returned immediately (race or synthetic busy error), yield briefly so we never hot-spin.
          if (waited < Math.min(waitMs, 10)) {
            const rest = Math.min(waitMs - waited, Math.max(0, deadline - performance.now()));
            if (rest > 0) await new Promise(done => setTimeout(done, rest));
          }
          break;
        }
      }
      if (options.shouldStop?.() === true) return { ok: false, error: busyError };
      if (performance.now() >= deadline) {
        try {
          return { ok: true, value: briefly(store, write, 0) };
        } catch (lastError) {
          if (!isDatabaseBusy(lastError)) throw lastError;
          return { ok: false, error: asError(lastError) };
        }
      }
    }
  }
}
