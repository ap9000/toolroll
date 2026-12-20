// @vitest-environment happy-dom
// The lead chat in the revamp look (lead-chat.tsx): message acts, code Copy, proposal rows, Stop, refusals in place,
// the "/" commands, and the empty state's starters — through the same useWorkspace send path as before.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { BrowserActionCard, BrowserMessage, BrowserWorkspace } from "../browser-workspace.js";
import { WorkspaceApp } from "./app.js";
import { lazyPartsReady } from "./lazy-views.js";
import { pillWords, questionBefore } from "./lead-chat.js";

const message = (id: number, role: "operator" | "assistant", text: string, extra: Partial<BrowserMessage> = {}): BrowserMessage =>
  ({ id, role, text, blocks: [{ kind: "paragraph", lines: [[{ kind: "text", text }]] }], cards: [], activity: null, createdAt: "2026-10-05T09:00:00.000Z", ...extra });
const card = (id: number, over: Partial<BrowserActionCard> = {}): BrowserActionCard => ({ id, kind: "task", label: "Choose the retry policy", state: "pending",
  body: [{ kind: "heading", parts: ["Retry policy"] }, { kind: "p", parts: ["Exponential backoff."] }], said: null, links: [], primary: { kind: "confirm", label: "File task", irreversible: false, native: false }, dismissable: true, note: null, ...over });

const conversation = (over: Partial<NonNullable<BrowserWorkspace["conversation"]>> = {}): NonNullable<BrowserWorkspace["conversation"]> =>
  ({ sessionId: 7, user: "alex", version: "v1", messages: [], pendingTurnId: null, requestId: "a".repeat(32), maxChars: 2000, taskId: null, resultRunId: null, ...over });
const workspace = (over: Partial<BrowserWorkspace> = {}): BrowserWorkspace => ({
  version: 1, path: "/chat", title: "chat", user: "alex", csrf: "csrf", sensitive: false,
  refreshUrl: "/chat", receipt: null, projects: [{ name: "payments-api", path: "/repos/payments-api", href: "/projects/x", knowledgeHref: "/k" }], crewTruncated: false, crew: [],
  conversation: conversation(), focus: null, result: null, catchUp: null, controls: null, notices: [],
  navigation: [{ label: "Chat", href: "/chat", active: true }], leadName: "Ada",
  ...over,
} as BrowserWorkspace);

let root: Root | null = null;
let posts: { url: string; body: URLSearchParams }[] = [];
let answer: (url: string, body: URLSearchParams) => Response = () => new Response(null, { status: 204 });
const mount = async (initial: BrowserWorkspace) => {
  // As the app's start does: the page's split parts (here the lead chat's chunk) first, then the render.
  await lazyPartsReady(initial);
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(createElement(WorkspaceApp, { initial })));
};
const type = (value: string) => act(() => {
  const box = document.querySelector<HTMLTextAreaElement>("#lead-message")!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, value);
  box.dispatchEvent(new Event("input", { bubbles: true }));
});
const button = (name: string, within: ParentNode = document) => [...within.querySelectorAll<HTMLButtonElement>("button")].find(one => one.textContent === name || one.getAttribute("aria-label") === name);
const settle = () => act(async () => { await new Promise(done => setTimeout(done, 20)); });

beforeEach(() => {
  document.body.innerHTML = "";
  sessionStorage.clear();
  posts = [];
  answer = () => new Response(null, { status: 204 });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST") { const body = new URLSearchParams(String(init.body)); posts.push({ url: String(input), body }); return answer(String(input), body); }
    return new Response(null, { status: 204 });
  }));
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("pointer: fine"), media: query, addEventListener() {}, removeEventListener() {} }));
});
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  vi.unstubAllGlobals();
});

