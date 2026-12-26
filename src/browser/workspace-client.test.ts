// @vitest-environment happy-dom
import { clearPageDrafts, draftKey, pageRequest, readPageDraft, startPageDrafts, storePageDraft } from "./canvas/page-drafts.js";
import { stepHistory } from "./draft-history.js";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { BrowserWorkspace } from "../browser-workspace.js";
import { CrewRows, useWorkspace } from "./app.js";
import { ROADMAP_KEY_EVENT } from "../keymap-global.js";
import { CORE_COMMANDS } from "../commands/core.js";
import { recentCommands, remember } from "./commands/rank.js";
import { SearchMenu } from "./search-menu.js";
import {
  awaitReceipt, carryDraft, DRAFT_TTL, editDraft, emptyDraft, isWorkspace, readWorkspace, receiveDraft,
  restoreDraft, sameConversation, saveDraft, sendMessage, submitDraft, WorkspaceAuthError,
} from "./workspace-client.js";

const a = "a".repeat(32), b = "b".repeat(32), c = "c".repeat(32);
const scope = { user: "alex", session: 7, task: "task-a" };
const now = 1_790_000_000_000;
const fixture = (): BrowserWorkspace => ({
  version: 1, path: "/chat?task=task-a&result=9", title: "Lead", user: "alex", csrf: "csrf", sensitive: true,
  refreshUrl: "/chat?task=task-a&result=9", receipt: null, projects: [], crew: [], crewTruncated: false,
  conversation: { sessionId: 7, user: "alex", version: "v1", messages: [], pendingTurnId: null, requestId: a, maxChars: 2000, taskId: "task-a", resultRunId: 9 },
  focus: null, result: null, catchUp: null, controls: null, notices: [],
  navigation: [{ label: "Chat", href: "/chat", active: true }],
});
const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { "content-type": "application/json" } });
let root: Root | null = null;
/** The page's one live stream, as the test drives it. */
class Events extends EventTarget {
  static latest: Events | null = null;
  static CLOSED = 2;
  readyState = 1;
  close = vi.fn(() => { this.readyState = 2; });
  constructor(readonly url: string) { super(); Events.latest = this; }
  emit(name: string, data: unknown) { this.dispatchEvent(new MessageEvent(name, { data: JSON.stringify(data) })); }
}
const workspaceChanged = (at: string) => act(async () => Events.latest!.emit("change", { room: "workspace", at }));

test("Crew reasons disclose plain text separately from navigation, without repeating the lead", async () => {
  const workspace = fixture();
  const detail = 'Checks failed on payout rounding. Maya is on it. <script>not markup</script>';
  const item = { id: 'payouts', title: 'Fix payout rounding', state: 'working' as const, label: 'Failed', tone: 'problem' as const,
    updatedAt: '2026-10-05T10:00:00Z', project: '/projects/payments', href: '/chat?task=payouts',
    resultHref: '/chat?task=payouts&result=9', action: null, detail, lead: 'Maya is on it.' };
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  const render = async (items: BrowserWorkspace['crew']) => act(async () => root!.render(createElement(CrewRows, { workspace, items })));
  await render([item]);
  const disclosure = host.querySelector('details')!;
  expect(disclosure.open).toBe(false);
  expect(disclosure.querySelector('summary')?.title).toBe(detail);
  expect(disclosure.textContent).toBe(detail);
  expect(disclosure.closest('a')).toBeNull();
  expect(host.querySelector('script')).toBeNull();
  expect(host.querySelector('[data-crew-lead]')).toBeNull();
  expect(host.querySelector('a')?.getAttribute('href')).toBe(item.resultHref);
  // A server update must not retain an expanded disclosure or stale reason.
  disclosure.open = true;
  await render([{ ...item, detail: 'Waiting for a worker.' }]);
  expect(host.querySelector('details')?.open).toBe(false);
  expect(host.querySelector('[data-crew-lead]')?.textContent).toBe(item.lead);
  const { detail: _detail, ...withoutReason } = item;
  await render([withoutReason]);
  expect(host.querySelector('details')).toBeNull();
});

beforeEach(() => {
  sessionStorage.clear();
  document.body.innerHTML = "";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", Events);
  Events.latest = null;
});
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("bounded undo survives an empty edit and reload without changing a pending request", () => {
  const sent = submitDraft(editDraft(emptyDraft(a, now), "First", () => b, now), now);
  let draft = editDraft(sent, "", () => b, now);
  saveDraft(sessionStorage, scope, draft);
  draft = restoreDraft(sessionStorage, scope, c, 2000, now);
  const previous = { ...draft, ...stepHistory(draft, false) };
  expect(previous).toMatchObject({ text: "First", request: b, pending: { request: a } });
  expect(stepHistory(previous, true).text).toBe("");
  for (let i = 0; i < 100; i++) draft = editDraft(draft, String(i));
  expect(draft.undo).toHaveLength(40);
});

