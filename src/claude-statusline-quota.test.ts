import { expect, test } from "vitest";
import { captureClaudeStatusLine, claudeStatusLineLimits } from "./claude-statusline-quota.js";
import { outOfQuota } from "./fallback.js";
import { openStore } from "./store.js";
import { refreshSubscriptions } from "./subscription-usage.js";

const now = new Date("2027-01-01T00:00:00Z");
const seconds = now.getTime() / 1000 + 3600;
const resetsAt = new Date(seconds * 1000).toISOString();
const window = (used_percentage: unknown, resets_at: unknown = seconds) => ({ used_percentage, resets_at });
const payload = { version: "2.1.80", session_id: "private", rate_limits: {
  five_hour: window(0.6), seven_day: window(100), seven_day_opus: window(68.62), five_hour_sonnet: window(0),
  seven_day_haiku: window(10), seven_day_untrusted: window(100),
} };

test("statusLine percentages are already scaled and only binding Claude window names survive", () => {
  const sample = claudeStatusLineLimits(JSON.stringify(payload));
  expect(sample).toMatchObject({ provider: "claude", plan: null, partial: true, billing: "subscription" });
  expect(sample?.windows.map(w => [w.window, w.usedPercent, w.windowMinutes])).toEqual([
    ["five_hour", 0.6, 300], ["five_hour_sonnet", 0, 300], ["seven_day", 100, 10080],
    ["seven_day_opus", 68.6, 10080], ["seven_day_haiku", 10, 10080],
  ]);
  expect(sample?.windows.every(w => !w.reached && w.resetsAt === resetsAt)).toBe(true);
  expect(JSON.stringify(sample)).not.toContain("private");
  for (const bad of [null, [], {}, "{", " ".repeat(64001) + JSON.stringify(payload), { ...payload, version: "2.1.79" },
    { ...payload, version: "2.1.80-beta" }]) expect(claudeStatusLineLimits(bad)).toBeNull();
  for (const bad of [window(-1), window(101), window("54"), window(NaN), window(1, null), window(1, seconds * 1000)]) {
    const row = claudeStatusLineLimits({ rate_limits: { five_hour: bad, seven_day: window(50) } }, "2.1.81");
    expect(row?.windows.map(w => w.window)).toEqual(["seven_day"]);
  }
});

test("passive reads spend no Claude turn and cannot clear a stream rejection or create a fallback", async () => {
  const store = openStore(":memory:");
  try {
    store.recordProviderLimits({ provider: "claude", plan: null, windows: [
      { window: "seven_day_opus", usedPercent: 100, windowMinutes: 10080, resetsAt, reached: true },
    ] }, new Date(now.getTime() - 1000));
    const before = store.providerLimits();
    const result = await refreshSubscriptions(store, null, {
      now, skipCodex: true, forceClaude: true, statusLine: { payload, currentSession: () => true },
      readers: { claude: async () => { throw Error("Unexpected Claude request"); }, openrouterKeys: () => ({ key: false, managementKey: false }) },
    });
    expect(result.claude?.windows.find(w => w.window === "seven_day_opus")?.reached).toBe(true);
    expect(captureClaudeStatusLine(store, payload, now, () => false)).toBeNull();
    expect(captureClaudeStatusLine(store, payload, new Date(resetsAt), () => true)).toBeNull();
    expect(store.providerLimits()).toEqual(before);
    expect(outOfQuota(store, { provider: "claude", model: "sonnet" }, now)).toBeNull();
    expect(outOfQuota(store, { provider: "claude", model: "opus" }, now)).toEqual({ window: "weekly", resetAt: resetsAt });
  } finally { store.close(); }
});
