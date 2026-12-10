/** Candidate closure terms must be visible before consent, and match the submitted values. */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Window } from "happy-dom";
import { expect, test } from "vitest";
import { TaskSectionBody } from "./task-view-parts.js";

test("B159-11 shows the exact closure candidate, round and scope beside Close", async () => {
  const head = "abc12345" + "f".repeat(32);
  const scope = "d".repeat(64);
  const html = renderToStaticMarkup(createElement(TaskSectionBody, { section: {
    id: "findings", title: "Findings", open: true, count: 1, content: {
      kind: "findings", taskHref: "/t/work", canAct: true, items: [{ id: 1, state: "open", line: "A defect", standing: "Open", from: "Review", round: 2, runId: 42, head, scopeDigest: scope, canClose: true, canResend: false }],
    },
  } }));
  const window = new Window();
  window.document.body.innerHTML = html;
  const form = window.document.querySelector(".finding-close-form")!;
  expect(form.textContent).toContain("abc12345");
  expect(form.textContent).toContain("Round 2");
  expect(form.textContent).toContain(scope);
  expect(form.querySelector('input[name="head"]')?.getAttribute("value")).toBe(head);
  expect(form.querySelector('input[name="scope_digest"]')?.getAttribute("value")).toBe(scope);
  await window.happyDOM.abort();
});