test("page drafts belong to one tab sign-in and expire even if the page is never reopened", () => {
  localStorage.setItem("toolroll.page.old", "old build");
  startPageDrafts(a, now);
  const key = draftKey("owner","shop","notes");
  storePageDraft(key, { body:"private" }, now);
  startPageDrafts(a, now);
  expect(readPageDraft(key, now)?.body).toBe("private");
  expect(localStorage.getItem("toolroll.page.old")).toBeNull();
  expect(localStorage.getItem(key)).toBeNull();
  expect(readPageDraft(draftKey("other","shop","notes"), now)).toBeNull();
  startPageDrafts(b, now);
  expect(sessionStorage.getItem(key)).toBeNull();
  expect(() => storePageDraft(key, { body:"late" }, now)).toThrow();
  for (let i = 0; i < 9; i++) storePageDraft(draftKey("owner","shop",String(i)), { body:"secret" }, now + i);
  expect(sessionStorage.getItem(draftKey("owner","shop","0"))).toBeNull();
  expect(readPageDraft(draftKey("owner","shop","8"), now + 8)?.body).toBe("secret");
  startPageDrafts(b, now + DRAFT_TTL + 8);
  expect(sessionStorage.length).toBe(0);
  storePageDraft(draftKey("owner","shop"), { body:"one" });
  storePageDraft(draftKey("owner","other"), { body:"two" });
  clearPageDrafts(true);
  expect(sessionStorage.length).toBe(0);
});

test("draft persistence is bounded by account, session, task and expiry", () => {
  const draft = editDraft(emptyDraft(a, now), "Preserve the approval terms", () => b, now);
  expect(saveDraft(sessionStorage, scope, draft)).toBe(true);
  expect(restoreDraft(sessionStorage, scope, c, 2000, now).text).toBe(draft.text);
  expect(restoreDraft(sessionStorage, { ...scope, user: "other" }, c, 2000, now).text).toBe("");
  expect(restoreDraft(sessionStorage, { ...scope, session: 8 }, c, 2000, now).text).toBe("");
  expect(restoreDraft(sessionStorage, { ...scope, task: "other" }, c, 2000, now).text).toBe("");
  expect(restoreDraft(sessionStorage, scope, c, 2000, now + DRAFT_TTL + 1).text).toBe("");
});

test("explicit reconnect carries only words for the same account and task, with a fresh receipt key", () => {
  carryDraft(sessionStorage, scope, "Keep this unsent", now);
  expect(restoreDraft(sessionStorage, { ...scope, user: "other", session: 8 }, b, 2000, now).text).toBe("");
  const recovered = restoreDraft(sessionStorage, { ...scope, session: 8 }, b, 2000, now);
  expect(recovered).toMatchObject({ text: "Keep this unsent", request: b, submitted: false, pending: null });
  expect(restoreDraft(sessionStorage, { ...scope, session: 8 }, c, 2000, now).text).toBe("");
});

test("an interrupted send survives reload and an exact receipt clears only the submitted draft", () => {
  const sent = submitDraft(editDraft(emptyDraft(a, now), "Review the result", () => b, now), now);
  saveDraft(sessionStorage, scope, sent);
  const recovered = restoreDraft(sessionStorage, scope, c, 2000, now);
  expect(recovered.pending).toEqual({ request: a, text: "Review the result" });
  expect(receiveDraft(recovered, a, { request: a, received: true }, () => b, now)).toEqual(emptyDraft(b, now));
});

test("late receipts never erase a new draft or settle a different in-flight request", () => {
  const sent = submitDraft(editDraft(emptyDraft(a, now), "First message", () => b, now), now);
  const edited = editDraft(sent, "Next message", () => b, now);
  expect(edited.pending?.request).toBe(a);
  expect(receiveDraft(edited, null, { request: a, received: true }, () => c, now)).toBe(edited);
  expect(receiveDraft(edited, b, { request: a, received: true }, () => c, now)).toBe(edited);
  expect(receiveDraft(edited, a, { request: a, received: false }, () => c, now)).toBe(edited);
  expect(receiveDraft(edited, a, { request: a, received: true }, () => c, now)).toMatchObject({ text: "Next message", request: b, pending: null, submitted: false });
  expect(submitDraft(edited, now)).toBe(edited);
});

