/**
 * Worker event-loop lag monitor (loop-lag.ts): logs one line for any block over 1 s, naming its length and the
 * labelled work active at the previous tick or entered since; blocks under 1 s log nothing; stop() clears the timer.
 */
import { expect, test } from "vitest";
import { startLoopLag, type LoopLagHandle, type LoopLagTimers } from "./loop-lag.js";

function fakeClock() {
  let at = 10_000;
  let tick: (() => void) | null = null;
  let intervalMs: number | null = null;
  let unrefd = false;
  let cleared = false;
  const handle: LoopLagHandle = { unref() { unrefd = true; } };
  const timers: LoopLagTimers = {
    setInterval(fn, ms) { tick = fn; intervalMs = ms; return handle; },
    clearInterval(h) { if (h === handle) cleared = true; },
  };
  return {
    now: () => at,
    timers,
    advance(ms: number) { at += ms; tick?.(); },
    get intervalMs() { return intervalMs; },
    get unrefd() { return unrefd; },
    get cleared() { return cleared; },
  };
}

test("logs one line for a block over 1 s naming length and active work, ignores blocks under 1 s, and clears on stop", async () => {
  const clock = fakeClock();
  const lines: string[] = [];
  const lag = startLoopLag({ say: line => lines.push(line), now: clock.now, timers: clock.timers });
  expect(clock.intervalMs).toBe(250);
  expect(clock.unrefd).toBe(true);

  // Under 1 s (0.5 s late = 750 ms elapsed): logs nothing.
  let releaseLanded: () => void = () => {};
  const landed = lag.during("landed work", () => new Promise<void>(done => { releaseLanded = done; }));
  clock.advance(250 + 500);
  expect(lines).toEqual([]);

  // Exactly 1.0 s late (1250 ms elapsed): not over 1 s, logs nothing.
  clock.advance(250 + 1_000);
  expect(lines).toEqual([]);

  // 1.5 s late (1750 ms elapsed) inside "landed work": logs one line naming "landed work" and 1.5s.
  clock.advance(250 + 1_500);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("landed work");
  expect(lines[0]).toContain("1.5s");
  releaseLanded();
  await landed;

  // Normal tick resets activeAtLastTick.
  clock.advance(250);
  expect(lines).toHaveLength(1);

  // Synchronous work that enters and exits before the late tick still gets named.
  expect(lag.during("tick", () => 42)).toBe(42);
  clock.advance(250 + 1_400);
  expect(lines).toHaveLength(2);
  expect(lines[1]).toContain("tick");
  expect(lines[1]).toContain("1.4s");
  expect(lines[1]).not.toContain("landed work");

  // Idle block over 1 s logs idle.
  clock.advance(250 + 1_200);
  expect(lines).toHaveLength(3);
  expect(lines[2]).toContain("idle");
  expect(lines[2]).toContain("1.2s");

  // Throwing sync and rejecting async work still releases its label.
  expect(() => lag.during("bad-sync", () => { throw new Error("boom"); })).toThrow("boom");
  await expect(lag.during("bad-async", async () => { throw new Error("async-boom"); })).rejects.toThrow("async-boom");
  clock.advance(250);
  clock.advance(250 + 1_300);
  expect(lines[3]).toContain("idle");
  expect(lines[3]).not.toContain("bad-sync");
  expect(lines[3]).not.toContain("bad-async");

  // stop() clears the interval and ignores subsequent ticks.
  lag.stop();
  expect(clock.cleared).toBe(true);
  clock.advance(250 + 5_000);
  expect(lines).toHaveLength(4);
});
