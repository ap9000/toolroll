/**
 * Worker event-loop lag monitor (loop-lag.ts): logs one line for any block over 1 s wherever it starts in the
 * cadence, naming its length and the labelled work active at the previous tick or entered since; sub-1 s blocks
 * log nothing; stop() clears the timer.
 */
import { expect, test } from "vitest";
import { startLoopLag, type LoopLagHandle, type LoopLagTimers } from "./loop-lag.js";

function fakeClock() {
  let at = 10_000;
  let pending: { fn: () => void; dueAt: number; handle: LoopLagHandle } | null = null;
  let lastDelayMs: number | null = null;
  let unrefCount = 0;
  let clearedCount = 0;
  const timers: LoopLagTimers = {
    setTimeout: (fn, ms) => {
      const handle: LoopLagHandle = { unref() { unrefCount++; } };
      pending = { fn, dueAt: at + ms, handle };
      lastDelayMs = ms;
      return handle;
    },
    clearTimeout: h => {
      if (pending !== null && pending.handle === h) {
        pending = null;
        clearedCount++;
      }
    },
  };
  const flushDue = () => {
    if (pending !== null && at >= pending.dueAt) {
      const current = pending;
      pending = null;
      current.fn();
    }
  };
  return {
    now: () => at,
    timers,
    /** Advance the fake clock without running timers (simulating synchronous CPU/IO work on the event loop). */
    burn(ms: number) { at += ms; },
    /** Advance to the next tick (or past it) and let the due timer fire once, as the event loop does after a block. */
    advance(ms: number) { at += ms; flushDue(); },
    /** Run synchronous work starting `offsetMs` after the previous tick, blocking for `durationMs`, then return to the event loop. */
    block(offsetMs: number, durationMs: number, fn: () => void) {
      at += offsetMs;
      fn();
      at += durationMs;
      flushDue();
    },
    get delayMs() { return lastDelayMs; },
    get unrefCount() { return unrefCount; },
    get clearedCount() { return clearedCount; },
    get armed() { return pending !== null; },
  };
}

test("logs one line for a 1.1 s block starting at any offset in the 50 ms cadence, and logs nothing for 0.99 s blocks", () => {
  for (const offset of [0, 10, 25, 49]) {
    const clock = fakeClock();
    const lines: string[] = [];
    const lag = startLoopLag({ say: line => lines.push(line), now: clock.now, timers: clock.timers });
    expect(clock.delayMs).toBe(50);
    expect(clock.unrefCount).toBe(1);

    // A 0.99 s synchronous block starting at this offset never logs.
    clock.block(offset, 990, () => {
      lag.during("reconcile:cleanup", () => {});
    });
    expect(lines, `0.99s at offset ${offset}`).toEqual([]);
    expect(clock.armed).toBe(true);

    // A 1.1 s synchronous block starting at this offset logs once, naming the active label.
    clock.block(offset, 1_100, () => {
      lag.during("reconcile:landed work", () => {});
    });
    expect(lines, `1.1s at offset ${offset}`).toHaveLength(1);
    expect(lines[0], `1.1s at offset ${offset}`).toContain("reconcile:landed work");
    expect(lines[0], `1.1s at offset ${offset}`).toContain("1.1s");

    lag.stop();
    expect(clock.armed).toBe(false);
    expect(clock.clearedCount).toBe(1);
  }
});

test("tracks async and sync labels across ticks, releases on throw/reject, reports idle, and clears on stop", async () => {
  const clock = fakeClock();
  const lines: string[] = [];
  const lag = startLoopLag({ say: line => lines.push(line), now: clock.now, timers: clock.timers });

  // Under 1 s (0.5 s late): logs nothing.
  let releaseLanded: () => void = () => {};
  const landed = lag.during("landed work", () => new Promise<void>(done => { releaseLanded = done; }));
  clock.advance(50 + 500);
  expect(lines).toEqual([]);

  // Exactly 1.0 s late: not over 1 s, logs nothing.
  clock.advance(50 + 1_000);
  expect(lines).toEqual([]);

  // 1.5 s late inside async "landed work": logs one line naming "landed work" and 1.5s.
  lag.during("short", () => clock.burn(10));
  await lag.during("lease", async () => {
    clock.burn(240);
    await Promise.resolve();
    clock.burn(1_300);
  });
  clock.advance(0);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("landed work");
  expect(lines[0]).toContain("1.5s");
  expect(lines[0]).toContain("longest measured sync: lease 240ms");
  releaseLanded();
  await landed;

  // Normal tick resets activeAtLastTick.
  clock.advance(50);
  expect(lines).toHaveLength(1);

  // Synchronous work that enters and exits before the late tick still gets named.
  expect(lag.during("tick", () => { clock.burn(2); return 42; })).toBe(42);
  clock.advance(50 + 1_400);
  expect(lines).toHaveLength(2);
  expect(lines[1]).toContain("tick");
  expect(lines[1]).toContain("1.4s");
  expect(lines[1]).not.toContain("landed work");
  expect(lines[1]).not.toContain("measured sync");

  // Idle block over 1 s logs idle.
  clock.advance(50 + 1_200);
  expect(lines).toHaveLength(3);
  expect(lines[2]).toContain("idle");
  expect(lines[2]).toContain("1.2s");
  expect(lines[2]).not.toContain("lease");

  // Throwing sync and rejecting async work still releases its label.
  expect(() => lag.during("bad-sync", () => { throw new Error("boom"); })).toThrow("boom");
  await expect(lag.during("bad-async", async () => { throw new Error("async-boom"); })).rejects.toThrow("async-boom");
  clock.advance(50);
  clock.advance(50 + 1_300);
  expect(lines[3]).toContain("idle");
  expect(lines[3]).not.toContain("bad-sync");
  expect(lines[3]).not.toContain("bad-async");

  // stop() clears the timer and ignores any further clock advances.
  lag.stop();
  expect(clock.armed).toBe(false);
  expect(clock.clearedCount).toBe(1);
  clock.advance(50 + 5_000);
  expect(lines).toHaveLength(4);
});
