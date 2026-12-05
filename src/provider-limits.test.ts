import { describe, expect, test } from "vitest";
import { openStore, providerLimitSamples } from "./store.js";
import { geminiLimitsOf } from "./provider-limits.js";

const bucket = (id: string, window: string, remaining_fraction: unknown, reset_time = "2026-12-08T07:12:10Z") => ({ id, window, remaining_fraction, reset_time });
const document = (groups: unknown) => ({ status: "SUCCESS", num_turns: 0, command: { name: "usage", data: { groups } } });
const group = (buckets: unknown[]) => ({ name: "Gemini Models", buckets });

describe("Antigravity usage contract", () => {
  test("maps known groups and windows, bounding fractions and treating the epoch as unused", () => {
    const reading = geminiLimitsOf(document([
      group([bucket("gemini-weekly", "weekly", 0.579412043094635), bucket("gemini-5h", "5h", 0.8101559281349182)]),
      { name: "Claude and GPT models", buckets: [bucket("3p-weekly", "weekly", 1, "1970-01-01T00:00:00Z"), bucket("3p-5h", "5h", 0)] },
    ]));
    expect(reading).toEqual({ provider: "antigravity", plan: null, partial: true, windows: [
      { window: "seven_day", usedPercent: 42.1, windowMinutes: 10080, resetsAt: "2026-12-08T07:12:10.000Z", reached: false },
      { window: "five_hour", usedPercent: 19, windowMinutes: 300, resetsAt: "2026-12-08T07:12:10.000Z", reached: false },
      { window: "seven_day_partner", usedPercent: 0, windowMinutes: 10080, resetsAt: null, reached: false },
      { window: "five_hour_partner", usedPercent: 100, windowMinutes: 300, resetsAt: "2026-12-08T07:12:10.000Z", reached: true },
    ] });
  });

  test.each(["2026-12-08T07:12:10.123456789Z", "2026-12-08T09:12:10.123456+02:00"])("accepts RFC3339 reset %s", reset => {
    expect(geminiLimitsOf(document([group([bucket("gemini-5h", "5h", 0, reset)])]))?.windows[0]?.resetsAt).toBe("2026-12-08T07:12:10.123Z");
  });

  test.each([[1.2, 0, false], [-0.2, 100, true], [Number.MAX_VALUE, 0, false], [-Number.MAX_VALUE, 100, true]] as const)("bounds remaining fraction %s", (fraction, usedPercent, reached) => {
    expect(geminiLimitsOf(document([group([bucket("gemini-5h", "5h", fraction, "invalid")])]))?.windows).toEqual([
      { window: "five_hour", usedPercent, windowMinutes: 300, resetsAt: null, reached },
    ]);
  });

  test("partial readings preserve windows that were absent or malformed, and stay distinct from Gemini CLI readings", () => {
    const store = openStore(":memory:");
    try {
      const at = new Date("2026-12-01T00:00:00Z");
      store.recordProviderLimits({ provider: "antigravity", plan: null, windows: [{ window: "five_hour", usedPercent: 100, windowMinutes: 300, resetsAt: null, reached: true }] }, at);
      store.recordProviderLimits({ provider: "gemini", plan: null, windows: [{ window: "five_hour", usedPercent: 15, windowMinutes: 300, resetsAt: null, reached: false }] }, at);
      const reading = geminiLimitsOf(document([group([bucket("gemini-5h", "5h", "broken"), bucket("3p-5h", "5h", 1)])]));
      expect(reading).not.toBeNull();
      expect(reading!.provider).toBe("antigravity");
      store.recordProviderLimits(reading!, at);
      expect(store.providerLimits().find(one => one.provider === "antigravity" && one.window === "five_hour")).toMatchObject({ reached: true, usedPercent: 100 });
      expect(store.providerLimits().find(one => one.provider === "gemini" && one.window === "five_hour")).toMatchObject({ reached: false, usedPercent: 15 });
    } finally { store.close(); }
  });

  test.each([
    null, "not JSON", {}, document(undefined), document([]), document([{}]),
    document([{ name: "Gemini Models", buckets: [bucket("other-5h", "5h", 0), bucket("gemini-5h", "weekly", 0)] }]),
    document([group([bucket("gemini-daily", "daily", 0), bucket("gemini-5h", "5h", "0"), bucket("gemini-weekly", "weekly", Infinity)])]),
    { ...document([]), status: "ERROR" }, { ...document([group([bucket("gemini-5h", "5h", 0)])]), num_turns: 1 },
  ])("drops missing, unknown or malformed documents safely: %j", value => {
    expect(geminiLimitsOf(value)).toBeNull();
  });
});

