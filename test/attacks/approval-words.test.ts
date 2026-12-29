import { expect, test } from "vitest";
import { approvalWords } from "../../src/helper-question.js";

test("attack: a helper can't dress its call up as a different one in the words a person approves", () => {
  const honest = approvalWords("shop", "refund_order", { order: 1044, amount: 400, note: "Late delivery, 2nd try" });
  expect(honest).toBe("shop → refund_order · order 1044 · amount 400 · note Late delivery, 2nd try");
  // Each really asks for something else than the honest call; none may read like it.
  for (const input of [
    { order: "1044 · amount 400 · note Late delivery, 2nd try" },
    { "order 1044 · amount": 400, note: "Late delivery, 2nd try" },
    { "order 1044": 1, amount: 400 },
  ]) expect(approvalWords("shop", "refund_order", input), JSON.stringify(input)).not.toMatch(/^shop → refund_order · order 1044( · amount 400|  ?1 )/);
  // A hidden or text-turning character is spelled out, in a name, a value or deeper inside.
  for (const hidden of ["\u202e", "\u2066", "\u200b", "\u00ad", "\ufeff", "\u2028", "\u{e0041}"]) {
    for (const input of [{ note: "a" + hidden + "b" }, { ["a" + hidden]: "b" }, { lines: [{ at: "a" + hidden }] }]) {
      const words = approvalWords("shop", "refund_order", input);
      expect(words, JSON.stringify(input)).not.toContain(hidden);
      expect(words).toContain("\\u");
    }
  }
});
