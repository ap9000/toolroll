// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { BrowserHome, BrowserMessage, BrowserWorkspace } from "../browser-workspace.js";
import { WorkspaceApp } from "./app.js";
import { lazyPartsReady } from "./lazy-views.js";
import { REPLACED_THREAD_DIVIDER } from "./lead-chat.js";

const home: BrowserHome = {
  agents: [{ runId: 3, taskId: "t-1", title: "Fix the login button", phase: "Building", agent: "Claude", since: "2026-10-05T10:00:00.000Z", href: "/t/t-1" }],
  counts: [
    { key: "working", label: "Working now", value: 1, href: "/tasks?view=running" },
    { key: "waiting", label: "Waiting on you", value: 0, href: "/tasks?view=needs-you" },
    { key: "ready", label: "Ready to review", value: 0, href: "/tasks?view=needs-you" },
    { key: "done", label: "Done this week", value: 2, href: "/tasks?view=completed" },
  ],
  planUse: [], catchUp: [], allHref: "/tasks",
} as unknown as BrowserHome;

const message = (id: number, role: "operator" | "assistant", text: string, extra: Partial<BrowserMessage> = {}): BrowserMessage =>
  ({ id, role, text, blocks: [{ kind: "paragraph", lines: [[{ kind: "text", text }]] }], cards: [], activity: null, createdAt: "2026-10-05T09:00:00.000Z", ...extra });

const workspace = (over: Partial<BrowserWorkspace> = {}): BrowserWorkspace => ({
  version: 1, path: "/chat", title: "chat", user: "alex", csrf: "csrf", sensitive: false,
  refreshUrl: "/chat", receipt: null, projects: [], crewTruncated: false,
  crew: [{ id: "t-1", title: "Fix the login button", state: "running", label: "Building", tone: "working", href: "/t/t-1", resultHref: null, project: null, action: null, updatedAt: "2026-10-05T10:00:00.000Z", detail: null }],
  conversation: { sessionId: 7, user: "alex", version: "v1", messages: [], pendingTurnId: null, requestId: "a".repeat(32), maxChars: 2000, taskId: null, resultRunId: null },
  focus: null, result: null,
  catchUp: { brief: { groups: [{ title: "Working", entries: [{ rootId: "t-1", title: "Fix login", state: "working", chipWords: null, detail: "Building", nextAction: null }] }], seeAll: false }, coordinatorProposals: [], latchedTurns: [] },
  controls: null, notices: [],
  navigation: [{ label: "Chat", href: "/chat", active: true }],
  home,
  ...over,
} as BrowserWorkspace);

let root: Root | null = null;
const mount = async (initial: BrowserWorkspace) => {
  // As the app's start does: the page's split parts (here the lead chat's chunk) first, then the render.
  await lazyPartsReady(initial);
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(createElement(WorkspaceApp, { initial })));
};

beforeEach(() => {
  document.body.innerHTML = "";
  sessionStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // No refresh in these tests: the view is what the server sent.
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("pointer: fine"), media: query, addEventListener() {}, removeEventListener() {} }));
});
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  vi.unstubAllGlobals();
});

test("the Chat page is the conversation alone: Home lives at /, nothing sits beside the thread, and a desk opens ready to type", async () => {
  await mount(workspace());
  const chat = document.querySelector("[data-workspace-chat]")!;
  expect(chat.querySelector("[data-home]")).toBeNull();
  expect(chat.querySelector("[data-brief]")).toBeNull();
  // No Work or Crew sheet beside the chat (UI revamp wave B): what needs you is Home's, and the rail links it.
  expect(document.querySelector("[data-workspace-detail]")).toBeNull();
  expect(document.querySelector("[data-home]")).toBeNull();
  expect(document.activeElement?.id).toBe("lead-message");
});

