import { expect, test } from "vitest";
import { leadBrowserMessages } from "./chat-projection.js";

test("a reordered answer uses only its own turn's request for identifiers", () => {
  const common = { thread: 1, activity: null, createdAt: "2026-12-01T00:00:00Z" };
  const projected = leadBrowserMessages({
    messages: [
      { ...common, id: 1, turn: 2, role: "operator", text: "How did it go?" },
      { ...common, id: 2, turn: 1, role: "operator", text: "Include run IDs." },
      { ...common, id: 3, turn: 1, role: "assistant", text: "Done (run #42)." },
      { ...common, id: 4, turn: 2, role: "assistant", text: "Done (run #43)." },
    ], proposals: [], decisions: new Map(), pending: null,
  }, null);
  expect(JSON.stringify(projected[2]!.blocks)).toContain("#42");
  expect(JSON.stringify(projected[3]!.blocks)).not.toContain("#43");
});
