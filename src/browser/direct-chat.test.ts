// @vitest-environment happy-dom
/** Selecting an unavailable or refused agent must never send a reply to the previous agent. */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DirectChatDetailView, DirectChatsListView } from "./views/agent-threads-view.js";
import { DirectChatDetail } from "./direct-chat/detail-view.js";
import { DirectChatsList } from "./direct-chat/list-view.js";
import { FormToken, Passwordless } from "./ui/index.js";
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

test("chat-only sessionView disables Terminal with the engine's own reason and never posts /term/start", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const reason = "Live terminal view isn't available for Codex chats yet.";
  const view: BrowserDirectChatDetailView = {
    kind: "direct-chat-detail", id: "codex-chat", title: "Inspect pricing", project: "Shop",
    provider: "codex", providerLabel: "Codex", modelId: "gpt-6-astra", running: false, isLegacy: false,
    turns: [], diff: { unread: false, changedFiles: [], diffText: "", truncated: false }, ships: [], reviewAgain: false, requestId: "3".repeat(32),
    sessionView: { views: ["chat"], driver: "chat", open: false, terminalId: null, terminalUnavailableReason: reason },
  };
  await act(async () => root.render(createElement(DirectChatDetail, { view })));
  const buttons = host.querySelectorAll<HTMLButtonElement>("[data-direct-chat-view-switch] button");
  expect(buttons.length).toBe(2);
  expect(buttons[0]!.textContent).toBe("Chat");
  expect(buttons[1]!.textContent).toBe("Terminal");
  expect(buttons[1]!.disabled).toBe(true);
  expect(buttons[1]!.title).toBe(reason);
  await act(async () => { buttons[1]!.click(); });
  expect(fetcher).not.toHaveBeenCalled();
});

test("switching while a reply runs shows 'Waiting for the current reply to finish' and Cancel aborts it", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const view: BrowserDirectChatDetailView = {
    kind: "direct-chat-detail", id: "busy-chat", title: "Fix rounding", project: "Shop",
    provider: "claude", providerLabel: "Claude", modelId: "sonnet", running: true, isLegacy: false,
    turns: [{ id: "t1", userPrompt: "Check totals", assistantText: "", statusLabel: "Working", errorText: null }],
    diff: { unread: false, changedFiles: [], diffText: "", truncated: false }, ships: [], reviewAgain: false, requestId: "4".repeat(32),
    sessionView: { views: ["chat", "terminal"], driver: "chat", open: false, terminalId: null, terminalUnavailableReason: null },
  };
  await act(async () => root.render(createElement(Passwordless.Provider, { value: true }, createElement(DirectChatDetail, { view }))));
  const termBtn = host.querySelectorAll<HTMLButtonElement>("[data-direct-chat-view-switch] button")[1]!;
  expect(termBtn.disabled).toBe(false);
  await act(async () => { termBtn.click(); });
  const banner = host.querySelector("[data-direct-chat-switching-terminal]")!;
  expect(banner).not.toBeNull();
  expect(banner.textContent).toContain("Waiting for the current reply to finish");
  const cancelBtn = banner.querySelector<HTMLButtonElement>("button")!;
  expect(cancelBtn.textContent).toBe("Cancel");
  await act(async () => { cancelBtn.click(); });
  expect(host.querySelector("[data-direct-chat-switching-terminal]")).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();
});

test("pendingPrompt shows one row above the composer with only 'Answer in terminal' and lists as Needs you without /term/state polling", async () => {
  const fetcher = vi.fn(async (...call: [url: string]) => ({ ok: call.length > 0, json: async () => ({ models: [], threads: [], agents: [] }) }));
  vi.stubGlobal("fetch", fetcher);
  const termId = "e".repeat(32);
  const view: BrowserDirectChatDetailView = {
    kind: "direct-chat-detail", id: "prompt-chat", title: "Run migrations", project: "Shop",
    provider: "claude", providerLabel: "Claude", modelId: "sonnet", running: true, isLegacy: false,
    turns: [], diff: { unread: false, changedFiles: [], diffText: "", truncated: false }, ships: [], reviewAgain: false, requestId: "5".repeat(32),
    sessionView: {
      views: ["chat", "terminal"], driver: "terminal", open: true, terminalId: termId, terminalUnavailableReason: null,
      pendingPrompt: { kind: "permission", answerIn: "terminal", message: "Answer this in the terminal" },
    },
  };
  await act(async () => root.render(createElement(DirectChatDetail, { view })));
  const row = host.querySelector("[data-direct-chat-pending-prompt='permission']")!;
  expect(row).not.toBeNull();
  expect(row.textContent).toContain("Claude is asking for permission");
  const rowButtons = Array.from(row.querySelectorAll("button"));
  expect(rowButtons.map(b => b.textContent)).toEqual(["Answer in terminal"]);
  await act(async () => { rowButtons[0]!.click(); });
  expect(host.querySelector("[data-direct-chat-chat-pane]")?.hasAttribute("hidden")).toBe(true);

  // List view shows the same state as "Needs you" directly from sessionView, with zero /term/state requests.
  await act(async () => root.render(createElement(DirectChatsList, { view: {
    kind: "direct-chats-list", problem: null, requestId: "6".repeat(32),
    threads: [{
      id: "prompt-chat", title: "Run migrations", project: "Shop", provider: "claude", providerLabel: "Claude",
      running: true, statusLabel: "Working", changedFilesCount: 0,
      sessionView: view.sessionView ?? null,
    }],
  } })));
  const item = host.querySelector("[data-direct-chat='prompt-chat']")!;
  expect(item.getAttribute("data-direct-chat-needs-you")).toBe("permission");
  expect(item.textContent).toContain("Needs you");
  expect(fetcher.mock.calls.some(([url]) => String(url).includes("/term/state"))).toBe(false);
});

