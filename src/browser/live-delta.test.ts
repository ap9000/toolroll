// @vitest-environment happy-dom
/**
 * Client delta patching, monotonic cursor gap detection, handover delta preservation,
 * and reconnect resync fallback (browser/live.ts, live-supervisor.ts, live-delta.ts, live-task.tsx, app.tsx).
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { AssignmentCard } from "../assignment-presentation.js";
import type {
  BrowserMessage,
  BrowserTaskRow,
  BrowserTaskView,
  BrowserWorkspace,
  BrowserWorkView,
} from "../browser-workspace.js";
import type { LiveDelta } from "../live-delta.js";
import { useWorkspace } from "./app.js";
import { LiveHub, type LiveEventName } from "./live.js";
import { applyLiveDelta } from "./live-delta.js";
import { useLiveTask } from "./live-task.js";
import type { SupervisorDeps } from "./live-supervisor.js";

const NOW = Date.parse("2026-10-07T12:00:00.000Z");

const baseCard: AssignmentCard = {
  token: "assignment-working",
  tone: "live",
  label: "Building",
  status: { headline: "Building", tone: "live", sentence: "Step 1 of 2", details: [], primaryAction: null, why: [] },
  action: null,
  reasons: [],
  diagnostics: [],
  notices: null,
  attempts: [],
  lead: null,
};

function makeRow(id: string, overrides: Partial<BrowserTaskRow> = {}): BrowserTaskRow {
  return {
    id,
    title: `Task ${id}`,
    project: "demo",
    href: `/t/${id}`,
    age: "1m",
    problem: null,
    notes: [],
    status: { label: "Queued", tone: "muted", token: "queued" },
    word: { word: "Queued", tone: "" },
    ask: null,
    chip: null,
    detail: null,
    group: "rest",
    rank: 2,
    action: null,
    ...overrides,
  };
}

function makeWorkWorkspace(overrides: Partial<BrowserWorkView> = {}): BrowserWorkspace {
  const queued = makeRow("t-1");
  const failed = makeRow("t-2", {
    status: { label: "Failed", tone: "problem", token: "failed" },
    word: { word: "Failed", tone: "failed" },
    ask: "unblock",
    chip: "Failed",
    group: "unblock",
    rank: 0,
  });
  const offPageNeedRow = makeRow("t-3", {
    status: { label: "Failed", tone: "problem", token: "failed" },
    word: { word: "Failed", tone: "failed" },
    ask: "unblock",
    chip: "Failed",
    group: "unblock",
    rank: 0,
  });
  const offPageNeed = {
    id: "t-3",
    title: "Task t-3",
    project: "demo",
    href: "/t/t-3",
    age: "1m",
    state: "needs" as const,
    ask: "wrong" as const,
    reason: "Checks failed",
    line: "Checks failed",
    question: null,
    action: null,
  };
  const view: BrowserWorkView = {
    kind: "work",
    project: null,
    projectName: "All projects",
    setup: null,
    empty: null,
    needsCount: 2,
    needs: [{ key: "unblock", label: "Unblock", count: 2, rows: [offPageNeed] }],
    list: {
      kind: "tasks",
      layout: "list",
      layouts: { list: "/", board: "/?view=board" },
      tabs: [
        { key: "all", label: "All", count: 3, href: "/", active: true },
        { key: "needs-you", label: "Needs you", count: 2, href: "/?view=needs-you", active: false },
        { key: "queued", label: "Queued", count: 1, href: "/?view=queued", active: false },
        { key: "running", label: "Running", count: 0, href: "/?view=running", active: false },
        { key: "completed", label: "Completed", count: 0, href: "/?view=completed", active: false },
      ],
      groups: [
        { key: "unblock", label: "Unblock", count: 2 },
        { key: "rest", label: "Rest", count: 1 },
      ],
      needsYou: 2,
      rows: [failed, queued],
      board: [
        { key: "needs", label: "Needs you", count: 2, href: "/?view=needs-you", empty: "None", rows: [failed, offPageNeedRow] },
        { key: "queued", label: "Queued", count: 1, href: "/?view=queued", empty: "None", rows: [queued] },
        { key: "running", label: "Running", count: 0, href: "/?view=running", empty: "None", rows: [] },
        { key: "finished", label: "Finished", count: 0, href: "/?view=completed", empty: "None", rows: [] },
      ],
      projects: null,
      states: [{ label: "Any state", href: "/", active: true }, { label: "Failed", href: "/?state=failed", active: false }],
      archived: null,
      pages: { first: null, next: null },
      tools: [],
      newTask: { label: "New task", href: "/tasks/new" },
      limits: null,
      empty: null,
    },
    ...overrides,
  };
  return {
    version: 1,
    path: "/",
    title: "Work",
    user: "alex",
    csrf: "csrf",
    sensitive: false,
    refreshUrl: "/",
    receipt: null,
    projects: [],
    crew: [
      { id: "t-1", title: "Task t-1", state: "working", label: "Queued", tone: "muted", updatedAt: "2026-10-07T11:55:00.000Z", project: "/repo/demo", href: "/t/t-1", resultHref: null, action: null },
      { id: "t-2", title: "Task t-2", state: "stalled", label: "Failed", tone: "problem", updatedAt: "2026-10-07T11:55:00.000Z", project: "/repo/demo", href: "/t/t-2", resultHref: null, action: null, detail: "Checks failed" },
    ],
    crewTruncated: false,
    conversation: null,
    focus: null,
    result: null,
    catchUp: {
      brief: {
        seeAll: false,
        groups: [{ title: "Needs you", entries: [{ rootId: "t-2", title: "Task t-2", state: "failed", chipWords: "Failed", detail: null, nextAction: null }] }],
      },
      coordinatorProposals: [],
    },
    controls: null,
    notices: [],
    navigation: [],
    needsYou: { scope: null, count: 2, saturated: false, label: "Needs you", href: "/?view=needs-you" },
    view,
  };
}

function makeTaskWorkspace(extra: Partial<BrowserTaskView> = {}): BrowserWorkspace {
  const view: BrowserTaskView = {
    kind: "task",
    id: "t-run",
    title: "Guard live deltas",
    project: "/repo/demo",
    scout: false,
    tabs: [],
    version: null,
    status: baseCard,
    approval: null,
    lead: [],
    facts: [],
    sections: [],
    manage: [],
    cancel: null,
    thread: [],
    live: { room: "task:t-run", at: "fp-1" },
    activity: { what: "Started", at: "2026-10-07T11:59:00.000Z", worker: "online" },
    ...extra,
  };
  return {
    version: 1,
    path: "/t/t-run",
    title: "Task",
    user: "alex",
    csrf: "csrf",
    sensitive: false,
    refreshUrl: "/t/t-run",
    receipt: null,
    projects: [],
    crew: [
      { id: "t-run", title: "Guard live deltas", state: "working", label: "Building", tone: "live", updatedAt: "2026-10-07T11:59:00.000Z", project: "/repo/demo", href: "/t/t-run", resultHref: null, action: null },
      { id: "t-other", title: "Other task", state: "working", label: "Queued", tone: "muted", updatedAt: "2026-10-07T11:50:00.000Z", project: "/repo/demo", href: "/t/t-other", resultHref: null, action: null },
    ],
    crewTruncated: false,
    conversation: null,
    focus: null,
    result: null,
    catchUp: null,
    controls: null,
    notices: [],
    navigation: [],
    view,
  };
}

function makeChatWorkspace(pendingTurnId: number | null = 11): BrowserWorkspace {
  const msg1: BrowserMessage = {
    id: 1,
    role: "operator",
    text: "How is the build?",
    blocks: [{ kind: "paragraph", lines: [[{ kind: "text", text: "How is the build?" }]] }],
    createdAt: "2026-10-07T11:58:00.000Z",
    activity: null,
    cards: [],
    automatic: false,
  };
  return {
    version: 1,
    path: "/chat",
    title: "Chat",
    user: "alex",
    csrf: "csrf",
    sensitive: false,
    refreshUrl: "/chat",
    receipt: null,
    projects: [],
    crew: [
      { id: "t-other", title: "Other task", state: "working", label: "Queued", tone: "muted", updatedAt: "2026-10-07T11:50:00.000Z", project: "/repo/demo", href: "/t/t-other", resultHref: null, action: null },
    ],
    crewTruncated: false,
    conversation: {
      sessionId: 7,
      user: "alex",
      version: "v1",
      messages: [msg1],
      pendingTurnId,
      requestId: "a".repeat(32),
      maxChars: 2000,
      taskId: null,
      resultRunId: null,
      failure: null,
    },
    focus: null,
    result: null,
    catchUp: null,
    controls: null,
    notices: [],
    navigation: [],
  };
}

class FakeEventSource extends EventTarget {
  static latest: FakeEventSource | null = null;
  static CLOSED = 2;
  readyState = 1;
  close = vi.fn(() => { this.readyState = 2; });
  constructor(readonly url: string) { super(); FakeEventSource.latest = this; }
  emit(name: string, data: unknown) {
    this.dispatchEvent(new MessageEvent(name, { data: JSON.stringify(data) }));
  }
}

describe("applyLiveDelta", () => {
  test("patches Work rows, board, tabs, needs, crew, and catchUp without double-decrementing", () => {
    const ws = makeWorkWorkspace();
    const res = applyLiveDelta(ws, {
      kind: "task-state",
      tasks: [{ taskId: "t-2", rootId: "t-2", repo: "/repo/demo", project: "demo", state: "cancelled", updatedAt: "2026-10-07T12:00:00.000Z" }],
    });
    expect(res.patched).toBe(true);
    if (!res.patched) return;
    expect(res.changed).toBe(true);
    const view = res.workspace.view as BrowserWorkView;
    const row2 = view.list.rows.find(r => r.id === "t-2")!;
    expect(row2.status.token).toBe("cancelled");
    expect(row2.group).toBe("rest");
    expect(view.list.needsYou).toBe(1);
    expect(view.needsCount).toBe(1);
    expect(view.needs[0]!.count).toBe(1);
    expect(res.workspace.needsYou?.count).toBe(1);
    expect(view.list.tabs.find(t => t.key === "needs-you")!.count).toBe(1);
    expect(view.list.board!.find(c => c.key === "needs")!.count).toBe(1);
    expect(res.workspace.crew.find(c => c.id === "t-2")!.state).toBe("cancelled");
    expect(res.workspace.catchUp?.brief?.groups).toEqual([]);
  });

  test("falls back to resync when a task is newly created, structural, or enters an active filter", () => {
    const ws = makeWorkWorkspace();
    expect(applyLiveDelta(ws, {
      kind: "task-state",
      tasks: [{ taskId: "t-new", rootId: "t-new", repo: "/repo/demo", project: "demo", state: "queued", updatedAt: "2026-10-07T12:00:00.000Z", created: true }],
    })).toEqual({ patched: false });

    const filtered = makeWorkWorkspace();
    const list = (filtered.view as BrowserWorkView).list;
    list.states = [{ label: "Any state", href: "/", active: false }, { label: "Failed", href: "/?state=failed", active: true }];
    expect(applyLiveDelta(filtered, {
      kind: "task-state",
      tasks: [{ taskId: "t-off", rootId: "t-off", repo: "/repo/demo", project: "demo", state: "failed", updatedAt: "2026-10-07T12:00:00.000Z" }],
    })).toEqual({ patched: false });
  });

  test("patches Task/Result activity & plan on task-now, ignores unrelated task-state, resyncs own task-state", () => {
    const ws = makeTaskWorkspace();
    const nowDelta: LiveDelta = {
      kind: "task-now",
      taskId: "t-run",
      rootId: "t-run",
      runId: 5,
      activity: {
        what: "Running tests",
        at: "2026-10-07T12:00:00.000Z",
        worker: "online",
        now: {
          state: "running",
          tone: "working",
          text: "Running tests · item 2 of 2 · just now",
          lastSignalAt: "2026-10-07T12:00:00.000Z",
          helpers: { active: null },
          reason: { code: "intent", text: "Running tests", since: "2026-10-07T12:00:00.000Z" },
          plan: {
            done: 1,
            total: 2,
            index: 2,
            summary: "Plan · 1 of 2 done",
            items: [{ text: "Build", status: "done" }, { text: "Test", status: "active" }],
          },
        },
      },
    };
    const res = applyLiveDelta(ws, nowDelta, { room: "task:t-run", at: "fp-2" });
    expect(res.patched).toBe(true);
    if (!res.patched) return;
    const view = res.workspace.view as BrowserTaskView;
    expect(view.activity?.now?.plan?.summary).toBe("Plan · 1 of 2 done");
    expect(view.live?.at).toBe("fp-2");
    expect(res.workspace.crew.find(c => c.id === "t-run")?.activity?.what).toBe("Running tests");

    const unrelated = applyLiveDelta(res.workspace, {
      kind: "task-state",
      tasks: [{ taskId: "t-other", rootId: "t-other", repo: "/repo/demo", project: "demo", state: "cancelled", updatedAt: "2026-10-07T12:00:01.000Z" }],
    });
    expect(unrelated.patched).toBe(true);
    if (unrelated.patched) {
      expect(unrelated.workspace.crew.find(c => c.id === "t-other")?.state).toBe("cancelled");
    }

    expect(applyLiveDelta(res.workspace, {
      kind: "task-state",
      tasks: [{ taskId: "t-run", rootId: "t-run", repo: "/repo/demo", project: "demo", state: "done", updatedAt: "2026-10-07T12:00:02.000Z" }],
    })).toEqual({ patched: false });
  });

  test("patches Chat conversation on chat-message, ignores unrelated task-state, and resyncs on session mismatch or resync", () => {
    const ws = makeChatWorkspace(11);
    const reply: BrowserMessage = {
      id: 2,
      role: "assistant",
      text: "All checks passed.",
      blocks: [{ kind: "paragraph", lines: [[{ kind: "text", text: "All checks passed." }]] }],
      createdAt: "2026-10-07T12:00:00.000Z",
      activity: null,
      cards: [],
      automatic: false,
    };
    const res = applyLiveDelta(ws, {
      kind: "chat-message",
      sessionId: 7,
      threadId: 1,
      messages: [reply],
      messageIds: [1, 2],
      pendingTurnId: null,
      version: "v2",
      failure: null,
    });
    expect(res.patched).toBe(true);
    if (!res.patched) return;
    expect(res.workspace.conversation?.messages.map(m => m.id)).toEqual([1, 2]);
    expect(res.workspace.conversation?.pendingTurnId).toBeNull();
    expect(res.workspace.conversation?.version).toBe("v2");

    expect(applyLiveDelta(ws, {
      kind: "chat-message",
      sessionId: 99,
      threadId: 1,
      messages: [reply],
      pendingTurnId: null,
      version: "v2",
      failure: null,
    })).toEqual({ patched: false });

    expect(applyLiveDelta(ws, { kind: "resync" })).toEqual({ patched: false });
    expect(applyLiveDelta(ws, { kind: "noop" })).toEqual({ patched: true, workspace: ws, changed: false });
  });
});

describe("LiveHub cursor tracking, handover preservation, and reconnect resync", () => {
  type StreamCall = { url: string; write: (text: string) => void; fail: () => void; aborted: boolean };
  const sse = (event: string, data: Record<string, unknown> = {}) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

  function streamHub() {
    const calls: StreamCall[] = [];
    const fetch = (url: string, init: RequestInit): Promise<Response> => {
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const enc = new TextEncoder();
      const call: StreamCall = {
        url,
        aborted: false,
        write: text => { try { controller.enqueue(enc.encode(text)); } catch { /* closed */ } },
        fail: () => { try { controller.error(new TypeError("dropped")); } catch { /* closed */ } },
      };
      calls.push(call);
      init.signal?.addEventListener("abort", () => { call.aborted = true; });
      const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
      return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }));
    };
    const deps: Partial<SupervisorDeps> = { fetch, random: () => 0 };
    const hub = new LiveHub({ reader: "stream", deps });
    return { hub, calls };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test("delivers contiguous cursors, rewrites cursor gaps to resync, and emits reload on reconnect", async () => {
    const { hub, calls } = streamHub();
    const heard: Array<[LiveEventName, Record<string, unknown>]> = [];
    hub.subscribe("workspace", (event, data) => heard.push([event, data]));
    await vi.advanceTimersByTimeAsync(0);

    const first = calls[0]!;
    first.write(
      sse("hello", { incarnation: "s1", tick: 15_000 })
      + sse("change", { room: "workspace", at: "v1:1", cursor: 1, seq: 1 })
      + sse("change", { room: "workspace", at: "v1:2", cursor: 2, seq: 2, delta: { kind: "noop" } })
      + sse("change", { room: "workspace", at: "v1:5", cursor: 5, seq: 5, delta: { kind: "noop" } }),
    );
    await vi.advanceTimersByTimeAsync(0);

    expect(heard[0]).toEqual(["change", { room: "workspace", at: "v1:1", cursor: 1, seq: 1, anchor: true }]);
    expect(heard[1]).toEqual(["change", { room: "workspace", at: "v1:2", cursor: 2, seq: 2, delta: { kind: "noop" } }]);
    expect(heard[2]).toEqual(["change", { room: "workspace", at: "v1:5", cursor: 5, seq: 5, delta: { kind: "resync" }, cursorGap: true }]);

    // Drop the stream and let the supervisor reconnect: reopening emits `reload` for a full re-read.
    heard.length = 0;
    first.fail();
    await vi.advanceTimersByTimeAsync(0);
    expect(heard.map(([e]) => e)).toEqual(["retrying"]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toHaveLength(2);
    expect(heard.map(([e]) => e)).toEqual(["retrying", "reload"]);
  });

  test("preserves multiple consecutive delta frames held during handover without collapsing them", async () => {
    const { hub, calls } = streamHub();
    const heard: Array<[LiveEventName, Record<string, unknown>]> = [];
    hub.subscribe("workspace", (event, data) => heard.push([event, data]));
    await vi.advanceTimersByTimeAsync(0);

    const first = calls[0]!;
    first.write(
      sse("hello", { incarnation: "s1", tick: 15_000 })
      + sse("change", { room: "workspace", at: "v1:1", cursor: 1, seq: 1 }),
    );
    await vi.advanceTimersByTimeAsync(0);
    heard.length = 0;

    // Add a second room to trigger handover; two consecutive deltas arrive on the replacement before `synced`.
    hub.subscribe("task:t-1", () => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(2);
    const replacement = calls[1]!;
    replacement.write(
      sse("hello", { incarnation: "s1", tick: 15_000 })
      + sse("change", { room: "workspace", at: "v1:1", cursor: 1, seq: 1 })
      + sse("change", { room: "workspace", at: "v1:2", cursor: 2, seq: 2, delta: { kind: "noop" } })
      + sse("change", { room: "workspace", at: "v1:3", cursor: 3, seq: 3, delta: { kind: "noop" } })
      + sse("change", { room: "task:t-1", at: "a", cursor: 1, seq: 4 })
      + sse("synced"),
    );
    await vi.advanceTimersByTimeAsync(0);

    const wsFrames = heard.filter(([, d]) => d["room"] === "workspace");
    expect(wsFrames.map(([, d]) => [d["cursor"], (d["delta"] as LiveDelta | undefined)?.kind])).toEqual([
      [2, "noop"],
      [3, "noop"],
    ]);
  });
});

