/** What a running agent did last, in one line (activity-line.ts): the words, the age, and the five-minute quiet. */
import { describe, expect, test } from "vitest";
import { nowLineOf, activityLine, agoWords, QUIET_AFTER_MS, stepLine } from "./activity-line.js";

const AT = "2026-10-07T12:00:00.000Z";
const after = (ms: number) => Date.parse(AT) + ms;

describe("the last-activity line", () => {
  test("at five minutes of silence it says when it last heard, in neutral words (the needs-you mark is for what needs you)", () => {
    const ran = { what: "Edited files", at: AT, worker: "online" as const };
    expect(activityLine(ran, after(QUIET_AFTER_MS - 1_000)).stale).toBe(false);
    expect(activityLine(ran, after(QUIET_AFTER_MS))).toEqual({ text: "Last update 5 min ago", quiet: false, stale: true });
    expect(activityLine(ran, after(6 * 60_000 + 30_000))).toEqual({ text: "Last update 6 min ago", quiet: false, stale: true });
  });

  test("an offline worker says so, not that the agent is quiet", () => {
    const gone = { what: "Ran a command", at: AT, worker: "offline" as const };
    expect(activityLine(gone, after(40_000))).toEqual({ text: "Worker offline · last word 40 s ago", quiet: true, stale: false });
    expect(activityLine(gone, after(7 * 60_000))).toEqual({ text: "Worker offline · last word 7 min ago", quiet: true, stale: false });
  });

  test("ages read plainly; a clock behind the record never says the future", () => {
    expect(agoWords(-5_000)).toBe("just now");
    expect(agoWords(59_000)).toBe("59 s ago");
    expect(agoWords(2 * 3_600_000)).toBe("2 h ago");
    expect(activityLine({ what: "Read the code", at: AT, worker: "online" }, after(-60_000)).text).toBe("Read the code · just now");
  });
});

describe("Now contract", () => {
  const base = { reason: { code: "phase:agent-running", text: "Preparing the checkout", since: AT }, lastSignalAt: AT, now: after(40000) };
  test.each(["queued", "starting", "running", "blocked", "waiting-you", "paused", "stopping", "done", "failed", "stopped"] as const)("bounds the %s reason and preserves the time", state => {
    const line = nowLineOf({ ...base, state, reason: { ...base.reason, text: "First reason " + "x".repeat(200) } });
    expect(line.text.length).toBeLessThanOrEqual(140);
    expect(line.text).toMatch(/First reason.*40 s ago$/);
    expect(line.tone).toBeTruthy();
    for (const end of [".", "...", "…"]) {
      const text = "Checked the refresh timer" + end;
      const result = nowLineOf({ ...base, state, reason: { ...base.reason, text } });
      expect(result.text.split(" · ")[0]).toBe(end === "." ? text.slice(0, -1) : text);
    }
  });
  test("requires a cause and keeps item position when intent is long or expired", () => {
    const facts = { ...base, state: "running" as const, step: "Read timer.ts" };
    expect(() => nowLineOf({ ...facts, reason: { ...base.reason, text: "" } })).toThrow();
    expect(nowLineOf(facts).text).toContain("timer.ts");
    const items = Array.from({ length: 7 }, (_, i) => ({ text: i === 2 ? "Fix refresh" : "Step " + (i + 1),
      status: i === 0 ? "done" as const : i === 2 ? "active" as const : "todo" as const }));
    const plan = { items, done: 1, total: 7, index: 3, active: "Fix refresh" };
    const intent = { text: "Testing " + "a".repeat(110), at: AT };
    const line = nowLineOf({ ...facts, plan, intent });
    expect(line.text).toMatch(/^Testing.* · item 3 of 7 · 40 s ago$/);
    expect(line.text).not.toContain(plan.active);
    expect(line.plan?.summary).toBe("Plan · 3 of 7 · Fix refresh");
    expect(nowLineOf({ ...facts, plan }).plan?.summary).toBe("Plan · 1 of 7 done");
    expect(nowLineOf({ ...facts, plan, intent, now: after(601000) }).plan?.summary).toBe("Plan · 1 of 7 done");
    expect(nowLineOf({ ...facts, plan }).text).toBe("Fix refresh · item 3 of 7 · 40 s ago");
    expect(line.text.length).toBeLessThanOrEqual(140);
    expect(nowLineOf({ ...facts, plan, intent, now: after(601000) }).text).not.toContain("Testing");
    expect(nowLineOf({ ...facts, plan, intent: { text: "75% done, ETA soon", at: AT } }).text).not.toMatch(/%|ETA/);
  });
});

test("a search of the web is named as one, with or without its words", () => {
  expect(stepLine({ kind: "lookup", target: "node releases", webSearch: true })).toBe("Searching the web for node releases");
  expect(stepLine({ kind: "lookup", webSearch: true })).toBe("Searching the web");
  expect(stepLine({ kind: "lookup", target: "nodejs.org" })).toBe("Looking up nodejs.org");
});