test("moving a queued message sends the browser key and the exact order being edited", async () => {
  const key = "a".repeat(64);
  localStorage.setItem("toolroll.key", JSON.stringify({ key }));
  try {
    const messages = [1, 2].map(id => message(id, "operator", "Review", { blocks: [{
      kind: "queued", status: "queued", messageId: id, detail: "", removeAction: null, returnTo: null,
      move: { order: [1, 2], task: null, project: null },
    }] }));
    await mount(workspace({ conversation: conversation({ messages }) }));
    answer = () => Response.json({ ok: true });
    await act(async () => button("Earlier", document.querySelector('[data-queued="2"]')!)!.click());
    expect(fetch).toHaveBeenCalledWith("/engine/chat/reorder", expect.objectContaining({
      method: "POST", headers: expect.objectContaining({ "x-toolroll-key": key, "x-csrf-token": "csrf" }),
      body: JSON.stringify({ csrf: "csrf", expected: "1,2", order: "2,1" }),
    }));
  } finally { localStorage.removeItem("toolroll.key"); }
});

test("Chat keeps New conversation and settings in the bar and identifies the lead at the composer", async () => {
  await mount(workspace({ canConfigureLead: true, conversation: conversation({ messages: [message(1, "operator", "Hi")] }) }));
  const bar = document.querySelector(".k-tb")!;
  expect(bar.querySelector("h1")!.textContent).toBe("Chat");
  expect(bar.textContent).not.toContain("Ada");
  const start = bar.querySelector<HTMLFormElement>('form[action="/chat/mate/new"]')!;
  expect(start.querySelector('button[type="submit"]')!.className).toContain("k-btn-ghost");
  expect(start.querySelector('button[type="submit"]')!.textContent).toBe("New conversation");
  expect(bar.querySelector('form[action="/chat/mate/end"]')).toBeNull();
  expect(bar.querySelector('a[href="/settings/lead"]')!.className).toContain("k-btn-ghost");
  expect(bar.querySelector(".k-btn-primary")).toBeNull();
});

test("a project's thread identifies its scope beside the lead; New conversation starts this project's next one", async () => {
  await mount(workspace({ conversation: conversation({ project: "/repos/payments-api", messages: [message(1, "operator", "Hi")] }) }));
  expect(document.querySelector(".k-tb")!.textContent).not.toContain("Ada");
  const chip = document.querySelector(".k-composer-chip")!;
  expect(chip.firstElementChild!.textContent).toBe("payments-api");
  expect(chip.querySelector(".k-chip-sub")!.textContent).toBe("Ada");
  expect(document.querySelector('form[action="/chat/mate/end"]')).toBeNull();
  const start = document.querySelector<HTMLFormElement>('form[action="/chat/mate/new"]')!;
  expect(start.querySelector<HTMLInputElement>('input[name="project"]')!.value).toBe("/repos/payments-api");
  expect(start.querySelector<HTMLInputElement>('input[name="return"]')!.value).toBe("/chat?project=%2Frepos%2Fpayments-api");
});

test("an earlier conversation is read only: no composer, no Edit or Retry, and a way back", async () => {
  await mount(workspace({ conversation: conversation({ messages: [message(1, "operator", "Hi"), message(2, "assistant", "Hello")],
    past: { id: 7, title: "Earlier conversation", endedAt: "2026-10-05T09:00:00.000Z", current: "/chat" },
    earlier: [{ id: 7, title: "Hi", place: null, at: "2026-10-05T09:00:00.000Z", href: "/chat?past=7" }] }) }));
  expect(document.querySelector(".k-tb h1")!.textContent).toBe("Earlier conversation");
  expect(document.querySelector('[data-k-composer="lead-chat"]')).toBeNull();
  expect(document.querySelector('form[action="/chat/mate/new"]')).toBeNull();
  expect([...document.querySelectorAll("button")].map(one => one.textContent)).not.toEqual(expect.arrayContaining(["Edit", "Retry"]));
  expect(document.querySelector<HTMLAnchorElement>("[data-past-conversation] a")!.getAttribute("href")).toBe("/chat");
});

