import { afterEach, expect, test, vi } from "vitest";
import { busyRetryAfter, startMaintenance } from "./maintenance.js";

afterEach(() => vi.useRealTimers());

test("maintenance keeps its cadence and stop invokes onStop synchronously without waiting for future ticks", async () => {
  vi.useFakeTimers();
  const stopHook = vi.fn();
  const run = vi.fn(async () => {});
  const maintenance = startMaintenance({
    intervalMs: 100,
    shouldStop: () => false,
    onError: error => { throw error; },
    run,
    onStop: stopHook,
  });
  try {
    await maintenance.runNow();
    await vi.advanceTimersByTimeAsync(300);
    expect(run).toHaveBeenCalledTimes(4);
    const stopped = maintenance.stop();
    expect(stopHook).toHaveBeenCalledTimes(1);
    await stopped;
    await maintenance.stop();
    await vi.advanceTimersByTimeAsync(2000);
    expect(run).toHaveBeenCalledTimes(4);
    expect(stopHook).toHaveBeenCalledTimes(1);
  } finally {
    await maintenance.stop();
  }
});

test("a reconcile already in progress sees its owner stopped before launching follow-up work", async () => {
  let stoppedFlag = false;
  let resume!: () => void;
  const ready = new Promise<void>(resolve => { resume = resolve; });
  const started = vi.fn();
  const launched = vi.fn();
  const maintenance = startMaintenance({
    intervalMs: 1000,
    shouldStop: () => false,
    onError: error => { throw error; },
    run: async () => {
      started();
      await ready;
      if (!stoppedFlag) launched();
    },
    onStop: () => { stoppedFlag = true; },
  });
  const running = maintenance.runNow();
  await Promise.resolve();
  expect(started).toHaveBeenCalledTimes(1);
  const stopped = maintenance.stop();
  expect(stoppedFlag).toBe(true);
  resume();
  await Promise.all([running, stopped]);
  expect(launched).not.toHaveBeenCalled();
});

test("a pass that failed on a busy database runs again after 5, 10 and 30 s, then waits for its interval (self-healing)", async () => {
  vi.useFakeTimers();
  const busy = Object.assign(new Error("database is locked"), { errcode: 5 });
  let failing = true;
  const run = vi.fn(async () => { if (failing) throw busy; });
  const errors: unknown[] = [];
  const maintenance = startMaintenance({
    intervalMs: 300_000,
    shouldStop: () => false,
    onError: error => errors.push(error),
    run,
    retryAfter: (error, n) => busyRetryAfter((error as { errcode?: number }).errcode === 5, n),
  });
  try {
    await maintenance.runNow();
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(run).toHaveBeenCalledTimes(4);
    // The quick retries are spent: the next pass is the ordinary one.
    await vi.advanceTimersByTimeAsync(200_000);
    expect(run).toHaveBeenCalledTimes(4);
    failing = false;
    await vi.advanceTimersByTimeAsync(55_000);
    expect(run).toHaveBeenCalledTimes(5);
    // Succeeding starts the count again; a failure that isn't busy never retries early.
    failing = true;
    run.mockImplementationOnce(async () => { throw new Error("corrupt"); });
    await maintenance.runNow();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(6);
  } finally {
    await maintenance.stop();
  }
  expect(errors).toHaveLength(5);
});
