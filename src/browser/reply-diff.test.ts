import { expect, test } from "vitest";
import { patchIndex } from "./reply-diff.js";

test("reply links resolve to the matching patch header, including deletes and repeated basenames", () => {
  const first = "diff --git a/x/a b/x/a\n--- a/x/a\n+++ b/x/a\n@@ -1 +1 @@\n+++ b/pretend\n";
  const index = patchIndex(first + "diff --git a/a b/a\n--- a/a\n+++ /dev/null\n");
  expect([...index]).toEqual([["x/a", 0], ["a", first.length]]);
});