describe("useWorkspace end-to-end patching vs fallback", () => {
  let root: Root | null = null;
  let host: HTMLElement;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(NOW);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("EventSource", FakeEventSource);
    FakeEventSource.latest = null;
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    if (root !== null) await act(async () => root!.unmount());
    root = null;
    document.body.innerHTML = "";
    sessionStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function mountWorkspace(initial: BrowserWorkspace) {
    let current!: ReturnType<typeof useWorkspace>;
    function Page() {
      current = useWorkspace(initial);
      useLiveTask(current.workspace.view?.kind === "task" ? current.workspace.view.live : null);
      return null;
    }
    await act(async () => root!.render(createElement(Page)));
    return () => current;
  }

  test("Work patches task-state deltas with 0 fetches and falls back to 1 fetch on a cursor gap", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(makeWorkWorkspace()), { headers: { etag: '"e2"' } }));
    vi.stubGlobal("fetch", fetcher);
    const get = await mountWorkspace(makeWorkWorkspace());

    await act(async () => FakeEventSource.latest!.emit("change", { room: "workspace", at: "v1:1", cursor: 1 }));
    await act(async () => FakeEventSource.latest!.emit("change", {
      room: "workspace",
      at: "v1:2",
      cursor: 2,
      delta: { kind: "task-state", tasks: [{ taskId: "t-1", rootId: "t-1", repo: "/repo/demo", project: "demo", state: "cancelled", updatedAt: "2026-10-07T12:00:00.000Z" }] },
    }));
    expect(fetcher).not.toHaveBeenCalled();
    const work = get().workspace.view as BrowserWorkView;
    expect(work.list.rows.find(r => r.id === "t-1")!.status.token).toBe("cancelled");

    // Cursor jump 2 -> 4 forces a full re-read.
    await act(async () => FakeEventSource.latest!.emit("change", {
      room: "workspace",
      at: "v1:4",
      cursor: 4,
      delta: { kind: "noop" },
    }));
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  test("Task patches task-now deltas with 0 fetches and falls back to 1 fetch on resync", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(makeTaskWorkspace()), { headers: { etag: '"e2"' } }));
    vi.stubGlobal("fetch", fetcher);
    const get = await mountWorkspace(makeTaskWorkspace());

    await act(async () => FakeEventSource.latest!.emit("change", { room: "task:t-run", at: "fp-1", cursor: 1 }));
    await act(async () => FakeEventSource.latest!.emit("change", {
      room: "task:t-run",
      at: "fp-2",
      cursor: 2,
      delta: {
        kind: "task-now",
        taskId: "t-run",
        rootId: "t-run",
        runId: 5,
        activity: { what: "Ran a command", at: "2026-10-07T12:00:00.000Z", worker: "online" },
      },
    }));
    expect(fetcher).not.toHaveBeenCalled();
    const view = get().workspace.view as BrowserTaskView;
    expect(view.activity?.what).toBe("Ran a command");
    expect(view.live?.at).toBe("fp-2");

    await act(async () => FakeEventSource.latest!.emit("change", {
      room: "task:t-run",
      at: "fp-3",
      cursor: 3,
      delta: { kind: "resync" },
    }));
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  test("Chat patches chat-message deltas with 0 fetches and deduplicates replyDone", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(makeChatWorkspace(null)), { headers: { etag: '"e2"' } }));
    vi.stubGlobal("fetch", fetcher);
    const get = await mountWorkspace(makeChatWorkspace(11));

    await act(async () => FakeEventSource.latest!.emit("turn", { room: "chat", cursor: 1, steps: [], done: false }));
    await act(async () => { get().replyDone(); });
    await act(async () => FakeEventSource.latest!.emit("change", {
      room: "chat",
      cursor: 2,
      delta: {
        kind: "chat-message",
        sessionId: 7,
        threadId: 1,
        messages: [{
          id: 2,
          role: "assistant",
          text: "Done.",
          blocks: [{ kind: "paragraph", lines: [[{ kind: "text", text: "Done." }]] }],
          createdAt: "2026-10-07T12:00:00.000Z",
          activity: null,
          cards: [],
          automatic: false,
        }],
        messageIds: [1, 2],
        pendingTurnId: null,
        version: "v2",
        failure: null,
      },
    }));
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(fetcher).not.toHaveBeenCalled();
    expect(get().workspace.conversation?.messages.map(m => m.id)).toEqual([1, 2]);
    expect(get().workspace.conversation?.pendingTurnId).toBeNull();
  });
});
