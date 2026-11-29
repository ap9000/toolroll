/** Serialized background maintenance. It schedules no agent work: callers
 * retain dispatch, ownership and recovery policy. Slow passes never overlap. */
export function startMaintenance(args: {
  intervalMs: number;
  run: () => Promise<void>;
  shouldStop: () => boolean;
  onError: (error: unknown) => void;
  /** Synchronously cancel owned background work before waiting for the current pass. */
  onStop?: () => void;
  /** After a failed pass: run again after this many ms (a quick retry, self-healing item 4), or null to wait for the
   * ordinary interval. `failuresInARow` counts from 1; a pass that succeeds starts it again. */
  retryAfter?: (error: unknown, failuresInARow: number) => number | null;
}): { runNow: () => Promise<void>; stop: () => Promise<void> } {
  if (!Number.isSafeInteger(args.intervalMs) || args.intervalMs < 1 || args.intervalMs > 2_147_483_647) {
    throw new Error("maintenance interval must be an integer from 1 to 2147483647 milliseconds");
  }
  let stopped = false;
  let pending: Promise<void> | null = null;
  let failures = 0;
  let retry: ReturnType<typeof setTimeout> | null = null;
  const runNow = (): Promise<void> => {
    if (stopped || args.shouldStop()) return Promise.resolve();
    if (pending !== null) return pending;
    if (retry !== null) { clearTimeout(retry); retry = null; }
    pending = Promise.resolve().then(async () => {
      if (!stopped && !args.shouldStop()) {
        await args.run();
        failures = 0;
      }
    }).catch(error => {
      failures++;
      try { args.onError(error); } catch { /* Reporting cannot create an unhandled timer rejection. */ }
      let again: number | null = null;
      try { again = args.retryAfter?.(error, failures) ?? null; } catch { again = null; }
      if (again !== null && !stopped) {
        retry = setTimeout(() => { retry = null; void runNow(); }, again);
        retry.unref?.();
      }
    }).finally(() => { pending = null; });
    return pending;
  };
  const timer = setInterval(() => { void runNow(); }, args.intervalMs);
  timer.unref?.();
  return {
    runNow,
    stop: async () => {
      if (!stopped) {
        stopped = true;
        clearInterval(timer);
        if (retry !== null) { clearTimeout(retry); retry = null; }
        args.onStop?.();
      }
      await pending;
    },
  };
}

/** The quick retries after a pass failed because the database was busy: 5, 10 and 30 seconds, then the ordinary
 * interval. Any other failure waits for the interval, as before. */
export const BUSY_RETRY_MS: readonly number[] = [5_000, 10_000, 30_000];
export function busyRetryAfter(busy: boolean, failuresInARow: number, steps: readonly number[] = BUSY_RETRY_MS): number | null {
  return busy ? steps[failuresInARow - 1] ?? null : null;
}