test("the composer is one object: the chip says All projects and the lead, and Conversation settings open from the + menu", async () => {
  await mount(workspace({ controls: {
    returnTo: "/chat", provider: "anthropic", model: "claude-sonnet-4-6", subscription: false,
    turnsToday: 1, dailyTurns: 50, spentWords: "$0.00", ceilingWords: "$5.00", weeklySpentWords: "$0.00", weeklyCeilingWords: "$25.00",
    startedAt: "2026-10-05 09:00Z", follow: { enabled: false, detail: "Automatic crew updates are off." }, recentTurns: [],
  },
    conversation: conversation({ messages: [message(1, "operator", "Hi")] }) }));
  const chip = document.querySelector(".k-composer-chip")!;
  expect(chip.firstElementChild!.textContent).toBe("All projects");
  expect(chip.querySelector(".k-chip-sub")!.textContent).toBe("Ada");
  // Nothing boxed under the composer: the settings are not on the page until the + menu opens them.
  expect(document.querySelector(".so-composer-area details")).toBeNull();
  expect(document.querySelector('form[action="/chat/mate/follow"]')).toBeNull();
  const plus = document.querySelector<HTMLButtonElement>(".k-composer-plus")!;
  await act(async () => plus.click());
  const menu = document.querySelector(".k-menu")!;
  expect([...menu.querySelectorAll("button")].map(one => one.textContent)).toEqual(["Attach a file", "Choose project", "Conversation settings"]);
  await act(async () => button("Conversation settings", menu)!.click());
  await settle();
  const panel = document.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]:not([hidden]) .lc-settings')!.closest<HTMLElement>('[role="dialog"]')!;
  expect(panel.textContent).toContain("Conversation settings");
  expect(panel.querySelector('form[action="/chat/mate/follow"]')).not.toBeNull();
  // Escape closes it and focus goes back to the + button.
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await settle();
  expect(document.querySelector(".lc-settings")).toBeNull();
  expect(document.activeElement).toBe(plus);
});

test("yours on the right with Edit; the lead's as plain words under no header, code Copy, Copy and Retry; Retry asks the same question as a new message", async () => {
  const code = message(2, "assistant", "Run it", { blocks: [{ kind: "paragraph", lines: [[{ kind: "text", text: "Run it:" }]] }, { kind: "code", lang: "", code: "toolroll tasks --needs" }] });
  await mount(workspace({ conversation: conversation({ messages: [message(1, "operator", "What needs me?"), code] }) }));
  const yours = document.querySelector('[data-message-id="1"]')!;
  expect(yours.classList.contains("lc-you")).toBe(true);
  const lead = document.querySelector('[data-message-id="2"]')!;
  expect(lead.getAttribute("aria-label")).toBe("Ada");
  expect(lead.querySelector(".lc-who")).toBeNull();
  expect(lead.querySelector(".lc-meta time")).not.toBeNull();
  // The server's code block gets its Copy beside it.
  expect(lead.querySelector(".lc-code [data-code-copy] + pre code")!.textContent).toBe("toolroll tasks --needs");
  expect(button("Copy Ada's answer", lead)).toBeDefined();
  // Edit puts the words back in the box.
  await act(async () => button("Edit: put these words back in the message box", yours)!.click());
  expect(document.querySelector<HTMLTextAreaElement>("#lead-message")!.value).toBe("What needs me?");
  await type("");
  // Retry: the composer's one send path, the same question.
  answer = (_url, body) => new Response(JSON.stringify({ ok: true, queued: true, request: body.get("request") }), { status: 202, headers: { "content-type": "application/json" } });
  await act(async () => button("Retry: ask the same question again", lead)!.click());
  await settle();
  expect(posts.map(one => [one.url, one.body.get("message")])).toEqual([["/chat", "What needs me?"]]);
});

