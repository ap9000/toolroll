import { describe, expect, test } from "vitest";
import { LSOF } from "./lsof.js";

describe("lsof", () => {
  test.runIf(process.platform === "darwin")("macOS uses the system lsof by absolute path, whatever PATH says", () => {
    expect(LSOF).toBe("/usr/sbin/lsof");
  });
});