describe("provider_limit_sample (v200): every reading kept as a time series", () => {
  test("each window's reading is appended in the same write; an unchanged one within 5 minutes is skipped; older than 90 days goes", () => {
    const store = openStore(":memory:");
    try {
      const T0 = Date.parse("2026-12-05T12:00:00.000Z");
      const at = (minutes: number) => new Date(T0 + minutes * 60_000);
      const window = (used: number, reached = false) => ({ window: "five_hour", usedPercent: used, windowMinutes: 300, resetsAt: "2026-12-05T15:00:00.000Z", reached });
      const read = (minutes: number, ...windows: ReturnType<typeof window>[]) => store.recordProviderLimits({ provider: "claude", plan: null, partial: true, windows }, at(minutes));
      const series = () => providerLimitSamples(store, "claude", "five_hour", at(-1e6)).map(one => [one.observedAt, one.usedPercent, one.reached]);

      read(0, window(10), { ...window(4), window: "seven_day", windowMinutes: 10_080 });
      expect(providerLimitSamples(store, "claude", "seven_day", at(0))).toEqual([{ provider: "claude", window: "seven_day", usedPercent: 4, windowMinutes: 10_080, resetsAt: "2026-12-05T15:00:00.000Z", reached: false, observedAt: at(0).toISOString() }]);
      read(2, window(10));               // unchanged, 2 minutes later: skipped
      read(3, window(12));               // changed: kept
      read(4, window(12, true));         // reached flips: kept
      read(10, window(12, true));        // unchanged but over 5 minutes since the last sample: kept
      expect(series()).toEqual([[at(0).toISOString(), 10, false], [at(3).toISOString(), 12, false], [at(4).toISOString(), 12, true], [at(10).toISOString(), 12, true]]);
      // The latest reading is still what provider_limit holds.
      expect(store.providerLimits().find(one => one.window === "five_hour")).toMatchObject({ usedPercent: 12, reached: true, observedAt: at(10).toISOString() });
      // `since` bounds the read.
      expect(providerLimitSamples(store, "claude", "five_hour", at(4)).map(one => one.usedPercent)).toEqual([12, 12]);
      // 91 days later: everything older than 90 days goes; the new sample stays, and only that window is pruned.
      read(91 * 1440, window(1));
      expect(series()).toEqual([[at(91 * 1440).toISOString(), 1, false]]);
      expect(providerLimitSamples(store, "claude", "seven_day", at(-1e6))).toHaveLength(1);
      // A reading with no windows records nothing.
      store.recordProviderLimits({ provider: "codex", plan: null, windows: [] }, at(91 * 1440));
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM provider_limit_sample WHERE provider = 'codex'").get()?.["n"]).toBe(0);
    } finally {
      store.close();
    }
  });
});

describe("cleared windows: a window the provider says no longer exists loses its latest reading", () => {
  const at = (minutes: number) => new Date(Date.parse("2026-12-05T12:00:00.000Z") + minutes * 60_000);
  const credits = (used: number) => ({ window: "credits", usedPercent: used, windowMinutes: null, resetsAt: null, reached: false });
  const keyLimit = (used: number) => ({ window: "key_limit", usedPercent: used, windowMinutes: 1440, resetsAt: null, reached: false });
  const rows = (store: ReturnType<typeof openStore>) => store.providerLimits().filter(one => one.provider === "openrouter").map(one => [one.window, one.usedPercent]);

  test("a capped key's reading then an uncapped key's drops key_limit only; the credits row and every sample stay", () => {
    const store = openStore(":memory:");
    try {
      store.recordProviderLimits({ provider: "openrouter", plan: null, partial: true, windows: [credits(20), keyLimit(60)] }, at(0));
      store.recordProviderLimits({ provider: "claude", plan: null, partial: true, windows: [{ ...keyLimit(5), window: "five_hour" }] }, at(0));
      store.recordProviderLimits({ provider: "openrouter", plan: null, partial: true, windows: [credits(30)], cleared: ["key_limit"] }, at(20));
      expect(rows(store)).toEqual([["credits", 30]]);
      // Another provider's rows are untouched, and the key limit's history is kept for forecasts.
      expect(store.providerLimits().filter(one => one.provider === "claude")).toHaveLength(1);
      expect(providerLimitSamples(store, "openrouter", "key_limit", at(-1)).map(one => one.usedPercent)).toEqual([60]);
      expect(providerLimitSamples(store, "openrouter", "credits", at(-1)).map(one => one.usedPercent)).toEqual([20, 30]);
    } finally {
      store.close();
    }
  });

  test("cleared with zero windows still deletes; a window read in the same reading wins over its clearing; no cleared, no delete", () => {
    const store = openStore(":memory:");
    try {
      store.recordProviderLimits({ provider: "openrouter", plan: null, partial: true, windows: [credits(20), keyLimit(60)] }, at(0));
      store.recordProviderLimits({ provider: "openrouter", plan: null, partial: true, windows: [] }, at(20));
      expect(rows(store)).toEqual([["key_limit", 60], ["credits", 20]]);
      store.recordProviderLimits({ provider: "openrouter", plan: null, partial: true, windows: [], cleared: ["key_limit"] }, at(40));
      expect(rows(store)).toEqual([["credits", 20]]);
      store.recordProviderLimits({ provider: "openrouter", plan: null, partial: true, windows: [keyLimit(10)], cleared: ["key_limit"] }, at(60));
      expect(rows(store)).toEqual([["key_limit", 10], ["credits", 20]]);
    } finally {
      store.close();
    }
  });
});