test("the work behind a saved answer: its sentences and folded rows before the words, a failure in plain sight, no check marks", async () => {
  const work = { v: 1 as const, ms: 14_200, parts: [
    { kind: "say" as const, id: "s1", text: "I'll check the open tasks." },
    { kind: "work" as const, id: "w1", summary: "Read 2 tasks", calls: [
      { id: "a", label: "Read “Fix login”", found: "finished", state: "succeeded" as const }, { id: "b", label: "Read “Payouts”", state: "succeeded" as const },
      { id: "c", label: "Had trouble reading a task", state: "failed" as const, reason: "It isn't available in your projects." }] },
  ] };
  await mount(workspace({ conversation: conversation({ messages: [message(1, "operator", "What's open?"), message(2, "assistant", "Two tasks.", { work, activity: "2 steps\nReading the task" })] }) }));
  const lead = document.querySelector('[data-message-id="2"]')!;
  expect([...lead.children].map(one => one.className.split(" ")[0])).toEqual(["lc-say", "lc-work", "lc-body", "lc-row", "lc-meta"]);
  const fold = lead.querySelector<HTMLDetailsElement>(".lc-fold")!;
  expect([fold.open, fold.querySelector("summary")!.textContent]).toEqual([false, "Read 2 tasks"]);
  expect([...fold.querySelectorAll("li")].map(one => one.textContent)).toEqual(["Read “Fix login”finished", "Read “Payouts”"]);
  expect(lead.querySelector("[data-work-failed]")!.closest("details")).toBeNull();
  expect(lead.querySelector("[data-work-failed]")!.textContent).toBe("Had trouble reading a task. It isn't available in your projects.");
  expect(lead.querySelector("[data-worked]")!.textContent).toBe("Worked for 14s");
  expect(lead.querySelector('[data-role="status.done"], .so-live-steps, .lc-activity')).toBeNull();
});

test("a routine update is one line; its words open under it", async () => {
  await mount(workspace({ conversation: conversation({ messages: [message(1, "assistant", "Fix one — cancelled", { automatic: true, work: { v: 1, ms: 0, parts: [], fold: "1 task cancelled" } })] }) }));
  const line = document.querySelector("[data-routine-update]")!;
  expect(line.querySelector(".lc-row-label")!.textContent).toBe("1 task cancelled");
  expect(line.querySelector("details")!.open).toBe(false);
  expect(line.querySelector(".lc-fold-body")!.textContent).toContain("Fix one — cancelled");
});

test("Retry never sends over words still being written: it says so in place and nothing goes", async () => {
  await mount(workspace({ conversation: conversation({ messages: [message(1, "operator", "What needs me?"), message(2, "assistant", "Two things.")] }) }));
  await type("half a thought");
  await act(async () => button("Retry: ask the same question again", document.querySelector('[data-message-id="2"]')!)!.click());
  await settle();
  expect(posts).toEqual([]);
  expect(document.querySelector('[data-message-id="2"] [role="alert"]')!.textContent).toContain("Send or clear the message you're writing first.");
  expect(document.querySelector<HTMLTextAreaElement>("#lead-message")!.value).toBe("half a thought");
});

test("what the lead proposed: slim rows with kit chips; one waiting on you opens with its acts, and its outcome shows in place", async () => {
  const cards = [card(10), card(11, { state: "confirmed", said: "filed as a task", primary: null, dismissable: false, links: [{ label: "Open task", href: "/t/abc" }] })];
  await mount(workspace({ conversation: conversation({ messages: [message(1, "operator", "Retry policy?"), message(2, "assistant", "Filed it.", { cards })] }) }));
  const waiting = document.querySelector('[data-action-card="10"]')!;
  expect(waiting.querySelector(".k-chip.needs")!.textContent).toBe("Needs you");
  expect(waiting.querySelector(".lc-card-body")!.textContent).toContain("Exponential backoff.");
  const done = document.querySelector('[data-action-card="11"]')!;
  expect(done.querySelector(".k-chip.done")!.textContent).toBe("Done");
  // A row that only points somewhere is the link.
  expect(done.querySelector("a.lc-card-row")!.getAttribute("href")).toBe("/t/abc");
  answer = () => new Response(JSON.stringify({ ok: false, said: "your approver standing changed" }), { status: 403, headers: { "content-type": "application/json" } });
  await act(async () => waiting.querySelector<HTMLButtonElement>("[data-card-confirm]")!.click());
  await settle();
  expect(posts.at(-1)!.url).toBe("/chat/proposal/10/confirm");
  expect(document.querySelector('[data-action-card="10"] [role="alert"]')!.textContent).toBe("Your approver standing changed Nothing changed.");
  expect(document.querySelector("[data-sonner-toast]")).toBeNull();
});

