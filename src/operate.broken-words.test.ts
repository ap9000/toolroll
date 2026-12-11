import { describe, expect, test } from "vitest";
import { BROKEN_LOG_WINDOW_MS, BrokenLogLimiter, brokenCause } from "./operate.js";

describe("brokenCause text", () => {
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
    expect(brokenCause(lines).text).toBe("task-1 refused (protected-storage: Safari could not be walked)");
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
    expect(brokenCause(lines).text).toBe(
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
    expect(brokenCause(withSkipped).text).toBe("t-9 skipped (protected-storage)");

    const topLevel = [
      JSON.stringify({ ok: false, command: "tick", reason: "auth-failed", message: "runner token rejected", dispatched: [] }),
    ];
    expect(brokenCause(topLevel).text).toBe("auth-failed: runner token rejected");
  });

  test("names unparseable output or empty output instead of printing a blind generic line", () => {
    expect(brokenCause(["fatal: SQLITE_BUSY: database is locked"]).text).toContain("SQLITE_BUSY: database is locked");
    expect(brokenCause(["fatal: SQLITE_BUSY: database is locked"]).text).not.toContain("a pass broke something");
    expect(brokenCause([]).text).not.toContain("a pass broke something");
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

  test("keys on a hash of the complete failure data so changes past the 3-entry or 160-char display cap are never suppressed", () => {
    const limiter = new BrokenLogLimiter(BROKEN_LOG_WINDOW_MS);
    const t0 = 2_000_000;

    // 1. Changing only the 4th refused entry yields identical shortened text ("...; and 1 more") but a different key.
    const fourOld = brokenCause([
      JSON.stringify({
        dispatched: [1, 2, 3, 4].map(i => ({ id: `task-${i}`, outcome: "refused", reason: "old-cause" })),
      }),
    ]);
    const fourNew = brokenCause([
      JSON.stringify({
        dispatched: [1, 2, 3, 4].map(i => ({ id: `task-${i}`, outcome: "refused", reason: i === 4 ? "new-cause" : "old-cause" })),
      }),
    ]);
    expect(fourOld.text).toBe(fourNew.text);
    expect(fourOld.key).not.toBe(fourNew.key);
    expect(limiter.record("watch: build — ", fourOld.text, t0, fourOld.key)).toBe(`watch: build — ${fourOld.text}`);
    // Exact repeat IS suppressed.
    expect(limiter.record("watch: build — ", fourOld.text, t0 + 1_000, fourOld.key)).toBeNull();
    // Changed 4th entry is NOT suppressed even within the 5-minute window.
    expect(limiter.record("watch: build — ", fourNew.text, t0 + 2_000, fourNew.key)).toBe(`watch: build — ${fourNew.text}`);

    // 2. Changing only detail text beyond the 160-char display cap produces a distinct key and is not suppressed.
    const prefix170 = "x".repeat(170);
    const detailA = brokenCause([
      JSON.stringify({ dispatched: [{ id: "t-long", outcome: "refused", reason: "fence", detail: `${prefix170} cause-A` }] }),
    ]);
    const detailB = brokenCause([
      JSON.stringify({ dispatched: [{ id: "t-long", outcome: "refused", reason: "fence", detail: `${prefix170} cause-B` }] }),
    ]);
    expect(detailA.text).toBe(detailB.text);
    expect(detailA.key).not.toBe(detailB.key);
    expect(limiter.record("watch: build — ", detailA.text, t0 + 3_000, detailA.key)).toBe(`watch: build — ${detailA.text}`);
    expect(limiter.record("watch: build — ", detailB.text, t0 + 4_000, detailB.key)).toBe(`watch: build — ${detailB.text}`);

    // 3. Top-level message/error and unparseable output also hash full text before truncation.
    const msgA = brokenCause([JSON.stringify({ reason: "err", message: `${prefix170} one` })]);
    const msgB = brokenCause([JSON.stringify({ reason: "err", message: `${prefix170} two` })]);
    expect(msgA.text).toBe(msgB.text);
    expect(msgA.key).not.toBe(msgB.key);
    const rawA = brokenCause([`${"y".repeat(220)} tail-1`]);
    const rawB = brokenCause([`${"y".repeat(220)} tail-2`]);
    expect(rawA.text).toBe(rawB.text);
    expect(rawA.key).not.toBe(rawB.key);

    // Flush prints the readable display text, never the raw hash key.
    const flushed = limiter.flush();
    expect(flushed).toEqual([`watch: build — ${fourOld.text} (+1 more in last 5 min)`]);
    expect(flushed[0]).not.toContain(fourOld.key);
  });
});