test("starting a terminal asks for password when not passwordless and preserves draft across switches; queued sends show as waiting", async () => {
  const termId = "f".repeat(32);
  const calls: Array<{ url: string; body: string }> = [];
  const fetcher = vi.fn(async (url: string, init?: { body?: unknown }) => {
    const body = String(init?.body ?? "");
    calls.push({ url, body });
    if (url === "/term/start") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          id: termId,
          sessionView: { views: ["chat", "terminal"], driver: "terminal", open: true, terminalId: termId, terminalUnavailableReason: null },
        }),
      };
    }
    if (url.endsWith("/messages")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          queued: true,
          queuedFollowUp: { requestId: "9".repeat(32), prompt: "Check edge cases", queuedAt: "2026-12-20T12:00:00Z" },
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  });
  vi.stubGlobal("fetch", fetcher);
  const view: BrowserDirectChatDetailView = {
    kind: "direct-chat-detail", id: "pw-chat", title: "Fix checkout", project: "Shop",
    provider: "claude", providerLabel: "Claude", modelId: "sonnet", running: false, isLegacy: false,
    turns: [], diff: { unread: false, changedFiles: [], diffText: "", truncated: false }, ships: [], reviewAgain: false, requestId: "7".repeat(32),
    agents: [{ id: "claude", label: "Claude", ready: true, mark: null, reason: null, fix: null }],
    sessionView: { views: ["chat", "terminal"], driver: "chat", open: false, terminalId: null, terminalUnavailableReason: null },
  };
  await act(async () => root.render(
    createElement(FormToken.Provider, { value: "csrf-tok" },
      createElement(Passwordless.Provider, { value: false },
        createElement(DirectChatDetail, { view }))),
  ));
  // Write a draft in Chat before switching.
  const reply = host.querySelector<HTMLTextAreaElement>("#direct-chat-reply")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(reply, "Half-written note");
    reply.dispatchEvent(new Event("input", { bubbles: true }));
  });
  // Clicking Terminal opens the password confirmation popover, never calling /term/start without password.
  const [chatBtn, termBtn] = Array.from(host.querySelectorAll<HTMLButtonElement>("[data-direct-chat-view-switch] button"));
  await act(async () => { termBtn!.click(); });
  expect(calls.length).toBe(0);
  const pwInput = document.querySelector<HTMLInputElement>('input[type="password"][name="token"]')!;
  expect(pwInput).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(pwInput, "secret-pw");
    pwInput.dispatchEvent(new Event("input", { bubbles: true }));
    pwInput.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(calls[0]!.url).toBe("/term/start");
  expect(calls[0]!.body).toContain("thread=pw-chat");
  expect(calls[0]!.body).toContain("password=secret-pw");
  expect(calls[0]!.body).not.toContain("repo=");
  expect(host.querySelector("[data-direct-chat-chat-pane]")?.hasAttribute("hidden")).toBe(true);

  // Switching back to Chat preserves the half-written draft and never closes the terminal.
  await act(async () => { chatBtn!.click(); });
  expect(host.querySelector("[data-direct-chat-chat-pane]")?.hasAttribute("hidden")).toBe(false);
  expect(host.querySelector<HTMLTextAreaElement>("#direct-chat-reply")!.value).toBe("Half-written note");
  expect(calls.some(c => c.url.includes("/close"))).toBe(false);

  // Submitting while terminal is open queues and displays the waiting state with the new page's wording.
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(reply, "Check edge cases");
    reply.dispatchEvent(new Event("input", { bubbles: true }));
    reply.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  const queued = host.querySelector("[data-direct-chat-queued-followup]")!;
  expect(queued).not.toBeNull();
  expect(queued.textContent).toContain("Will be read next");
  expect(queued.textContent).toContain("Check edge cases");
});

test("cancelling a server-side switchingToTerminal state posts /term/cancel-switch with thread and csrf", async () => {
  const threadId = "d".repeat(32);
  const calls: Array<{ url: string; body: string }> = [];
  const fetcher = vi.fn(async (url: string, init?: { body?: unknown }) => {
    calls.push({ url, body: String(init?.body ?? "") });
    return { ok: true, status: 200, json: async () => ({ ok: true, cancelled: true }) };
  });
  vi.stubGlobal("fetch", fetcher);
  const view: BrowserDirectChatDetailView = {
    kind: "direct-chat-detail", id: threadId, title: "Fix checkout", project: "Shop",
    provider: "claude", providerLabel: "Claude", modelId: "sonnet", running: true, isLegacy: false,
    turns: [], diff: { unread: false, changedFiles: [], diffText: "", truncated: false }, ships: [], reviewAgain: false, requestId: "8".repeat(32),
    sessionView: { views: ["chat", "terminal"], driver: "chat", open: false, terminalId: null, terminalUnavailableReason: null, switchingToTerminal: true },
  };
  await act(async () => root.render(
    createElement(FormToken.Provider, { value: "csrf-cancel" },
      createElement(DirectChatDetail, { view })),
  ));
  const cancelBtn = host.querySelector<HTMLButtonElement>("[data-direct-chat-switching-terminal] button")!;
  expect(cancelBtn.textContent).toBe("Cancel");
  await act(async () => { cancelBtn.click(); });
  const cancelCall = calls.find(c => c.url === "/term/cancel-switch");
  expect(cancelCall).toBeDefined();
  expect(cancelCall!.body).toContain(`thread=${threadId}`);
  expect(cancelCall!.body).toContain("csrf=csrf-cancel");
});
