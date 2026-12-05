import { describe, expect, test } from "vitest";
import { openStore } from "./store.js";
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
