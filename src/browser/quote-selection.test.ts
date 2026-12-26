import { expect, test } from "vitest";
import { commentMessages, snapshotOf } from "./direct-chat/diff-comments.js";
import { patchRows, quoteLines } from "./quote-selection.js";

test("quotes keep source coordinates, indentation and a safe fence", () => {
  const line = { path: "a b.ts", old: 9, next: 0, text: "   ```" };
  expect(quoteLines([line, { ...line, old: 10, text: "text" }])).toBe("a b.ts:9-10 (old)\n````\n   ```\ntext\n````\n");
  expect(quoteLines([line, { ...line, old: 11 }])).toBeNull();
  expect(quoteLines([line, { ...line, old: 10, path: "b" }])).toBeNull();
});

test("a thread comment keeps the removed line and its original quote when the patch changes", () => {
  const patch = 'diff --git a/old.ts b/old.ts\n--- a/old.ts\n+++ b/old.ts\n@@ -9 +9 @@\n--- old\n+++ new';
  const rows = patchRows(patch);
  expect(rows[4]).toEqual({ path: "old.ts", old: 9, next: 0, text: "-- old" });
  expect(rows[5]).toEqual({ path: "old.ts", old: 0, next: 9, text: "++ new" });
  const diff = { changedFiles: ["old.ts"], diffText: patch };
  const current = snapshotOf({ ...diff, diffText: patch.replace("new", "updated") });
  const comments = commentMessages([
    { path: "old.ts", line: 9, side: "old", code: rows[4]!.text, note: "Keep this.", snapshot: snapshotOf(diff) },
    { path: "old.ts", line: 9, side: "new", code: "++ updated", note: "Why?", snapshot: current },
  ], current);
  expect(comments).toEqual([
    'On "old.ts":9 (removed line) (the diff changed since this comment): Keep this.\n\n> -- old',
    'On "old.ts":9: Why?\n\n> ++ updated',
  ]);
});
