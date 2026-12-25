import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { PageCopy } from "./export.js";

test("a portable Page keeps the saved document and code examples, never live rows or executable markup", () => {
  const title = "Receipts </title><script>alert(1)</script>";
  const body = ["## Option A", "<img src=x onerror=alert(1)>", "[click](javascript:alert(1))",
    "## Option B", "[[roadmap:board=global view=board]]", "[[roadmap:view=list]]", "[[live:tasks limit=1]]",
    "[[live:pr-ci limit=1]]", "[[live:spend period=month limit=1]]", "[[live:memory limit=2]]",
    "[[live:tasks limit=3]]", "~~~", "[[live:tasks limit=4]]", "~~~"].join("\r\n");
  const html = renderToStaticMarkup(createElement(PageCopy, { title, body }));
  expect(html).not.toMatch(/<script|<img|href="javascript:|\[\[roadmap:|\[\[live:(?:pr-ci|spend|memory)|tasks limit=[13]/);
  expect(html).toContain("[[live:tasks limit=4]]");
  expect(html).toContain("Option A");
  expect(html).toContain("Option B");
  expect(html).toContain("Live data is not included.");
});
