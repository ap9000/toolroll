// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AgentRow, type AgentRowData } from "./first-run.js";
import { isToolDenied } from "./tool-denied.js";
import { headingOf } from "./views/task-view.js";

let root: Root | null = null;
beforeEach(() => { document.body.innerHTML = ""; vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); });
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = null; vi.unstubAllGlobals(); });
async function row(agent: AgentRowData) {
  const host = document.createElement("ul"); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(createElement(AgentRow, { agent })));
}
const base = { id: "codex", name: "Codex", recommended: false, how: null } as const;

test("a blocked-tool failure is its own heading, not the generic failure line", () => {
  const line = "the agent's own settings blocked a tool it needed";
  const failure = { kind: "reason" as const, line, evidence: null, suggestion: "Allow the blocked tool in the agent's settings, or give the task to another agent, then retry.", link: null };
  expect(isToolDenied(failure)).toBe(true);
  expect(isToolDenied({ ...failure, line: "the agent stopped with an error" })).toBe(false);
  expect(isToolDenied({ reason: "tool-denied" })).toBe(true);
  const card = { status: { headline: "Failed", check: null, need: null, sentence: line } } as unknown as Parameters<typeof headingOf>[0];
  expect(headingOf(card, failure)).toBe("Blocked tool");
  expect(headingOf(card, { ...failure, line: "the agent stopped with an error" })).toBe("the agent stopped with an error");
});

test("a not-ready agent shows Not ready and its first fix in its own row", async () => {
  await row({ ...base, status: "needs-sign-in", command: "codex login" });
  expect(document.querySelector("[data-agent-pill]")!.textContent).toContain("Not ready");
  expect(document.querySelector("[data-agent-first-fix]")!.textContent).toBe("codex login");
  expect(document.querySelector("[data-agent-fixes]")).toBeNull();
});

test("a ready agent shows no fix row", async () => {
  await row({ ...base, status: "ready", command: null, how: "ChatGPT account" });
  expect(document.querySelector("[data-agent-not-ready]")).toBeNull();
  expect(document.body.textContent).not.toContain("Not ready");
});

test("the rest of the fixes are numbered in a disclosure", async () => {
  await row({ ...base, status: "not-installed", command: "npm i -g codex", fixes: ["npm i -g codex", "Add it to your PATH", "codex login"] });
  const items = [...document.querySelectorAll("[data-agent-fixes] ol li")].map(one => one.textContent);
  expect(items).toEqual(["npm i -g codex", "Add it to your PATH", "codex login"]);
  expect(document.querySelector("[data-agent-fixes] summary")!.textContent).toBe("All 3 fixes");
});