test("send submits once with the exact existing form identity and never retries a lost response", async () => {
  const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new Error("connection closed"));
  await expect(sendMessage(fixture(), { request: a, text: "Check result 9" }, fetcher)).rejects.toThrow("connection closed");
  expect(fetcher).toHaveBeenCalledTimes(1);
  const [url, init] = fetcher.mock.calls[0]!;
  expect(url).toBe("/chat");
  expect(init?.method).toBe("POST");
  expect(init?.credentials).toBe("same-origin");
  expect(Object.fromEntries(init?.body as URLSearchParams)).toEqual({ csrf: "csrf", message: "Check result 9", request: a, "request-session": "7", task: "task-a", result: "9" });
});

test("a normal HTML redirect response is not mistaken for confirmed delivery", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("<html>Chat</html>", { headers: { "content-type": "text/html" } }));
  await expect(sendMessage(fixture(), { request: a, text: "Check result 9" }, fetcher)).resolves.toEqual({ refused: false, message: null });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test("snapshot checks use same-origin read transport and reject incomplete data before receipts", async () => {
  const complete = fixture(); complete.receipt = { request: a, received: true };
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json(complete));
  await expect(readWorkspace(fixture(), a, fetcher)).resolves.toEqual({ kind: "changed", workspace: complete, etag: null });
  const [url, init] = fetcher.mock.calls[0]!;
  expect(String(url)).toContain("task=task-a&result=9&format=workspace&request=" + a);
  expect(init?.method).toBeUndefined();
  expect(init?.credentials).toBe("same-origin");
  const incomplete = { ...complete, conversation: { ...complete.conversation, messages: [{}] } };
  expect(isWorkspace(incomplete)).toBe(false);
  fetcher.mockResolvedValue(json(incomplete));
  await expect(readWorkspace(fixture(), a, fetcher)).rejects.toThrow("incomplete");

  // Thread extras: accept complete aside/pin/decision variants and reject incomplete or malformed rows before rendering.
  const validAside = { kind: "aside" as const, key: "aside:1", sender: { kind: "person" as const, name: "alex" }, text: "Hold deploy", at: "2026-10-07T12:00:00.000Z", replyTo: null };
  const validPin = { kind: "pin" as const, key: "pin:1", pinKind: "status" as const, sender: { kind: "lead" as const, leadId: null, name: "Ada" }, text: "Checks green", at: "2026-10-07T12:00:00.000Z", editedAt: "2026-10-07T12:01:00.000Z", revision: 1 };
  const validDecision = { kind: "decision" as const, key: "anchor:1", anchorId: 1, decisionKind: "decision" as const, refId: "42", underMessageKey: "lm:1", question: "Ship now?", options: ["Yes", "No"], state: "open" as const, answeredBy: null, at: "2026-10-07T12:00:00.000Z", href: "/d/42" };
  expect(isWorkspace({ ...complete, conversation: { ...complete.conversation!, extras: [validAside, validPin, validDecision] } })).toBe(true);
  const malformedExtras: unknown[] = [
    { kind: "decision", key: "anchor:1", at: "2026-10-07T12:00:00.000Z" },
    { ...validDecision, options: ["Yes", 2] },
    { ...validDecision, state: "bogus" },
    { ...validDecision, decisionKind: "bogus" },
    { ...validDecision, href: "javascript:alert(1)" },
    { ...validDecision, anchorId: 1.5 },
    { kind: "aside", key: "aside:1", text: "Hold deploy", at: "2026-10-07T12:00:00.000Z", replyTo: null },
    { ...validAside, sender: { kind: "person" } },
    { ...validAside, sender: { kind: "lead", name: "Ada" } },
    { ...validAside, sender: { kind: "agent", provider: "claude" } },
    { ...validAside, replyTo: 123 },
    { kind: "pin", key: "pin:1", at: "2026-10-07T12:00:00.000Z" },
    { ...validPin, pinKind: "banner" },
    { ...validPin, revision: 0 },
    { ...validPin, editedAt: null },
  ];
  for (const bad of malformedExtras) {
    expect(isWorkspace({ ...complete, conversation: { ...complete.conversation!, extras: [bad] } }), JSON.stringify(bad)).toBe(false);
  }
});

