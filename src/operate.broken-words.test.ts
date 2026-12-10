import { describe, expect, test } from "vitest";
import { BROKEN_LOG_WINDOW_MS, BrokenLogLimiter, brokenWords } from "./operate.js";

describe("brokenWords", () => {
  test("names refused entries with their reason and detail instead of the generic fallback", () => {
    const lines = [
      JSON.stringify({
        ok: false,
        command: "tick",
        dispatched: [
          { id: "task-1", outcome: "refused", reason: "protected-storage", detail: "Safari could not be walked" },
        ],
      }),
    ];
    expect(brokenWords(lines)).toBe("task-1 refused (protected-storage: Safari could not be walked)");
  });

  test("includes both failed and refused entries and caps at 3 with a remainder count", () => {
    const lines = [
      JSON.stringify({
        ok: false,
        command: "tick",
        dispatched: [
          { id: "t-1", outcome: "failed", reason: "git", detail: "locked" },
          { id: "t-2", outcome: "refused", reason: "protected-storage" },
          { id: "t-3", outcome: "refused", reason: "stale-approval", detail: "route changed" },
          { id: "t-4", outcome: "failed", reason: "timeout" },
        ],
      }),
    ];
    expect(brokenWords(lines)).toBe(
      "t-1 failed (git: locked); t-2 refused (protected-storage); t-3 refused (stale-approval: route changed); and 1 more",
    );
  });

  test("falls back to skipped entries or top-level envelope reason/message and tolerates trailing non-JSON lines", () => {
    const withSkipped = [
      JSON.stringify({
        ok: false,
        command: "tick",
        reason: "nothing-dispatched",
        dispatched: [{ id: "t-9", outcome: "skipped", reason: "protected-storage" }],
      }),
      "",
    ];
    expect(brokenWords(withSkipped)).toBe("t-9 skipped (protected-storage)");

    const topLevel = [
      JSON.stringify({ ok: false, command: "tick", reason: "auth-failed", message: "runner token rejected", dispatched: [] }),
    ];
    expect(brokenWords(topLevel)).toBe("auth-failed: runner token rejected");
  });

  test("names unparseable output or empty output instead of printing a blind generic line", () => {
    expect(brokenWords(["fatal: SQLITE_BUSY: database is locked"])).toContain("SQLITE_BUSY: database is locked");
    expect(brokenWords(["fatal: SQLITE_BUSY: database is locked"])).not.toContain("a pass broke something");
    expect(brokenWords([])).not.toContain("a pass broke something");
  });
});

describe("BrokenLogLimiter", () => {
  test("rate-limits identical repeats to one line per distinct cause per 5 min with a count", () => {
    expect(BROKEN_LOG_WINDOW_MS).toBe(5 * 60_000);
    const limiter = new BrokenLogLimiter(BROKEN_LOG_WINDOW_MS);
    const t0 = 1_000_000;

    // First occurrence of cause A prints immediately.
    expect(limiter.record("watch: build — ", "t-1 refused (protected-storage)", t0)).toBe(
      "watch: build — t-1 refused (protected-storage)",
    );

    // 99 identical repeats within 5 min are suppressed.
    for (let i = 1; i <= 99; i++) {
      expect(limiter.record("watch: build — ", "t-1 refused (protected-storage)", t0 + i * 1_000)).toBeNull();
    }

    // A distinct cause B in the same window prints immediately.
    expect(limiter.record("watch: build — ", "t-2 failed (git)", t0 + 10_000)).toBe(
      "watch: build — t-2 failed (git)",
    );

    // Once 5 min passes, the next occurrence of cause A emits one line carrying the count (100× in last 5 min).
    expect(limiter.record("watch: build — ", "t-1 refused (protected-storage)", t0 + BROKEN_LOG_WINDOW_MS)).toBe(
      "watch: build — t-1 refused (protected-storage) (100× in last 5 min)",
    );

    // Further repeats within the new window are suppressed again, and flush reports them on exit.
    expect(limiter.record("watch: build — ", "t-1 refused (protected-storage)", t0 + BROKEN_LOG_WINDOW_MS + 5_000)).toBeNull();
    expect(limiter.record("watch: build — ", "t-1 refused (protected-storage)", t0 + BROKEN_LOG_WINDOW_MS + 10_000)).toBeNull();
    expect(limiter.flush()).toEqual(["watch: build — t-1 refused (protected-storage) (+2 more in last 5 min)"]);
    expect(limiter.flush()).toEqual([]);
  });
});
