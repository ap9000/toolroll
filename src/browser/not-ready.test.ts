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

test("a blocked-tool failure is its own heading, by stored reason or by the whole canonical sentence", () => {
  const generic = "the agent's own settings blocked a tool it needed";
  const named = `The agent's own settings blocked "run_shell_command", so the build failed before the work was done. Allow that in the agent's settings, or give the task to an agent that can use it, then retry.`;
  const failure = { kind: "reason" as const, line: generic, evidence: null, suggestion: "Allow the blocked tool in the agent's settings, or give the task to another agent, then retry.", link: null };
  const card = { status: { headline: "Failed", check: null, need: null, sentence: generic } } as unknown as Parameters<typeof headingOf>[0];
  expect(headingOf(card, failure)).toBe("Blocked tool");
  expect(isToolDenied({ line: named })).toBe(true);
  expect(isToolDenied({ reason: "tool-denied", line: "anything" })).toBe(true);
  expect(isToolDenied({ reason: "timeout", line: generic })).toBe(false);
  // Lookalikes: a toolbar shortcut and a requirement that mentions the phrase are not blocked tools.
  expect(isToolDenied({ line: "The check failed: settings blocked a toolbar shortcut" })).toBe(false);
  expect(isToolDenied({ line: "Missed a requirement: Report when settings blocked a tool." })).toBe(false);
  expect(headingOf(card, { ...failure, line: "the agent stopped with an error" })).toBe("the agent stopped with an error");
});

test("a ready agent whose state is unknown (a checked Copilot) never reads Not ready", async () => {
  await row({ ...base, status: "needs-sign-in", ready: true, command: null });
  expect(document.body.textContent).not.toContain("Not ready");
  expect(document.querySelector("[data-agent-not-ready]")).toBeNull();
});

test("a not-ready agent shows Not ready and its first fix; the in-CLI step is plain words", async () => {
  await row({ ...base, status: "needs-sign-in", ready: false, command: "copilot", words: "then type /login" });
  expect(document.querySelector("[data-agent-pill]")!.textContent).toContain("Not ready");
  expect(document.querySelector("[data-agent-first-fix]")!.textContent).toBe("copilot");
  expect(document.querySelector("[data-agent-fix-words]")!.textContent).toContain("/login");
  expect(document.querySelector("[data-agent-fixes]")).toBeNull();
});

test("a fix the agent step already shows is not said twice", async () => {
  const host = document.createElement("ul"); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(createElement(AgentRow, { agent: { ...base, status: "needs-sign-in", ready: false, command: "codex login" }, shownBelow: "codex login" })));
  expect(document.body.textContent).not.toContain("codex login");
});

test("the remaining fixes are numbered in a disclosure, only when there are more", async () => {
  await row({ ...base, status: "not-installed", ready: false, command: "npm i -g codex", fixes: ["npm i -g codex", "Add it to your PATH", "codex login"] });
  expect([...document.querySelectorAll("[data-agent-fixes] ol li")].map(one => one.textContent)).toEqual(["Add it to your PATH", "codex login"]);
  expect(document.querySelector("[data-agent-fixes] ol")!.getAttribute("start")).toBe("2");
  expect(document.querySelector("[data-agent-first-fix]")!.textContent).toBe("npm i -g codex");
});

test("only the exact code or the whole canonical named sentence counts as a blocked tool", () => {
  const named = `The agent's own settings blocked "run_shell_command", so the build failed before the work was done. Allow that in the agent's settings, or give the task to an agent that can use it, then retry.`;
  expect(isToolDenied({ line: named })).toBe(true);
  expect(isToolDenied({ line: named.replace(/Allow that[\s\S]*$/, "Unrelated.") })).toBe(false);
  expect(isToolDenied({ reason: "tool-denied-other", line: named })).toBe(false);
  expect(isToolDenied({ reason: "tool-denied", line: "anything" })).toBe(true);
});