test("auth and changed conversation identities require explicit reconnection", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("Sign in", { status: 401 }));
  startPageDrafts(a, now);
  const key = draftKey("owner", "shop");
  storePageDraft(key, { body:"private" }, now);
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(Response.json({ error:"viewer-read-only" }, { status:403 }))
    .mockResolvedValueOnce(new Response("<h1>Only approvers can edit</h1>", { status:403, headers: { "Content-Type":"text/html" } }))
    .mockResolvedValueOnce(Response.json({ error:"session" }, { status:403 })));
  await expect(pageRequest("/engine/canvas/pages", {})).rejects.toThrow("offline");
  expect(readPageDraft(key, now)?.body).toBe("private");
  await pageRequest("/engine/canvas/pages", {});
  expect(readPageDraft(key, now)?.body).toBe("private");
  await pageRequest("/engine/canvas/pages", {});
  expect(readPageDraft(key, now)?.body).toBe("private");
  await pageRequest("/engine/canvas/pages", {});
  expect(sessionStorage.getItem(key)).toBeNull();
  startPageDrafts(a, now);
  storePageDraft(key, { body:"private" }, now);
  vi.stubGlobal("fetch", fetcher);
  await pageRequest("/engine/canvas/pages", {});
  expect(sessionStorage.getItem(key)).toBeNull();
  sessionStorage.setItem("toolroll.page.old", "private");
  sessionStorage.setItem("toolroll.page.other", "another");
  sessionStorage.setItem("unrelated", "keep");
  await expect(readWorkspace(fixture(), null, fetcher)).rejects.toBeInstanceOf(WorkspaceAuthError);
  expect(sessionStorage.getItem("toolroll.page.old")).toBeNull();
  expect(sessionStorage.getItem("toolroll.page.other")).toBeNull();
  expect(sessionStorage.getItem("unrelated")).toBe("keep");
  const changed = fixture(); changed.conversation!.sessionId = 8;
  expect(sameConversation(fixture(), changed)).toBe(false);
  const otherRun = fixture(); otherRun.conversation!.resultRunId = 10;
  expect(sameConversation(fixture(), otherRun)).toBe(false);
  // Quiet page visits: a page shown before its conversation existed (session 0) is the same one once its own send started
  // it (session 7 here), but not one another tab started, not one of another task, and a started one changing again
  // still needs reconnection.
  const unstarted = fixture(); unstarted.conversation!.sessionId = 0;
  expect(sameConversation(unstarted, fixture(), 7)).toBe(true);
  expect(sameConversation(unstarted, fixture())).toBe(false);
  expect(sameConversation(unstarted, fixture(), 8)).toBe(false);
  const elsewhere = fixture(); elsewhere.conversation!.taskId = "task-b";
  expect(sameConversation(unstarted, elsewhere, 7)).toBe(false);
  expect(sameConversation(fixture(), unstarted)).toBe(false);
});

test("conditional reads preserve an unchanged view without parsing a body, and still honor auth failures", async () => {
  const response = new Response(null, { status: 304, headers: { etag: '"revision-1"' } });
  const parse = vi.spyOn(response, "json");
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response);
  await expect(readWorkspace(fixture(), null, fetcher, { etag: '"revision-1"' })).resolves.toEqual({ kind: "unchanged", etag: '"revision-1"' });
  expect(new Headers(fetcher.mock.calls[0]![1]?.headers).get("if-none-match")).toBe('"revision-1"');
  expect(parse).not.toHaveBeenCalled();
  await expect(readWorkspace(fixture(), null, fetcher)).rejects.toThrow("incomplete");
  fetcher.mockResolvedValue(new Response(null, { status: 403 }));
  await expect(readWorkspace(fixture(), null, fetcher, { etag: '"revision-1"' })).rejects.toBeInstanceOf(WorkspaceAuthError);
});

test("receipt and forced reads omit the validator and keep the exact receipt identity", async () => {
  const complete = fixture(); complete.receipt = { request: a, received: true };
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify(complete), { headers: { etag: '"revision-2"' } }));
  await expect(readWorkspace(fixture(), a, fetcher, { etag: '"revision-1"' })).resolves.toEqual({ kind: "changed", workspace: complete, etag: '"revision-2"' });
  await readWorkspace(fixture(), null, fetcher, { etag: '"revision-1"', force: true });
  for (const [, init] of fetcher.mock.calls) expect(new Headers(init?.headers).has("if-none-match")).toBe(false);
  expect(String(fetcher.mock.calls[0]![0])).toContain(`request=${a}`);
});

async function workspaceProbe(initial = fixture()) {
  let current!: ReturnType<typeof useWorkspace>;
  let renders = 0;
  function Probe() { current = useWorkspace(initial); renders++; return null; }
  const node = document.createElement("div"); document.body.append(node); root = createRoot(node);
  await act(async () => root!.render(createElement(Probe)));
  return { current: () => current, renders: () => renders };
}
const tagged = (workspace = fixture()) => new Response(JSON.stringify(workspace), { headers: { etag: '"revision-1"' } });
const unchanged = () => new Response(null, { status: 304, headers: { etag: '"revision-1"' } });

