// @vitest-environment happy-dom
/** Selecting an unavailable or refused agent must never send a reply to the previous agent. */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DirectChatDetailView, DirectChatsListView } from "./views/agent-threads-view.js";
import type { BrowserDirectChatDetailView } from "./views/extra-types.js";

let host: HTMLElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

test("a project picker uses that project's Gemini models and retries a failed catalog without losing the draft", async () => {
  let failed = false;
  const fetcher = vi.fn(async (url: string) => ({ ok: !failed, json: async () => url.startsWith("/engine/agents")
    ? { agents: [{ id: "gemini", name: "Gemini", chat: { supported: true, ready: true, mark: null, reason: null, fix: null } }] }
    : { models: [{ provider: "gemini", id: new URL(url, "https://example.test").searchParams.get("project") === "/one" ? "gemini-4-preview" : "gemini-4-neon", label: "Gemini", efforts: [], defaultEffort: null }] } }));
  vi.stubGlobal("fetch", fetcher);
  await act(async () => root.render(createElement(DirectChatsListView, { view: {
    kind: "direct-chats-list", problem: null, threads: [], requestId: "1".repeat(32),
    projects: [{ path: "/one", name: "One" }, { path: "/two", name: "Two" }],
    agents: [{ id: "gemini", label: "Gemini", ready: true, mark: null, reason: null, fix: null }], models: [],
  } })));
  expect(host.querySelector<HTMLSelectElement>("#dc-model-select")?.value).toBe("gemini-4-preview");
  const draft = host.querySelector<HTMLTextAreaElement>("#dc-new-prompt")!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(draft, "Review the README"); draft.dispatchEvent(new Event("input", { bubbles: true })); });
  const project = host.querySelector<HTMLSelectElement>("#dc-new-project")!;
  failed = true;
  await act(async () => { project.value = "/two"; project.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(host.querySelector<HTMLSelectElement>("#dc-model-select")?.value).toBe("gemini-4-preview");
  failed = false;
  await act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(host.querySelector<HTMLSelectElement>("#dc-model-select")?.value).toBe("gemini-4-neon");
  expect(draft.value).toBe("Review the README");
  expect(fetcher.mock.calls.every(([url]) => url.includes("project=%2Fone") || url.includes("project=%2Ftwo"))).toBe(true);
});

test.each([false, true])("reply stays blocked when the selected agent cannot take over (ready: %s)", async ready => {
  const fetcher = vi.fn(async () => ({ ok: false, json: async () => ({ ok: false, error: "The agent's check expired." }) }));
  vi.stubGlobal("fetch", fetcher);
  const view: BrowserDirectChatDetailView = {
    kind: "direct-chat-detail", id: "chat-1", title: "Review the changes", project: "Sample project",
    provider: "claude", providerLabel: "Claude", modelId: "sonnet", running: false, isLegacy: false,
    turns: [], diff: { unread: false, changedFiles: [], diffText: "", truncated: false }, ships: [], reviewAgain: false, requestId: "1".repeat(32),
    models: [{ provider: "claude", id: "sonnet", label: "Sonnet", efforts: [], defaultEffort: null }],
    agents: [
      { id: "claude", label: "Claude", ready: true, mark: null, reason: null, fix: null },
      { id: "cursor", label: "Cursor", ready, mark: ready ? null : "not installed", reason: ready ? null : "Install Cursor to chat with it.", fix: null },
    ],
  };
  await act(async () => root.render(createElement(DirectChatDetailView, { view })));
  const select = host.querySelector<HTMLSelectElement>("[data-direct-chat-agents]")!;
  await act(async () => { select.value = "cursor"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(fetcher).toHaveBeenCalledTimes(ready ? 1 : 0);
  const form = host.querySelector<HTMLFormElement>('form[action$="/reply"]')!;
  expect(form.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
  const submit = new Event("submit", { bubbles: true, cancelable: true });
  await act(async () => { form.dispatchEvent(submit); });
  expect(submit.defaultPrevented).toBe(true);
});

test.each(["Check the totals", "Check the totals\nThen list the changes"])("only the submitted request clears the draft %s", async text => {
  const view: BrowserDirectChatDetailView = {
    kind: "direct-chat-detail", id: "draft", title: "Review", project: "Sample",
    provider: "claude", providerLabel: "Claude", modelId: "sonnet", running: false, isLegacy: false,
    turns: [], diff: { unread: false, changedFiles: [], diffText: "", truncated: false }, ships: [], reviewAgain: false, requestId: "1".repeat(32),
    agents: [{ id: "claude", label: "Claude", ready: true, mark: null, reason: null, fix: null }],
  };
  const key = "toolroll.direct-draft:draft";
  sessionStorage.setItem(key, JSON.stringify({ text, turn: "previous", undo: ["Check"] }));
  const render = async (requestId: string) => {
    const turn = { id: requestId, requestId, userPrompt: text.replace(/\n/g, "\r\n"), statusLabel: "Done", assistantText: "OK", errorText: null };
    await act(async () => root.render(createElement(DirectChatDetailView, { view: { ...view, turns: [turn] } })));
  };
  await render("other");
  const reply = host.querySelector<HTMLTextAreaElement>("#direct-chat-reply")!;
  expect(reply.value).toBe(text);
  await act(async () => { reply.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  await render("another");
  expect(JSON.parse(sessionStorage.getItem(key)!)).toMatchObject({ text, undo: ["Check"], submitted: view.requestId });
  await render(view.requestId);
  expect(reply.value).toBe("");
  expect(sessionStorage.getItem(key)).toBeNull();
});

test("a rate-limited message can return to the draft without sending or replacing edits", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const key = "toolroll.direct-draft:retry";
  const prompt = "Summarize the changes before we continue.";
  const view: BrowserDirectChatDetailView = {
    kind: "direct-chat-detail", id: "retry", title: "Review", project: "Sample",
    provider: "claude", providerLabel: "Claude", modelId: "sonnet", running: false, isLegacy: false,
    turns: [{ id: "last", userPrompt: prompt, assistantText: "", statusLabel: "Failed", errorText: "429 retry in 30 seconds" }],
    diff: { unread: false, changedFiles: [], diffText: "", truncated: false }, ships: [], reviewAgain: false, requestId: "2".repeat(32),
  };
  await act(async () => root.render(createElement(DirectChatDetailView, { view })));
  const reply = host.querySelector<HTMLTextAreaElement>("#direct-chat-reply")!;
  const restore = () => reply.form!.querySelector<HTMLButtonElement>('button[type="button"]');
  await act(async () => restore()!.click());
  expect(reply.value).toBe(prompt);
  expect(document.activeElement).toBe(reply);
  expect(JSON.parse(sessionStorage.getItem(key)!)).toMatchObject({ text: prompt });
  expect(restore()).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();
});
