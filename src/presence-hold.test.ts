import { afterEach, describe, expect, test } from "vitest";
import {
  DEFAULT_IDLE_THRESHOLD_MS,
  PresenceHold,
  markLocalActivity,
  parseHidIdleTimeMs,
  parseScreenLocked,
  resetLocalActivityForTest,
  type PresenceSnapshot,
} from "./presence-hold.js";

afterEach(() => {
  resetLocalActivityForTest();
});

describe("macOS ioreg parsers", () => {
  test("parseHidIdleTimeMs converts nanoseconds to milliseconds", () => {
    const sample = `
      | | |   "HIDIdleTime" = 45000000000
      | | |   "HIDParameters" = {}
    `;
    expect(parseHidIdleTimeMs(sample)).toBe(45_000);
    expect(parseHidIdleTimeMs("no idle time here")).toBeNull();
  });

  test("parseScreenLocked detects locked vs unlocked console sessions", () => {
    const unlocked = `"IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes,"kCGSSessionLoginDoneKey"=Yes,"kCGSSessionUserNameKey"="alex"})`;
    expect(parseScreenLocked(unlocked)).toBe(false);

    const lockedYes = `"IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes,"CGSSessionScreenIsLocked"=Yes,"kCGSSessionUserNameKey"="alex"})`;
    expect(parseScreenLocked(lockedYes)).toBe(true);

    const lockedBool = `CGSSessionScreenIsLocked = 1;`;
    expect(parseScreenLocked(lockedBool)).toBe(true);

    const unlockedBool = `CGSSessionScreenIsLocked = 0;`;
    expect(parseScreenLocked(unlockedBool)).toBe(false);

    const emptyConsole = `"IOConsoleUsers" = ()`;
    expect(parseScreenLocked(emptyConsole)).toBe(true);

    expect(parseScreenLocked("unrelated output")).toBeNull();
  });
});

describe("PresenceHold", () => {
  test("holds alerts while Mac is unlocked and idle < 5 minutes, and cancels with zero buzz when answered", async () => {
    let now = 1_000_000;
    const delivered: string[] = [];
    const hold = new PresenceHold<string>({
      clock: () => now,
      probe: () => ({ screenLocked: false, idleMs: 30_000 }),
      deliver: item => { delivered.push(item); },
    });

    expect(hold.idleThresholdMs).toBe(DEFAULT_IDLE_THRESHOLD_MS);
    expect(await hold.enqueue("n-1", "alert-1")).toBe("held");
    expect(hold.isHeld("n-1")).toBe(true);
    expect(delivered).toEqual([]);

    // Duplicate enqueue while held is a no-op
    expect(await hold.enqueue("n-1", "alert-1")).toBe("already_held");

    // Still under 5 min -> stays held
    now += 120_000;
    expect(await hold.tick()).toEqual({ flushed: [], cancelled: [] });
    expect(delivered).toEqual([]);

    // User answers on Mac/Web -> cancel -> zero buzz!
    expect(hold.cancel("n-1")).toBe(true);
    expect(hold.isHeld("n-1")).toBe(false);
    now += 600_000;
    expect(await hold.tick()).toEqual({ flushed: [], cancelled: [] });
    expect(delivered).toEqual([]);
  });

  test("delivers immediately when screen is locked, even if idle=0 and heartbeat is fresh", async () => {
    const now = 1_000_000;
    markLocalActivity(now);
    const delivered: string[] = [];
    const hold = new PresenceHold<string>({
      clock: () => now,
      probe: () => ({ screenLocked: true, idleMs: 0 }),
      deliver: item => { delivered.push(item); },
    });

    const decision = await hold.evaluatePresence();
    expect(decision.shouldHold).toBe(false);
    expect(decision.reason).toBe("screen_locked");

    expect(await hold.enqueue("n-lock", "urgent")).toBe("sent");
    expect(delivered).toEqual(["urgent"]);
    expect(hold.heldCount).toBe(0);
  });

  test("delivers immediately when Mac idle >= threshold (default 300s)", async () => {
    const delivered: string[] = [];
    const hold = new PresenceHold<string>({
      probe: () => ({ screenLocked: false, idleMs: 300_000 }),
      deliver: item => { delivered.push(item); },
    });

    const decision = await hold.evaluatePresence();
    expect(decision.shouldHold).toBe(false);
    expect(decision.reason).toBe("idle");
    expect(await hold.enqueue("n-idle", "alert-idle")).toBe("sent");
    expect(delivered).toEqual(["alert-idle"]);
  });

  test("delivers immediately when no Mac presence/heartbeat exists, and holds with fresh local heartbeat", async () => {
    let now = 2_000_000;
    const delivered: string[] = [];
    const hold = new PresenceHold<string>({
      clock: () => now,
      probe: () => ({ screenLocked: null, idleMs: null }),
      deliver: item => { delivered.push(item); },
    });

    // No heartbeat yet -> deliver immediately
    expect((await hold.evaluatePresence()).reason).toBe("no_mac_heartbeat");
    expect(await hold.enqueue("n-1", "a1")).toBe("sent");
    expect(delivered).toEqual(["a1"]);

    // User interacts with local Mac/Web UI -> holds
    hold.markLocalActivity(now);
    expect((await hold.evaluatePresence()).shouldHold).toBe(true);
    expect(await hold.enqueue("n-2", "a2")).toBe("held");
    expect(delivered).toEqual(["a1"]);

    // Heartbeat expires after 5 min -> tick flushes
    now += DEFAULT_IDLE_THRESHOLD_MS;
    expect(await hold.tick()).toEqual({ flushed: ["n-2"], cancelled: [] });
    expect(delivered).toEqual(["a1", "a2"]);
  });

  test("flushes held alerts immediately when Mac locks before the hold window elapses", async () => {
    let now = 5_000_000;
    let snapshot: PresenceSnapshot = { screenLocked: false, idleMs: 5_000 };
    const delivered: string[] = [];
    const hold = new PresenceHold<string>({
      clock: () => now,
      probe: () => snapshot,
      deliver: item => { delivered.push(item); },
    });

    expect(await hold.enqueue("n-1", "a1")).toBe("held");
    expect(await hold.enqueue("n-2", "a2")).toBe("held");

    // 10 seconds later, user locks Mac and walks away -> immediate flush on next tick!
    now += 10_000;
    snapshot = { screenLocked: true, idleMs: 15_000 };
    expect(await hold.tick()).toEqual({ flushed: ["n-1", "n-2"], cancelled: [] });
    expect(delivered).toEqual(["a1", "a2"]);
  });

  test("flushes unanswered held alerts after hold window, skipping ones answered before flush via isStillPending", async () => {
    let now = 10_000_000;
    const answered = new Set<string>();
    const delivered: string[] = [];
    const hold = new PresenceHold<string>({
      idleThresholdMs: 60_000,
      holdWindowMs: 60_000,
      clock: () => now,
      probe: () => ({ screenLocked: false, idleMs: 2_000 }),
      isStillPending: item => !answered.has(item),
      deliver: item => { delivered.push(item); },
    });

    expect(await hold.enqueue("n-1", "n-1")).toBe("held");
    expect(await hold.enqueue("n-2", "n-2")).toBe("held");

    // n-1 gets answered before flush
    answered.add("n-1");

    // Hold window elapses even while Mac is still unlocked & active
    now += 60_000;
    expect(await hold.tick()).toEqual({ flushed: ["n-2"], cancelled: ["n-1"] });
    expect(delivered).toEqual(["n-2"]);
  });
});