test("the workspace room's changes read again; an unchanged read neither replaces nor renders the view; nothing reads on a timer", async () => {
  vi.useFakeTimers();
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(tagged()).mockImplementation(async () => unchanged());
  vi.stubGlobal("fetch", fetcher);
  const probe = await workspaceProbe();
  expect(Events.latest!.url).toBe("/live?room=workspace");
  await workspaceChanged("1");
  expect(fetcher).toHaveBeenCalledTimes(1);
  const view = probe.current().workspace, renders = probe.renders();
  await workspaceChanged("2");
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(new Headers(fetcher.mock.calls[1]![1]?.headers).get("if-none-match")).toBe('"revision-1"');
  expect(probe.current().workspace).toBe(view);
  expect(probe.renders()).toBe(renders);
  await act(async () => vi.advanceTimersByTimeAsync(10 * 60_000));
  expect(fetcher).toHaveBeenCalledTimes(2);
  const updated = fixture(); updated.crewTruncated = true;
  fetcher.mockResolvedValueOnce(tagged(updated));
  await workspaceChanged("3");
  expect(probe.current().workspace.crewTruncated).toBe(true);
  await act(async () => root!.unmount()); root = null;
  // The page left: its stream closes.
  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(Events.latest!.close).toHaveBeenCalled();
});

test("a page without a docked chat reads when its workspace room speaks, never on a timer, and not while hidden", async () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const page = (seconds: number): BrowserWorkspace => ({ ...fixture(), path: "/tasks", refreshUrl: "/tasks", conversation: null, refreshSeconds: seconds });
  const fetcher = vi.fn<typeof fetch>().mockImplementationOnce(async () => tagged(page(10))).mockImplementation(async () => unchanged());
  vi.stubGlobal("fetch", fetcher);
  await workspaceProbe(page(30));
  await act(async () => vi.advanceTimersByTimeAsync(120_000));
  expect(fetcher).toHaveBeenCalledTimes(0);
  await workspaceChanged("1");
  expect(fetcher).toHaveBeenCalledTimes(1);
  // A hidden tab closes the stream; nothing reads until it is shown again.
  const stream = Events.latest!;
  hidden.mockReturnValue(true);
  await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  expect(stream.close).toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(120_000));
  expect(fetcher).toHaveBeenCalledTimes(1);
  hidden.mockReturnValue(false);
  await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  expect(Events.latest).not.toBe(stream);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

test("visibility refresh queues once behind an active read, pauses hidden/offline, and stops on auth expiry", async () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  let resolve!: (response: Response) => void;
  const fetcher = vi.fn<typeof fetch>().mockImplementationOnce(() => new Promise(done => { resolve = done; }))
    .mockImplementation(async () => tagged());
  vi.stubGlobal("fetch", fetcher);
  const probe = await workspaceProbe();
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); document.dispatchEvent(new Event("visibilitychange")); });
  expect(fetcher).toHaveBeenCalledTimes(1);
  await act(async () => resolve(tagged()));
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(new Headers(fetcher.mock.calls[1]![1]?.headers).has("if-none-match")).toBe(false);
  hidden.mockReturnValue(true);
  await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(fetcher).toHaveBeenCalledTimes(2);
  hidden.mockReturnValue(false); online.mockReturnValue(false);
  await act(async () => { window.dispatchEvent(new Event("offline")); document.dispatchEvent(new Event("visibilitychange")); });
  expect(fetcher).toHaveBeenCalledTimes(2);
  online.mockReturnValue(true);
  fetcher.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await act(async () => window.dispatchEvent(new Event("online")));
  expect(probe.current().stale).toBe(true);
  expect(new Headers(fetcher.mock.calls[2]![1]?.headers).has("if-none-match")).toBe(false);
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(fetcher).toHaveBeenCalledTimes(3);
});

test("a pending receipt reads on each workspace change and only the exact receipt settles the draft", async () => {
  vi.useFakeTimers();
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const sent = submitDraft(editDraft(emptyDraft(a), "Keep my message"));
  saveDraft(sessionStorage, scope, sent);
  const working = fixture(); working.conversation!.pendingTurnId = 10;
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => tagged(working));
  vi.stubGlobal("fetch", fetcher);
  const probe = await workspaceProbe();
  for (let i = 0; i < 3; i++) await workspaceChanged(String(i));
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(probe.current().draft.pending?.request).toBe(a);
  for (const [url, init] of fetcher.mock.calls) {
    expect(String(url)).toContain(`request=${a}`);
    expect(new Headers(init?.headers).has("if-none-match")).toBe(false);
  }
  const received = { ...working, receipt: { request: a, received: true } };
  fetcher.mockResolvedValueOnce(tagged(received));
  await workspaceChanged("4");
  expect(probe.current().draft.pending).toBeNull();
});

