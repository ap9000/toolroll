import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { pageCitations } from "./contracts/page-citations.js";

const examples: { body: string; labels: string[] }[] = JSON.parse(readFileSync("test/fixtures/page-citations.json", "utf8"));
test.each(examples)("only literal Page citations outside Markdown links and code are active ($labels)", ({ body, labels }) => {
  expect(pageCitations(body).map(item => item.label)).toEqual(labels);
});

test("Page citation bounds apply before a lookup", () => {
  expect(pageCitations("[[check:1|" + "a".repeat(161) + "]]")).toEqual([]);
  expect(pageCitations("[[run:1|Build]] ".repeat(500))).toHaveLength(40);
  expect(pageCitations("[".repeat(200_000))).toEqual([]);
});
