import { describe, expect, test } from "vitest";
import { fullWhen, shortAge, shortWhen } from "./when.js";

describe("when time formatters", () => {
  const now = new Date("2026-10-02T19:00:00Z");

  test("shortWhen formats UTC and viewer time zones cleanly and falls back on bad input", () => {
    expect(shortWhen("not-a-date", now)).toBe("not-a-date");
    expect(shortWhen("", now)).toBe("");
    expect(shortWhen("2026-10-02T16:39:00.000Z", now, "America/Los_Angeles")).toBe("09:39");
    expect(shortWhen("2026-10-01T21:16:00.000Z", now, "America/Los_Angeles")).toBe("Yesterday 14:16");
    expect(shortWhen("2026-09-25T10:05:00.000Z", now, "UTC")).toBe("Sep 25");
    expect(fullWhen("2026-10-01T21:16:00.000Z", "America/Los_Angeles")).toBe("2026-10-01 14:16");
  });

  test("shortAge formats compact relative ages", () => {
    expect(shortAge("2026-10-02T18:59:45.000Z", now)).toBe("now");
    expect(shortAge("2026-10-02T18:57:00.000Z", now)).toBe("3m");
    expect(shortAge("2026-10-02T16:00:00.000Z", now)).toBe("3h");
    expect(shortAge("2026-09-30T19:00:00.000Z", now)).toBe("2d");
  });
});