test("a send during a conditional read queues its receipt read without another POST or overlapping GET", async () => {
  vi.useFakeTimers();
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  let resolve!: (response: Response) => void;
  let reads = 0;
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
    if (init?.method === "POST") return json({ ok: true });
    reads++;
    if (reads === 2) return new Promise(done => { resolve = done; });
    const next = fixture();
    if (reads === 3) next.receipt = { request: a, received: true };
    return tagged(next);
  });
  vi.stubGlobal("fetch", fetcher);
  const probe = await workspaceProbe();
  await workspaceChanged("1");
  await act(async () => probe.current().edit("Review this result"));
  await workspaceChanged("2");
  await act(async () => probe.current().send({ preventDefault() {} } as Parameters<ReturnType<typeof useWorkspace>["send"]>[0]));
  expect(reads).toBe(2);
  expect(probe.current().draft.pending?.request).toBe(a);
  await act(async () => resolve(unchanged()));
  expect(reads).toBe(3);
  expect(fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  const [url, init] = fetcher.mock.calls.at(-1)!;
  expect(String(url)).toContain(`request=${a}`);
  expect(new Headers(init?.headers).has("if-none-match")).toBe(false);
  expect(probe.current().draft.pending).toBeNull();
});

test("a changed session stops refreshes and retains the old view and unsent draft until reconnect", async () => {
  vi.useFakeTimers();
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  saveDraft(sessionStorage, scope, editDraft(emptyDraft(a), "Preserve this draft"));
  const changed = fixture(); changed.conversation!.sessionId = 8;
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(tagged(changed));
  vi.stubGlobal("fetch", fetcher);
  const original = fixture(), probe = await workspaceProbe(original);
  await workspaceChanged("1");
  expect(probe.current().workspace).toBe(original);
  expect(probe.current().stale).toBe(true);
  expect(probe.current().draft.text).toBe("Preserve this draft");
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); await probe.current().check(true); });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test("a stream the browser gave up on reads once, so a lost sign-in says so", async () => {
  vi.useFakeTimers();
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 401 }));
  vi.stubGlobal("fetch", fetcher);
  const probe = await workspaceProbe();
  await act(async () => { Events.latest!.readyState = Events.CLOSED; Events.latest!.dispatchEvent(new Event("error")); });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(probe.current().stale).toBe(true);
  expect(probe.current().notice).toContain("Sign in again");
});

test("command shortcut opens outside editors and stays absent on sensitive pages", async () => {
  const read = vi.fn<typeof fetch>().mockResolvedValue(json({ v: 1, partition: "test", recentKey: "test", commands: [], destinations: [], nouns: [] }));
  vi.stubGlobal("fetch", read);
  const node = document.createElement("div"); document.body.append(node); root = createRoot(node);
  const workspace = fixture(); workspace.sensitive = false;
  await act(async () => root!.render(createElement(SearchMenu, { workspace })));
  const editor = document.createElement("textarea"); document.body.append(editor); editor.focus();
  await act(async () => { editor.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true })); });
  expect(document.querySelector(".so-cmdk")).toBeNull();
  expect(read).not.toHaveBeenCalled();
  editor.blur();
  const browserSearch = new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true });
  act(() => { document.body.dispatchEvent(browserSearch); });
  expect(browserSearch.defaultPrevented).toBe(false);
  expect(document.querySelector(".so-cmdk")).toBeNull();
  act(() => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true })); });
  const panel = document.querySelector('.so-cmdk[role="dialog"]');
  expect(panel?.contains(document.activeElement)).toBe(true);
  expect(node.inert).toBe(true);
  await act(async () => { await import("./views/search-view.js"); });
  expect(document.activeElement).toBe(panel?.querySelector("input"));
  await act(async () => root!.render(createElement(SearchMenu, { workspace: { ...workspace, sensitive: true } })));
  expect(document.querySelector(".so-cmdk")).toBeNull();
  act(() => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true })); });
  expect(read).toHaveBeenCalledTimes(1);
  expect(node.textContent).toBe("");
});

test.each([390, 1280])("Search keeps approval on the exact task's existing review at %i", async width => {
  const workspace = { ...fixture(), sensitive: false };
  const approve = CORE_COMMANDS.find(one => one.id === "task.approve")!;
  const href = "/t/task-a?decide=1";
  const catalog = { v: 1, partition: "test", recentKey: "sample", destinations: [],
    commands: [{ ...approve.description, minimum: approve.minimum, availability: { state: "available" }, transports: ["web-local"] }],
    nouns: [{ id: "task-a", kind: "task", title: "Invoice totals " + "for all paid orders ".repeat(12), detail: "Payments",
      href: "/t/task-a", needs: true, actions: [{ id: "task.approve", href }] }] };
  const read = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 503 })).mockImplementation(async () => json(catalog));
  vi.stubGlobal("fetch", read);
  const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
  const node = document.createElement("div"); document.body.append(node); root = createRoot(node);
  const viewport = (window as unknown as { happyDOM: { setInnerWidth(n: number): void } }).happyDOM;
  const previous = window.innerWidth;
  viewport.setInnerWidth(width);
  try {
    const { SearchPanel } = await import("./views/search-view.js");
    await act(async () => root!.render(createElement(SearchPanel, { workspace, onClose: vi.fn() })));
    expect(assign).not.toHaveBeenCalled();
    await act(async () => { document.querySelector<HTMLButtonElement>('[role="alert"] button')!.click(); });
    const input = document.querySelector("input")!;
    const key = (key: string, shiftKey = false) => act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
    });
    expect(document.querySelector('a[href="' + href + '"]')).toBeNull();
    await key("Tab");
    await key("ArrowDown");
    await key("Tab");
    await key("Tab", true);
    await key("Backspace");
    await key("Enter");
    await key("ArrowDown");
    await key("Tab");
    expect(assign).not.toHaveBeenCalled();
    await key("Enter");
    expect(assign).toHaveBeenCalledWith(href);
    expect(read.mock.calls.every(([path, init]) => String(path).startsWith("/engine/commands?") && !init?.method)).toBe(true);
    expect(localStorage.getItem("toolroll.commands.v1:sample")).toBeNull();
  } finally { viewport.setInnerWidth(previous); }
});