test("while the lead answers: one live row at once, Stop and Send side by side, Stop posts the conversation's own stop door, and words typed meanwhile queue", async () => {
  await mount(workspace({ conversation: conversation({ pendingTurnId: 42, messages: [message(1, "operator", "What is blocking settlement?")] }) }));
  expect(document.querySelectorAll("[data-live-row]")).toHaveLength(1);
  expect(document.querySelector("[data-live-status]")!.textContent).toBe("Thinking");
  expect(document.querySelector("[data-live-row] .lc-row-time")!.textContent).toBe("0s");
  const box = document.querySelector(".k-composer")!;
  expect(box.classList.contains("working")).toBe(true);
  await act(async () => document.querySelector<HTMLButtonElement>(".k-stop")!.click());
  await settle();
  expect(posts.map(one => [one.url, one.body.get("turn"), one.body.get("csrf")])).toEqual([["/chat/mate/stop", "42", "csrf"]]);
  await type("And the refunds?");
  // Stop stays beside Send while a message is written: neither hides the other.
  expect(box.classList.contains("working")).toBe(true);
  expect(document.querySelector(".k-stop")).not.toBeNull();
  expect(document.querySelector('[data-workspace-composer] button[type="submit"]')!.getAttribute("aria-label")).toBe("Queue message");
});

test("a refused send keeps the words and says why under the box", async () => {
  answer = () => new Response(JSON.stringify({ ok: false, said: "The weekly chat limit is reached." }), { status: 409, headers: { "content-type": "application/json" } });
  await mount(workspace());
  await type("Ship it");
  await act(async () => { document.querySelector<HTMLFormElement>("form[data-workspace-composer]")!.requestSubmit(); });
  await settle();
  expect(document.querySelector<HTMLTextAreaElement>("#lead-message")!.value).toBe("Ship it");
  expect(document.querySelector(".k-composer-err")!.textContent).toBe("The weekly chat limit is reached.");
  expect(document.querySelector("#lead-message")!.getAttribute("aria-invalid")).toBe("true");
});

test("the / commands still open, move and apply from the keyboard", async () => {
  await mount(workspace());
  await type("/st");
  const list = document.querySelector('[role="listbox"]')!;
  expect([...list.querySelectorAll('[role="option"]')].map(one => one.textContent)).toEqual(["/statusWhat needs you right now"]);
  const box = document.querySelector<HTMLTextAreaElement>("#lead-message")!;
  expect(box.getAttribute("role")).toBe("combobox");
  await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect(box.value).toBe("What needs my attention right now?");
  expect(posts).toEqual([]);
});

test.each([null, "/repos/payments-api"])("the two starters keep the draft and never send in scope %s", async project => {
  await mount(workspace({ conversation: conversation({ project }) }));
  const empty = document.querySelector("[data-chat-empty]")!;
  const box = document.querySelector<HTMLTextAreaElement>("#lead-message")!;
  expect(empty.querySelectorAll("button")).toHaveLength(2);
  await act(async () => button("What needs me?", empty)!.click());
  expect(box.value).toBe("What needs me?");
  type("Update release notes");
  await act(async () => button("File a task", empty)!.click());
  expect(box.value).toBe("Update release notes\nFile a task: ");
  await vi.waitFor(() => expect(document.activeElement).toBe(box));
  expect(posts).toEqual([]);
});

