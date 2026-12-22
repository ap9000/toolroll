import { afterEach, describe, expect, it, vi } from "vitest";
import { nextPollMs, POLL_FIRST_MS, until } from "../scripts/e2e-kit.mjs";

// until() pauses start short and grow toward everyMs, so a condition that becomes true quickly is seen quickly, while a
// long wait still settles to one try every everyMs and never spins.

describe("nextPollMs", () => {
  it("grows 50, 150, 250 and doubles after that, up to everyMs", () => {
    const pauses = [POLL_FIRST_MS];
    for (let i = 0; i < 8; i++) pauses.push(nextPollMs(pauses[i]!, 1500));
    expect(pauses).toEqual([50, 150, 250, 500, 1000, 1500, 1500, 1500, 1500]);
  });

  it("never pauses longer than a short everyMs, and never gets shorter", () => {
    expect(nextPollMs(50, 100)).toBe(100);
    expect(nextPollMs(100, 100)).toBe(100);
    expect(nextPollMs(20, 20)).toBe(20);
    expect(nextPollMs(3000, 1500)).toBe(3000);
  });
});

describe("until", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("returns at once when the condition already holds", async () => {
    let tries = 0;
    expect(await until("ready", async () => { tries++; return "yes"; })).toBe("yes");
    expect(tries).toBe(1);
  });

  it("sees a condition that turns true after 60 ms well before the old 1500 ms pause", async () => {
    vi.useFakeTimers();
    const start = Date.now();
    let seenAt = -1;
    const waiting = until("soon", async () => { if (Date.now() - start < 60) return false; seenAt = Date.now() - start; return true; });
    await vi.advanceTimersByTimeAsync(250);
    expect(await waiting).toBe(true);
    // Tries at 0, 50 and 200 ms: seen at 200 ms, where a fixed 1500 ms pause would first look again at 1500 ms.
    expect(seenAt).toBe(200);
  });

  it("still times out, naming what it waited for, without pausing past the deadline", async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const waiting = until("never", async () => false, { timeoutMs: 1000, everyMs: 1500 }).catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(1000);
    const error = await waiting;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/Timed out after 1 s waiting for never/);
    expect(Date.now() - start).toBe(1000);
  });
});