test.each([
  ["roadmap.new", "/roadmap?new=1", true, null],
  ["roadmap.layout", "/roadmap", true, null],
  ["roadmap.filter", "/roadmap", true, null],
  ["roadmap.promote", "/roadmap", false, null],
  ["roadmap.promote", "/roadmap", true, "promote"],
] as const)("Search routes %s (%s) from an item with canPromote=%s", async (id, href, canPromote, action) => {
  const view = { kind: "roadmap-item", detail: { canPromote, item: { id: "one", title: "Review invoices" } } } as BrowserWorkspace["view"];
  const workspace = { ...fixture(), sensitive: false, view } as BrowserWorkspace;
  const command = CORE_COMMANDS.find(one => one.id === id)!;
  const catalog = { v: 1, partition: "test", recentKey: "board", nouns: [], destinations: [{ id, href }],
    commands: [{ ...command.description, suggest: 100, protected: false, availability: { state: "available" }, transports: ["web-local"] }] };
  vi.stubGlobal("fetch", async () => json(catalog));
  const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
  const listener = vi.fn();
  window.addEventListener(ROADMAP_KEY_EVENT, listener);
  const node = document.createElement("div"); document.body.append(node); root = createRoot(node);
  try {
    const { SearchPanel } = await import("./views/search-view.js");
    await act(async () => root!.render(createElement(SearchPanel, { workspace, onClose: vi.fn() })));
    await act(async () => document.querySelector("input")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    if (action) {
      expect(listener).toHaveBeenCalledWith(expect.objectContaining({ detail: { action } }));
      expect(assign).not.toHaveBeenCalled();
    } else {
      expect(assign).toHaveBeenCalledWith(href);
      expect(listener).not.toHaveBeenCalled();
    }
  } finally {
    window.removeEventListener(ROADMAP_KEY_EVENT, listener);
    localStorage.removeItem("toolroll.commands.v1:board");
  }
});

test("a late list preserves the selected object and a withdrawn choice never opens its replacement", async () => {
  const node = document.createElement("div"); document.body.append(node); root = createRoot(node);
  const page = (id: string) => ({ id, title: id, kind: "page", detail: "Library", href: "/library?item=" + id, actions: [], needs: true });
  const listing = (...ids: string[]) => json({ v: 1, partition: "test", recentKey: "sample", commands: [], destinations: [], nouns: ids.map(page) });
  const read = vi.fn<typeof fetch>().mockResolvedValueOnce(listing("alpha", "beta"))
    .mockResolvedValueOnce(listing("earlier", "alpha", "beta")).mockResolvedValueOnce(listing("earlier", "alpha"));
  vi.stubGlobal("fetch", read);
  const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
  const { SearchPanel } = await import("./views/search-view.js");
  await act(async () => root!.render(createElement(SearchPanel, { workspace: { ...fixture(), sensitive: false }, onClose: vi.fn() })));
  const input = document.querySelector("input")!;
  const key = (key: string) => act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
  const refresh = () => act(async () => { window.dispatchEvent(new CustomEvent("so:live", { detail: { event: "change" } })); });
  await key("ArrowDown");
  await refresh();
  expect(document.getElementById(input.getAttribute("aria-activedescendant")!)?.getAttribute("href")).toBe("/library?item=beta");
  await refresh();
  await key("Enter");
  expect(assign).not.toHaveBeenCalled();
  await key("ArrowDown");
  await key("Enter");
  expect(assign).toHaveBeenCalledWith("/library?item=earlier");
});

test("recents persist command ids and counters only, never a draft or target", () => {
  const key = "sample-account";
  localStorage.setItem(key, JSON.stringify([{ id: "chat.ask", count: 1, lastAt: 1, text: "Private draft" }]));
  remember(key, "chat.ask");
  remember(key, "/t/task-a");
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual([{ id: "chat.ask", count: 2, lastAt: expect.any(Number) }]);
  expect(recentCommands("other-account")).toEqual([]);
  localStorage.removeItem(key);
});

describe("a comment's delivery is only confirmed by its receipt", () => {
  const noWait = async () => {};
  test("the receipt clears the pending request: delivered", async () => {
    let pending: string | null = "r1";
    let reads = 0;
    const ok = await awaitReceipt(() => pending, "r1", async () => { reads += 1; if (reads === 2) pending = null; }, 15, noWait);
    expect(ok).toBe(true);
    expect(reads).toBe(2);
  });
  test("no receipt (an error page, a 202 that never lands): not delivered, after a bounded wait", async () => {
    let reads = 0;
    const ok = await awaitReceipt(() => "r1", "r1", async () => { reads += 1; }, 5, noWait);
    expect(ok).toBe(false);
    expect(reads).toBe(5);
  });
  test("another request pending is not this one's receipt", async () => {
    expect(await awaitReceipt(() => "r2", "r1", async () => {}, 3, noWait)).toBe(true);
  });
});

describe("the controller's steer (a line comment) through the real send path", () => {
  const steerOnce = async (answer: (body: URLSearchParams) => Response, reads: (asked: string | null) => Response) => {
    vi.useFakeTimers();
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    let asked: string | null = null;
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.method === "POST") { const body = new URLSearchParams(String(init.body)); asked = body.get("request"); return answer(body); }
      return reads(asked);
    });
    vi.stubGlobal("fetch", fetcher);
    const probe = await workspaceProbe();
    let said: string | null | undefined;
    await act(async () => { const pending = probe.current().steer('On "a.ts":1 (run #9): Please.\n\n> x'); await vi.advanceTimersByTimeAsync(30_000); said = await pending; });
    return { said, probe };
  };
  const withReceipt = (asked: string | null, received: boolean) => { const one = fixture(); one.receipt = asked === null ? null : { request: asked, received }; return new Response(JSON.stringify(one), { headers: { etag: `"r-${asked}-${received}"` } }); };

  test("an error page is not a delivery", async () => {
    const { said } = await steerOnce(() => new Response("<html>boom</html>", { status: 500, headers: { "content-type": "text/html" } }), asked => withReceipt(asked, false));
    expect(said).toContain("isn't confirmed");
  });
  test("an answer whose receipt never says received is not a delivery", async () => {
    const { said } = await steerOnce(() => new Response(null, { status: 202 }), asked => withReceipt(asked, false));
    expect(said).toContain("isn't confirmed");
  });
  test("the exact receipt is a delivery", async () => {
    const { said, probe } = await steerOnce(() => new Response(null, { status: 202 }), asked => withReceipt(asked, true));
    expect(said).toBeNull();
    expect(probe.current().draft.pending).toBeNull();
  });
  test("the lead queue's acknowledgement is a delivery", async () => {
    const { said } = await steerOnce(body => json({ ok: true, queued: true, request: body.get("request") }), asked => withReceipt(asked, false));
    expect(said).toBeNull();
  });
  test("words in the composer are never replaced by a comment", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => tagged()));
    const probe = await workspaceProbe();
    await act(async () => { probe.current().edit("half a thought"); });
    let said: string | null | undefined;
    await act(async () => { said = await probe.current().steer('On "a.ts":1 (run #9): x\n\n> y'); });
    expect(said).toContain("Send or clear");
    expect(probe.current().draft.text).toBe("half a thought");
  });
});

test("a throwing view can retry without exposing its exception or replaying a request", async () => {
  const { rootErrors, ViewBoundary } = await import("./view-boundary.js");
  const host = document.createElement("div");
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  root = createRoot(host, rootErrors);
  let broken = true;
  function View() {
    if (broken) throw Error("private request data");
    return createElement("input", { defaultValue: "restored" });
  }
  const show = (key: number) => act(async () => root!.render(createElement(ViewBoundary, { key, children: createElement(View) })));
  const retry = () => act(async () => host.querySelector<HTMLButtonElement>('[data-act="retry"]')!.click());
  await show(1);
  expect(host.textContent).not.toContain("private request data");
  expect(errors).toHaveBeenCalled();
  expect(errors.mock.calls.flat().map(String).join(" ")).not.toContain("private request data");
  broken = false;
  await retry();
  expect(host.querySelector("input")?.value).toBe("restored");
  broken = true;
  await show(2);
  await retry();
  expect(host.querySelector("a")?.origin).toBe(location.origin);
  broken = false;
  await show(3);
  expect(host.querySelector("input")?.value).toBe("restored");
  expect(fetcher).not.toHaveBeenCalled();
});
