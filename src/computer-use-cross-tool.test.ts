import { test, expect } from "vitest";
import { computerTools } from "../test/computer-tools.js";

test("CU22: only the known read actions reach the broker and the write connection is recorded as withheld", async () => {
  const f = await computerTools();
  try {
    expect(f.tools.map(tool => tool.spec.name).sort()).toEqual(["computer-use", "figma-desktop"]);
    expect(f.tools.find(t => t.spec.name === "figma-desktop")).toMatchObject({ actions: ["get_metadata"] });
    expect(f.record?.skipped).toContainEqual({ name: "hub", reason: "withheld while computer use is on; approve a separate task for writes" });
  } finally { f.cleanup(); }
});
