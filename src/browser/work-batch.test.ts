import { expect, test } from "vitest";
import { applyBatch, type BatchItem } from "./work-batch.js";

const shown: BatchItem[] = ["a", "b"].map(id => ({
  id, title: id, task: id, kind: "accept", action: `/t/${id}/complete`,
  fields: { receipt: "a".repeat(64), run: "1" }, summary: "Ready", revision: "one",
}));

test.each([
  ["changed receipt", { ...shown[1]!, fields: { ...shown[1]!.fields, receipt: "b".repeat(64) } }],
  ["changed version", { ...shown[1]!, revision: "two" }],
  ["no longer a one-click action", null],
] as const)("a %s on the second result stops the selection before the first write", async (_, changed) => {
  const writes: string[] = [];
  const result = await applyBatch(shown, async item => item.id === "b" ? changed : item,
    async item => { writes.push(item.id); return null; });
  expect(writes).toEqual([]);
  expect(result).toMatchObject({ done: [], stopped: "b" });
});

test("a refusal stops later writes and reports only confirmed results", async () => {
  const result = await applyBatch([...shown, { ...shown[0]!, id: "c", task: "c", action: "/t/c/complete" }],
    async item => item, async item => {
      if (item.id === "c") throw new Error("continued after a refusal");
      return item.id === "b" ? "Access changed" : null;
    });
  expect(result).toEqual({ done: ["a"], stopped: "b", error: "Access changed" });
});