test("helpers: the question a reply answers, and a pill's words", () => {
  const thread = [message(1, "operator", "First"), message(2, "assistant", "One"), message(3, "assistant", "Two")];
  expect(questionBefore(thread, 2)).toBe("First");
  expect(questionBefore(thread, 0)).toBeNull();
  expect(pillWords("File a task: ")).toBe("File a task…");
  expect(pillWords("Make a flow for ")).toBe("Make a flow for…");
  expect(pillWords("What needs me?")).toBe("What needs me?");
});

test("the composer's ring is for keyboard focus only: Tab marks it, a pointer clears it", async () => {
  await mount(workspace());
  const root = document.documentElement;
  expect(root.classList.contains("k-js")).toBe(true);
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true })));
  expect(root.classList.contains("k-kbd")).toBe(true);
  await act(async () => document.dispatchEvent(new Event("pointerdown", { bubbles: true })));
  expect(root.classList.contains("k-kbd")).toBe(false);
  // Typing in the box never turns the ring on.
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true })));
  expect(root.classList.contains("k-kbd")).toBe(false);
});

test("a live redraw and a taller composer keep a reader 40px up until they return to the end", async () => {
  // happy-dom has no layout. Deliver the same resize notifications as a shrinking
  // reply, its replacement and the keyboard, with the browser's scroll clamp.
  const observers = new Map<Element, ResizeObserverCallback>();
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: ResizeObserverCallback) {}
    observe(node: Element) { observers.set(node, this.callback); }
    disconnect() { for (const [node, callback] of observers) if (callback === this.callback) observers.delete(node); }
  });
  await mount(workspace({ conversation: conversation({ messages: [message(1, "assistant", "Here are the refunds.")] }) }));
  const thread = document.querySelector<HTMLElement>(".lc-thread")!;
  const box = thread.parentElement!;
  let height = 400, total = 2071, top = 0;
  Object.defineProperties(box, {
    scrollHeight: { get: () => total }, clientHeight: { get: () => height },
    scrollTop: { get: () => top, set: (value: number) => { top = Math.max(0, Math.min(value, total - height)); } },
  });
  const resize = (node: Element, size: number) => act(() => {
    observers.get(node)!([{ target: node, contentRect: { height: size } } as ResizeObserverEntry], {} as ResizeObserver);
  });
  const scroll = (to: number) => act(() => {
    box.scrollTop = to;
    box.dispatchEvent(new Event("scroll"));
  });
  resize(thread, total);
  expect(top).toBe(total - height);
  scroll(top - 40);
  const before = top;
  expect(before).toBe(1631);
  resize(thread, total -= 32);
  expect(top).toBe(before);
  resize(thread, total += 32);
  resize(box, height -= 32);
  expect(top).toBe(before);
  // A temporary shrink of more than the remaining gap clamps scrollTop. That
  // browser scroll isn't a request to resume following when the reply returns.
  resize(thread, total -= 104);
  scroll(total - height);
  resize(thread, total += 104);
  expect(top).toBe(before);
  scroll(total - height);
  resize(thread, total += 80);
  expect(top).toBe(total - height);
  scroll(top - 40);
  await act(async () => button("Jump to the latest message")!.click());
  resize(box, height -= 20);
  expect(top).toBe(total - height);
});

