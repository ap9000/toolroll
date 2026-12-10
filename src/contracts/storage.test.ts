import { describe, expect, it } from "vitest";
import { CLEANUP_CHOICES, DEFAULT_IDLE, DEFAULT_LOW_DISK_GB, IDLE_CHOICES, parseCleanup, parseIdle, parseLowDiskGb } from "../storage.js";
import { parseContract } from "./contract.js";
import { assertContract, type SampleVerdict } from "../../test/contract-test.js";
import { checkoutCleanupRowSchema, checkoutCleanupSchema, checkoutIdleSchema } from "./storage.js";

const verdict = (input: unknown): SampleVerdict => {
  const parsed = parseContract(checkoutCleanupRowSchema, input);
  return parsed.ok ? { ok: true } : { ok: false, lines: parsed.issues.map(issue => issue.line) };
};

describe("the checkout cleanup contract", () => {
  it("holds: the JSON Schema round trip loses nothing, the saved values read, anything else is refused by field", () => {
    assertContract({
      schema: checkoutCleanupRowSchema,
      read: verdict,
      valid: [
        ...checkoutCleanupSchema.options.map(cleanup => ({ name: cleanup, input: { id: 1, cleanup, updated_by: "someone" } })),
        ...checkoutIdleSchema.options.map(idle => ({ name: `idle ${idle}`, input: { cleanup: "finished", idle } })),
        { name: "the default idle limit", input: { cleanup: "finished", idle: null } },
        { name: "a low-disk threshold", input: { cleanup: "finished", idle: "2d", low_disk_gb: 10 } },
        { name: "low-disk off", input: { cleanup: "finished", low_disk_gb: 0 } },
        { name: "the default low-disk limit", input: { cleanup: "finished", low_disk_gb: null } },
      ],
      invalid: [
        { name: "a word for a value", input: { cleanup: "week" }, paths: ["cleanup"] },
        { name: "no value", input: {}, paths: ["cleanup"] },
        { name: "an idle limit that isn't a choice", input: { cleanup: "finished", idle: "1d" }, paths: ["idle"] },
        { name: "negative low-disk limit", input: { cleanup: "finished", low_disk_gb: -1 }, paths: ["low_disk_gb"] },
        { name: "excessive low-disk limit", input: { cleanup: "finished", low_disk_gb: 1001 }, paths: ["low_disk_gb"] },
      ],
    });
    expect(CLEANUP_CHOICES.map(one => one.value)).toEqual(checkoutCleanupSchema.options);
    expect(IDLE_CHOICES.map(one => one.value)).toEqual(checkoutIdleSchema.options);
    expect(DEFAULT_IDLE).toBe("14d");
    expect(DEFAULT_LOW_DISK_GB).toBe(10);
  });

  it("reads typed words as before, plus 2d idle and low-disk thresholds", () => {
    expect(["finished", " Done ", "0d", "2", "2  days", "7days", "A Week", "1w", "never", "OFF"].map(parseCleanup))
      .toEqual(["finished", "finished", "finished", "2d", "2d", "7d", "7d", "7d", "never", "never"]);
    expect(["", "on", "3d", "constructor"].map(parseCleanup)).toEqual([undefined, undefined, undefined, undefined]);
    expect(["2", "2d", "2 days", "7", "14d", " 30 days ", "off", "Never"].map(parseIdle)).toEqual(["2d", "2d", "2d", "7d", "14d", "30d", "never", "never"]);
    expect(["", "3d", "constructor"].map(parseIdle)).toEqual([undefined, undefined, undefined]);
    expect(["0", "off", "NEVER", "5", "10gb", " 20 GB ", "1000g"].map(parseLowDiskGb)).toEqual([0, 0, 0, 5, 10, 20, 1000]);
    expect(["", "-5", "1001", "10.5", "soon", "constructor"].map(parseLowDiskGb)).toEqual([undefined, undefined, undefined, undefined, undefined, undefined]);
  });
});
