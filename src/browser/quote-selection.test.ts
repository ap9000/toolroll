import { expect, test } from "vitest";
import { quoteLines } from "./quote-selection.js";

test("quotes keep source coordinates, indentation and a safe fence", () => {
  const line = { path: "a b.ts", old: 9, next: 0, text: "   ```" };
  expect(quoteLines([line, { ...line, old: 10, text: "text" }])).toBe("a b.ts:9-10 (old)\n````\n   ```\ntext\n````\n");
  expect(quoteLines([line, { ...line, old: 11 }])).toBeNull();
  expect(quoteLines([line, { ...line, old: 10, path: "b" }])).toBeNull();
});