test("SSR older cursor and extras render immediately with zero /engine/chat/thread fetch on open, while Show earlier fetches before cursor", async () => {
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if ((init?.method ?? "GET") === "GET" && url.startsWith("/engine/chat/thread/lead%3A1?limit=40&before=")) {
      return Response.json({
        items: [{
          kind: "message", key: "lm:1", sender: { kind: "person", name: "alex" }, text: "Earlier message",
          at: "2026-10-05T08:00:00.000Z", origin: "toolroll",
          blocks: [{ kind: "paragraph", lines: [[{ kind: "text", text: "Earlier message" }]] }], cards: [], attachments: [],
        }],
        older: null,
      });
    }
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal("fetch", fetcher);
  const ssrExtras = [
    { kind: "pin" as const, key: "pin:1", pinKind: "status" as const, sender: { kind: "lead" as const, leadId: null, name: "Ada" }, text: "Two tasks running", at: "2026-10-05T09:01:00.000Z", editedAt: "2026-10-05T09:01:00.000Z", revision: 1 },
    { kind: "aside" as const, key: "aside:1", sender: { kind: "person" as const, name: "alex" }, text: "Check EUR rounding", at: "2026-10-05T09:02:00.000Z", replyTo: null },
  ];
  await mount(workspace({
    conversation: conversation({
      threadKey: "lead:1",
      messages: [message(20, "assistant", "Latest message", { createdAt: "2026-10-05T09:03:00.000Z" })],
      older: "cursor-older-1",
      extras: ssrExtras,
    }),
  }));
  // Extras and Show earlier are present immediately from SSR, with ZERO GET /engine/chat/thread calls on mount.
  expect(document.querySelector(".tv-pin")?.textContent).toContain("Two tasks running");
  expect(document.querySelector(".tv-aside")?.textContent).toContain("Check EUR rounding");
  const showEarlier = document.querySelector<HTMLButtonElement>("[data-show-earlier]");
  expect(showEarlier).not.toBeNull();
  const threadGets = () => fetcher.mock.calls.filter(([url, init]) => String(url).includes("/engine/chat/thread/") && (init?.method ?? "GET") === "GET");
  expect(threadGets()).toHaveLength(0);

  // Clicking Show earlier fetches the compressed earlier page with the SSR cursor and prepends its items.
  await act(async () => showEarlier!.click());
  await vi.waitFor(() => expect(document.querySelector("#chat-thread")?.textContent).toContain("Earlier message"));
  expect(threadGets().map(([url]) => String(url))).toEqual(["/engine/chat/thread/lead%3A1?limit=40&before=cursor-older-1"]);
  expect(document.querySelector("[data-show-earlier]")).toBeNull();
});

test("New divider stays pinned to the opening readMark after POST /read fires, and clears when sending a message", async () => {
  vi.useFakeTimers();
  try {
    const readPosts: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST" && url.endsWith("/read")) {
        readPosts.push(String(init.body));
        return Response.json({ ok: true, readMark: JSON.parse(String(init.body)) });
      }
      if (init?.method === "POST" && url === "/chat") {
        const body = new URLSearchParams(String(init.body));
        return Response.json({ ok: true, queued: true, request: body.get("request") }, { status: 202 });
      }
      return new Response(null, { status: 204 });
    }));
    await mount(workspace({
      conversation: conversation({
        threadKey: "lead:1",
        messages: [
          message(1, "operator", "Old message", { createdAt: "2026-10-05T09:00:00.000Z" }),
          message(2, "assistant", "Unread reply", { createdAt: "2026-10-05T09:05:00.000Z" }),
        ],
        readMark: { key: "lm:1", at: "2026-10-05T09:00:00.000Z" },
        older: null,
        extras: [],
      }),
    }));
    expect(document.querySelector("[data-unread]")).not.toBeNull();
    // Advance past the 1,500 ms read-mark timer: POST /read fires once, but the New divider stays pinned (no mid-read yank).
    await act(async () => { await vi.advanceTimersByTimeAsync(1_600); });
    expect(readPosts).toHaveLength(1);
    expect(JSON.parse(readPosts[0]!)).toEqual({ key: "lm:2", at: "2026-10-05T09:05:00.000Z" });
    expect(document.querySelector("[data-unread]")).not.toBeNull();
    // No duplicate POST /read after it succeeded.
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(readPosts).toHaveLength(1);
    // Sending a message clears the opening New divider.
    type("Got it, thanks");
    await act(async () => { document.querySelector<HTMLFormElement>("form[data-workspace-composer]")!.requestSubmit(); await vi.advanceTimersByTimeAsync(0); });
    expect(document.querySelector("[data-unread]")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
