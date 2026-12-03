import { describe, expect, test } from "vitest";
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
    expect(reading).toEqual({ provider: "gemini", plan: null, windows: [
      { window: "seven_day", usedPercent: 42.1, windowMinutes: 10080, resetsAt: "2026-12-08T07:12:10.000Z", reached: false },
      { window: "five_hour", usedPercent: 19, windowMinutes: 300, resetsAt: "2026-12-08T07:12:10.000Z", reached: false },
      { window: "seven_day_partner", usedPercent: 0, windowMinutes: 10080, resetsAt: null, reached: false },
      { window: "five_hour_partner", usedPercent: 100, windowMinutes: 300, resetsAt: "2026-12-08T07:12:10.000Z", reached: true },
    ] });
  });

  test.each([[1.2, 0, false], [-0.2, 100, true], [Number.MAX_VALUE, 0, false], [-Number.MAX_VALUE, 100, true]] as const)("bounds remaining fraction %s", (fraction, usedPercent, reached) => {
    expect(geminiLimitsOf(document([group([bucket("gemini-5h", "5h", fraction, "invalid")])]))?.windows).toEqual([
      { window: "five_hour", usedPercent, windowMinutes: 300, resetsAt: null, reached },
    ]);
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