test("a replaced thread stays readable above the divider; its cards have no buttons and only the new thread continues", async () => {
  const card = { id: 4, kind: "task", label: "File a task", state: "expired" as const, body: [{ kind: "p" as const, parts: ["Fix login"] }], said: null, links: [], primary: null, dismissable: false, note: null };
  await mount(workspace({ conversation: {
    sessionId: 7, user: "alex", version: "v1", messages: [message(9, "operator", "What can you reach now?")], pendingTurnId: null, requestId: "a".repeat(32), maxChars: 2000, taskId: null, resultRunId: null,
    previous: { messages: [message(1, "operator", "Remember the payments route"), message(2, "assistant", "Through payments.", { cards: [card] })] },
  } }));
  const chat = document.querySelector("[data-workspace-chat]")!;
  const old = chat.querySelector("[data-previous-thread]")!;
  expect(old.textContent).toContain("Remember the payments route");
  expect(old.querySelectorAll("button, form")).toHaveLength(0);
  const divider = chat.querySelector("[data-thread-divider]")!;
  expect(divider.textContent).toBe(REPLACED_THREAD_DIVIDER);
  // Order: old words, the divider, then the live thread.
  expect(old.compareDocumentPosition(divider) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(divider.compareDocumentPosition(chat.querySelector("#chat-thread")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(chat.querySelector("#chat-thread")!.textContent).toContain("What can you reach now?");
  expect(chat.querySelector("#chat-thread")!.textContent).not.toContain("payments");
});

test("quiet page visits: a page shown before its conversation existed adopts the one its own send started, and the next draft survives a reload there", async () => {
  const started = (over: Partial<BrowserWorkspace> = {}) => workspace({ conversation: { ...workspace().conversation!, sessionId: 9 }, ...over });
  let readAs: (request: string | null) => BrowserWorkspace = () => started();
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST") {
      const body = new URLSearchParams(String(init.body));
      expect(body.get("request-session")).toBe("0");
      return new Response(JSON.stringify({ ok: true, session: 9, task: "", request: body.get("request") }), { status: 202, headers: { "content-type": "application/json" } });
    }
    const asked = new URL(String(input), "http://x").searchParams.get("request");
    return new Response(JSON.stringify(readAs(asked)), { status: 200, headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetcher);
  readAs = asked => started({ receipt: asked ? { request: asked, received: true } : null });
  await mount(workspace({ conversation: { ...workspace().conversation!, sessionId: 0 } }));
  const type = (value: string) => act(() => {
    const box = document.querySelector<HTMLTextAreaElement>("#lead-message")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, value);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await type("Start the release notes");
  await act(async () => { document.querySelector<HTMLFormElement>("form[data-workspace-composer]")!.requestSubmit(); });
  await act(async () => { await new Promise(done => setTimeout(done, 20)); });
  // Adopted: no reconnect prompt, and the next draft is kept under the started conversation (session 9).
  expect(document.body.textContent).not.toContain("This conversation changed or ended");
  await type("And the changelog");
  const keys = Object.keys(sessionStorage).filter(one => one.startsWith("standing-orders:workspace-draft:"));
  expect(keys.some(key => JSON.parse(sessionStorage.getItem(key)!).session === 9 && sessionStorage.getItem(key)!.includes("And the changelog"))).toBe(true);
  // Nothing stays behind under session 0: a reload of a page with no conversation never resurrects the sent message.
  expect(keys.filter(key => JSON.parse(sessionStorage.getItem(key)!).session === 0)).toEqual([]);
});

test("quiet page visits: a refresh begun before the first send, landing while it is on its way, does not disconnect the page", async () => {
  let acknowledge!: () => void, release!: () => void, posted = false;
  const started = workspace({ conversation: { ...workspace().conversation!, sessionId: 9 } });
  const unstarted = workspace({ conversation: { ...workspace().conversation!, sessionId: 0 } });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST") {
      posted = true;
      const request = new URLSearchParams(String(init.body)).get("request");
      await new Promise<void>(done => { acknowledge = done; });
      return new Response(JSON.stringify({ ok: true, session: 9, task: "", request }), { status: 202, headers: { "content-type": "application/json" } });
    }
    const asked = new URL(String(input), "http://x").searchParams.get("request");
    // The first read is held until after the send went out; it then shows the started conversation with no receipt.
    if (!posted) await new Promise<void>(done => { release = done; });
    return new Response(JSON.stringify(posted ? { ...started, receipt: asked ? { request: asked, received: true } : null } : unstarted), { status: 200, headers: { "content-type": "application/json" } });
  }));
  await mount(unstarted);
  await act(async () => { window.dispatchEvent(new Event("online")); await new Promise(done => setTimeout(done, 5)); });
  await act(() => {
    const box = document.querySelector<HTMLTextAreaElement>("#lead-message")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Start it");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { document.querySelector<HTMLFormElement>("form[data-workspace-composer]")!.requestSubmit(); await new Promise(done => setTimeout(done, 5)); });
  posted = true;
  const reconnecting = () => [...document.querySelectorAll("button")].some(one => one.textContent === "Reconnect");
  await act(async () => { release(); await new Promise(done => setTimeout(done, 20)); });
  expect(reconnecting()).toBe(false);
  await act(async () => { acknowledge(); await new Promise(done => setTimeout(done, 40)); });
  expect(reconnecting()).toBe(false);
  expect(document.body.textContent).not.toContain("Delivery is not confirmed");
});

test("quiet page visits: a conversation another tab started is not adopted without this page's own acknowledgement or receipt", async () => {
  // The send's answer never arrives (lost acknowledgement); the read finds a conversation holding no receipt of it.
  vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => init?.method === "POST"
    ? Promise.reject(new Error("lost"))
    : new Response(JSON.stringify(workspace({ conversation: { ...workspace().conversation!, sessionId: 12 }, receipt: null })), { status: 200, headers: { "content-type": "application/json" } })));
  await mount(workspace({ conversation: { ...workspace().conversation!, sessionId: 0 } }));
  await act(() => {
    const box = document.querySelector<HTMLTextAreaElement>("#lead-message")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Start it");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { document.querySelector<HTMLFormElement>("form[data-workspace-composer]")!.requestSubmit(); });
  await act(async () => { await new Promise(done => setTimeout(done, 20)); });
  expect(document.body.textContent).toContain("This conversation changed or ended");
});

test("unpatched Node SQLite banner shows once, dismisses into localStorage, and stays hidden on remount", async () => {
  window.localStorage.clear();
  const warning = "Your Node's SQLite 3.50.4 has a known bug that can rarely corrupt the database when several Toolroll processes share it.";
  const initial = workspace({ nodeSqlite: { sqlite: "3.50.4", key: "22.22.0:3.50.4", message: warning } });
  await mount(initial);
  const banner = document.querySelector('[data-node-sqlite="3.50.4"]');
  expect(banner?.textContent).toContain(warning);
  // One short line up front; the full fix sits in a closed "How to fix".
  expect(banner?.querySelector(":scope > div > p")?.textContent).toBe("Your Node's SQLite 3.50.4 has a bug that can rarely damage Toolroll's database.");
  expect(banner?.querySelector("details")?.open).toBe(false);
  expect(banner?.querySelector("details")?.textContent).toContain(warning);
  const dismiss = banner?.querySelector<HTMLButtonElement>('button[aria-label="Dismiss the Node SQLite warning"]');
  expect(dismiss).not.toBeNull();
  await act(async () => { dismiss!.click(); });
  expect(document.querySelector('[data-node-sqlite="3.50.4"]')).toBeNull();
  expect(window.localStorage.getItem("toolroll.dismissed-node-sqlite")).toBe("22.22.0:3.50.4");

  // Remounting with the same unpatched Node+SQLite key stays dismissed.
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  await mount(initial);
  expect(document.querySelector('[data-node-sqlite="3.50.4"]')).toBeNull();
  window.localStorage.clear();
});
