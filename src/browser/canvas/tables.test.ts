import { expect, test } from "vitest";
import { tableColumn } from "./tables.js";

test.each([
  ["$2", "10"], ["£7", "$5"], ["12%", "12"], ["=1+1", "2"], ["12", "unknown"], ["", ""],
])("a chart never presents incompatible values as comparable amounts (%s, %s)", (a, b) => {
  expect(tableColumn([a, b]).bars).toBeNull();
});

test("a blank stays missing and negative values stay on the other side of zero", () => {
  const { order, bars } = tableColumn(["$10", "", "-$2.50", "$0", "$10", "$2.50"]);
  expect(bars).toEqual([{ start: 0.2, width: 0.8 }, null, { start: 0, width: 0.2 },
    { start: 0.2, width: 0 }, { start: 0.2, width: 0.8 }, { start: 0.2, width: 0.2 }]);
  expect(order("ascending")).toEqual([2, 3, 5, 0, 4, 1]);
  expect(order("descending")).toEqual([0, 4, 5, 3, 2, 1]);
  expect(order(null)).toEqual([0, 1, 2, 3, 4, 5]);
});
