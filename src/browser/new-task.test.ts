// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { NewTaskView } from "./views/pages-extra-view.js";
import { FormToken } from "./ui/post-form.js";
import type { BrowserNewTaskView } from "./views/extra-types.js";

test("a refused or interrupted filing retries the complete form once with the original project revision", async () => {
  const draft: BrowserNewTaskView = {
    kind: "new-task", projects: [{ value: "/shop", label: "Shop" }], chosenProject: "/shop", typedProject: false,
    projectRevision: 3, problem: null, fromTemplate: false, solo: false, planOn: true, text: "Round the total",
    fromLink: "", quality: "strict", after: "tax", candidates: [{ id: "tax", title: "Calculate tax" }],
    goal: "Keep the cents", acceptance: "Tax included | check", not: "Shipping", touches: "cart.ts",
    scout: false, taskId: "round", permissionMode: "auto", optionsUsed: true, suggestions: [],
  };
  const post = vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError("offline"))
    .mockResolvedValueOnce(Response.json({ outcome: "refused", words: "Already used" }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ kind: "fast-start" }))
    .mockResolvedValueOnce(Response.json({ kind: "fast-start", title: draft.text, repo: "/shop", preview: "p", digest: "d", terms: [["Task", draft.text]] }));
  vi.stubGlobal("fetch", post);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    act(() => root.render(createElement(FormToken.Provider, { value: "token" }, createElement(NewTaskView, { view: draft }))));
    const form = host.querySelector("form")!;
    form.querySelector<HTMLInputElement>('[name="from"]')!.value = "https://github.com/shop/site/issues/4";
    const fields = () => Object.fromEntries(new FormData(form));
    const before = fields();
    expect(before).toMatchObject({ csrf: "token", projectRevision: "3", title: draft.text, goal: draft.goal, after: "tax", "plan-first": "1" });
    for (let attempt = 1; attempt <= 4; attempt++) {
      await act(async () => {
        for (let i = 0; i < 2; i++) expect(form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))).toBe(false);
      });
      expect(post).toHaveBeenCalledTimes(attempt);
      expect(Object.fromEntries(post.mock.calls[attempt - 1]![1]!.body as URLSearchParams)).toEqual(before);
      if (attempt < 4) {
        expect(form.isConnected).toBe(true);
        expect(fields()).toEqual(before);
      }
    }
    const review = host.querySelector<HTMLFormElement>('form[action="/tasks/fast"]')!;
    expect(Object.fromEntries(new FormData(review))).toMatchObject({ csrf: "token", preview: "p", digest: "d" });
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
