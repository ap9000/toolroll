// @vitest-environment happy-dom
/**
 * Client delta patching, strict cursor sequencing (M3), SSR-to-stream anchor continuity (H2),
 * synchronous single-snapshot multi-frame batching (H3), read-serialized buffering/replay (H4),
 * zero browser state derivation (H6), and strict task runId/room checks (M2).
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
import { isLiveDelta, type LiveDelta } from "../live-delta.js";
import { useWorkspace } from "./app.js";
import { LiveHub, type LiveEventName } from "./live.js";
import { applyLiveDelta, createLiveDeltaController } from "./live-delta.js";
import { installPrefetch, mayPrefetch, prefetch, prefetchedKeys, takePrefetched } from "./prefetch.js";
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

function makeWorkWorkspace(overrides: Partial<BrowserWorkView> = {}, wsOverrides: Partial<BrowserWorkspace> = {}): BrowserWorkspace {
  const queued = makeRow("t-1");
  const failed = makeRow("t-2", {
    status: { label: "Failed", tone: "problem", token: "failed" },
    word: { word: "Failed", tone: "failed" },
    ask: "unblock",
    chip: "Failed",
    group: "unblock",
    rank: 0,
  });
  const view: BrowserWorkView = {
    kind: "work",
    project: null,
    projectName: "All projects",
    setup: null,
    empty: null,
    needsCount: 1,
    needs: [],
    list: {
      kind: "tasks",
      layout: "list",
      layouts: { list: "/", board: "/?view=board" },
      tabs: [
        { key: "all", label: "All", count: 2, href: "/", active: true },
        { key: "needs-you", label: "Needs you", count: 1, href: "/?view=needs-you", active: false },
        { key: "queued", label: "Queued", count: 1, href: "/?view=queued", active: false },
        { key: "running", label: "Running", count: 0, href: "/?view=running", active: false },
        { key: "completed", label: "Completed", count: 0, href: "/?view=completed", active: false },
      ],
      groups: [
        { key: "unblock", label: "Unblock", count: 1 },
        { key: "rest", label: "Rest", count: 1 },
      ],
      needsYou: 1,
      rows: [failed, queued],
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
    liveRevision: "v1:1",
    receipt: null,
    projects: [],
    crew: [
      { id: "t-run-a", title: "Run A", state: "working", label: "Building", tone: "live", updatedAt: "2026-10-07T11:55:00.000Z", project: "/repo/demo", href: "/t/t-run-a", resultHref: null, action: null, activity: { what: "Started A", at: "2026-10-07T11:55:00.000Z", worker: "online" } },
      { id: "t-run-b", title: "Run B", state: "working", label: "Building", tone: "live", updatedAt: "2026-10-07T11:55:00.000Z", project: "/repo/demo", href: "/t/t-run-b", resultHref: null, action: null, activity: { what: "Started B", at: "2026-10-07T11:55:00.000Z", worker: "online" } },
    ],
    crewTruncated: false,
    conversation: null,
    focus: null,
    result: null,
    catchUp: null,
    controls: null,
    notices: [],
    navigation: [],
    needsYou: { scope: null, count: 1, saturated: false, label: "Needs you", href: "/?view=needs-you" },
    view,
    ...wsOverrides,
  };
}

function makeTaskWorkspace(extra: Partial<BrowserTaskView> = {}, wsOverrides: Partial<BrowserWorkspace> = {}): BrowserWorkspace {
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
    work: { run: 5, live: true, agent: "claude", transcript: null },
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
    liveRevision: "v1:1",
    receipt: null,
    projects: [],
    crew: [
      { id: "t-run", title: "Guard live deltas", state: "working", label: "Building", tone: "live", updatedAt: "2026-10-07T11:59:00.000Z", project: "/repo/demo", href: "/t/t-run", resultHref: null, action: null, activity: { what: "Started", at: "2026-10-07T11:59:00.000Z", worker: "online" } },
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
    ...wsOverrides,
  };
}

function makeMessage(id: number, text: string, role: "operator" | "assistant" = "assistant"): BrowserMessage {
  return {
    id,
    role,
    text,
    blocks: [{ kind: "paragraph", lines: [[{ kind: "text", text }]] }],
    createdAt: "2026-10-07T12:00:00.000Z",
    activity: null,
    cards: [],
    automatic: false,
  };
}

function makeChatWorkspace(pendingTurnId: number | null = 11, wsOverrides: Partial<BrowserWorkspace> = {}): BrowserWorkspace {
  return {
    version: 1,
    path: "/chat",
    title: "Chat",
    user: "alex",
    csrf: "csrf",
    sensitive: false,
    refreshUrl: "/chat",
    liveRevision: "v1:1",
    receipt: null,
    projects: [],
    crew: [
      { id: "t-run-a", title: "Run A", state: "working", label: "Building", tone: "live", updatedAt: "2026-10-07T11:50:00.000Z", project: "/repo/demo", href: "/t/t-run-a", resultHref: null, action: null },
    ],
    crewTruncated: false,
    conversation: {
      sessionId: 7,
      threadKey: "lead:1",
      user: "alex",
      version: "v1",
      messages: [makeMessage(1, "How is the build?", "operator")],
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
    ...wsOverrides,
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

describe("applyLiveDelta — H6 (zero browser derivation) & M2 (runId/room)", () => {
  test("H6: Work never derives Complete, Ready, Failed, Cancelled, counts, ordering, or groups — always resyncs in-scope task-state", () => {
    const ws = makeWorkWorkspace();
    for (const state of ["done", "failed", "cancelled", "running", "queued"] as const) {
      expect(applyLiveDelta(ws, {
        kind: "task-state",
        tasks: [{ taskId: "t-1", rootId: "t-1", repo: "/repo/demo", project: "demo", state, updatedAt: "2026-10-07T12:00:00.000Z" }],
      }, { room: "workspace", at: "v1:2" })).toEqual({ patched: false });
    }
    // Off-project task-state on a project-scoped Work view (with matching project-scoped needsYou and not in crew/catchUp) is a provable 0-read no-op.
    const scoped = makeWorkWorkspace(
      { project: "/repo/demo", projectName: "demo" },
      { needsYou: { scope: "/repo/demo", count: 1, saturated: false, label: "Needs you", href: "/?project=%2Frepo%2Fdemo&view=needs-you" } },
    );
    const offProject = applyLiveDelta(scoped, {
      kind: "task-state",
      tasks: [{ taskId: "t-other", rootId: "t-other", repo: "/repo/other", project: "other", state: "cancelled", updatedAt: "2026-10-07T12:00:00.000Z" }],
    }, { room: "workspace", at: "v1:2" });
    expect(offProject.patched).toBe(true);
    if (offProject.patched) {
      expect(offProject.changed).toBe(false);
      expect(offProject.workspace.liveRevision).toBe("v1:2");
    }
    // Same-project task-state on project-scoped Work still resyncs.
    expect(applyLiveDelta(scoped, {
      kind: "task-state",
      tasks: [{ taskId: "t-1", rootId: "t-1", repo: "/repo/demo", project: "demo", state: "cancelled", updatedAt: "2026-10-07T12:00:00.000Z" }],
    }, { room: "workspace", at: "v1:2" })).toEqual({ patched: false });
    // Project-scoped Work with a global `needsYou` badge (`scope: null`) also resyncs on off-project task-state.
    expect(applyLiveDelta({ ...scoped, needsYou: { count: 1, saturated: false, scope: null, label: "1 needs you", href: "/?view=needs-you" } }, {
      kind: "task-state",
      tasks: [{ taskId: "t-other", rootId: "t-other", repo: "/repo/other", project: "other", state: "cancelled", updatedAt: "2026-10-07T12:00:00.000Z" }],
    }, { room: "workspace", at: "v1:2" })).toEqual({ patched: false });
  });

  test("H6: task-state touching crew, catchUp, focus, or Chat home resyncs rather than inventing state", () => {
    const taskWs = makeTaskWorkspace();
    // Task in crew -> resync.
    expect(applyLiveDelta(taskWs, {
      kind: "task-state",
      tasks: [{ taskId: "t-run", rootId: "t-run", repo: "/repo/demo", project: "demo", state: "done", updatedAt: "2026-10-07T12:00:00.000Z" }],
    }, { room: "workspace", at: "v1:2" })).toEqual({ patched: false });

    // Off-crew, off-task already-archived task on non-truncated Result/Task is a provable no-op.
    const offTask = applyLiveDelta(taskWs, {
      kind: "task-state",
      tasks: [{ taskId: "t-unrelated", rootId: "t-unrelated", repo: "/repo/other", project: "other", state: "cancelled", archived: true, updatedAt: "2026-10-07T12:00:00.000Z" }],
    }, { room: "workspace", at: "v1:2" });
    expect(offTask.patched).toBe(true);
    if (offTask.patched) {
      expect(offTask.changed).toBe(false);
      expect(offTask.workspace.liveRevision).toBe("v1:2");
    }

    // N6: Non-archived off-crew cancellation on Task fails closed to resync (whether Crew is truncated or not, since
    // cancelling an unshown completed or truncated-list task moves it into Crew).
    expect(applyLiveDelta(taskWs, {
      kind: "task-state",
      tasks: [{ taskId: "t-unrelated", rootId: "t-unrelated", repo: "/repo/other", project: "other", state: "cancelled", updatedAt: "2026-10-07T12:00:00.000Z" }],
    }, { room: "workspace", at: "v1:2" })).toEqual({ patched: false });

    // Main Chat no longer carries dead `workspace.home` counts/catchUp -> off-crew archived task-state is a 0-read no-op,
    // while non-archived off-crew task-state and global `needsYou` still fail closed to resync.
    const chatWs = makeChatWorkspace(null);
    const chatOffCrew = applyLiveDelta(chatWs, {
      kind: "task-state",
      tasks: [{ taskId: "t-unrelated", rootId: "t-unrelated", repo: "/repo/other", project: "other", state: "cancelled", archived: true, updatedAt: "2026-10-07T12:00:00.000Z" }],
    }, { room: "workspace", at: "v1:2" });
    expect(chatOffCrew.patched).toBe(true);
    if (chatOffCrew.patched) {
      expect(chatOffCrew.changed).toBe(false);
      expect(chatOffCrew.workspace.liveRevision).toBe("v1:2");
    }
    expect(applyLiveDelta(chatWs, {
      kind: "task-state",
      tasks: [{ taskId: "t-unrelated", rootId: "t-unrelated", repo: "/repo/other", project: "other", state: "cancelled", updatedAt: "2026-10-07T12:00:00.000Z" }],
    }, { room: "workspace", at: "v1:2" })).toEqual({ patched: false });

    // N6: Task page with truncated Crew (40 of 41 tasks) MUST resync on off-crew task-state.
    const truncatedTaskWs = makeTaskWorkspace({}, { crewTruncated: true });
    expect(applyLiveDelta(truncatedTaskWs, {
      kind: "task-state",
      tasks: [{ taskId: "t-41", rootId: "t-41", repo: "/repo/demo", project: "demo", state: "cancelled", updatedAt: "2026-10-07T12:00:00.000Z" }],
    }, { room: "workspace", at: "v1:2" })).toEqual({ patched: false });

    // N6: Global `needsYou` badge (`scope: null`) or unplaced task (`repo: null`) also fails closed to resync.
    expect(applyLiveDelta(makeTaskWorkspace({}, { needsYou: { count: 2, saturated: false, scope: null, label: "2 need you", href: "/?view=needs-you" } }), {
      kind: "task-state",
      tasks: [{ taskId: "t-unrelated", rootId: "t-unrelated", repo: "/repo/other", project: "other", state: "cancelled", archived: true, updatedAt: "2026-10-07T12:00:00.000Z" }],
    }, { room: "workspace", at: "v1:2" })).toEqual({ patched: false });
    expect(applyLiveDelta(taskWs, {
      kind: "task-state",
      tasks: [{ taskId: "t-unplaced", rootId: "t-unplaced", repo: null, project: null, state: "cancelled", archived: true, updatedAt: "2026-10-07T12:00:00.000Z" }],
    }, { room: "workspace", at: "v1:2" })).toEqual({ patched: false });
  });

  test("M2: Task/Result task-now enforces exact runId, task room, non-historical version, and never overwrites live.at from workspace", () => {
    const ws = makeTaskWorkspace({ work: { run: 1, live: true, agent: "claude", transcript: null } });
    const run7Delta: LiveDelta = {
      kind: "task-now",
      taskId: "t-run",
      rootId: "t-run",
      runId: 7,
      activity: { what: "Run 7 command", at: "2026-10-07T12:00:00.000Z", worker: "online" },
    };
    // Codex M2 repro: view for run 1 MUST reject run 7's activity!
    expect(applyLiveDelta(ws, run7Delta, { room: "task:t-run", at: "fp-2", revision: "v1:2" })).toEqual({ patched: false });

    // Codex M2 repro: workspace event MUST NOT overwrite view.live.at with a workspace revision or touch view.activity!
    const run1Delta: LiveDelta = { ...run7Delta, runId: 1, activity: { what: "Workspace non-local", at: "2026-10-07T12:00:01.000Z", worker: "online" } };
    const fromWs = applyLiveDelta(ws, run1Delta, { room: "workspace", at: "v1:9", revision: "v1:9" });
    expect(fromWs.patched).toBe(true);
    if (fromWs.patched) {
      const view = fromWs.workspace.view as BrowserTaskView;
      expect(view.live?.at).toBe("fp-1");
      expect(view.activity?.what).toBe("Started");
      expect(fromWs.workspace.crew[0]!.activity?.what).toBe("Workspace non-local");
      // Crew updatedAt must stay untouched (not overwritten by activity.at).
      expect(fromWs.workspace.crew[0]!.updatedAt).toBe("2026-10-07T11:59:00.000Z");
      expect(fromWs.workspace.liveRevision).toBe("v1:9");
    }

    // Matching task:<root> room and matching runId patches view.activity and view.live.at cleanly.
    const fromTask = applyLiveDelta(ws, run1Delta, { room: "task:t-run", at: "fp-2", revision: "v1:9" });
    expect(fromTask.patched).toBe(true);
    if (fromTask.patched) {
      const view = fromTask.workspace.view as BrowserTaskView;
      expect(view.activity?.what).toBe("Workspace non-local");
      expect(view.live?.at).toBe("fp-2");
    }

    // Historical / earlier version view refuses task-now.
    const historical = makeTaskWorkspace({
      work: { run: 1, live: true, agent: "claude", transcript: null },
      historical: { label: "Earlier result", href: "/t/t-run" },
    });
    expect(applyLiveDelta(historical, run1Delta, { room: "task:t-run", at: "fp-2" })).toEqual({ patched: false });
  });

  test("patches Chat conversation strictly by messageIds, and fails closed on missing messageIds or session mismatch", () => {
    const ws = makeChatWorkspace(11);
    const reply = makeMessage(2, "All checks passed.");
    const res = applyLiveDelta(ws, {
      kind: "chat-message",
      sessionId: 7,
      threadId: 1,
      messages: [reply],
      messageIds: [1, 2],
      pendingTurnId: null,
      version: "v2",
      failure: null,
    }, { room: "chat", revision: "v1:2" });
    expect(res.patched).toBe(true);
    if (!res.patched) return;
    expect(res.workspace.conversation?.messages.map(m => m.id)).toEqual([1, 2]);
    expect(res.workspace.conversation?.pendingTurnId).toBeNull();
    expect(res.workspace.conversation?.version).toBe("v2");
    expect(res.workspace.liveRevision).toBe("v1:2");

    // Missing messageIds fails closed.
    expect(applyLiveDelta(ws, {
      kind: "chat-message",
      sessionId: 7,
      threadId: 1,
      messages: [reply],
      pendingTurnId: null,
      version: "v2",
      failure: null,
    })).toEqual({ patched: false });

    // Session mismatch fails closed.
    expect(applyLiveDelta(ws, {
      kind: "chat-message",
      sessionId: 99,
      threadId: 1,
      messages: [reply],
      messageIds: [1, 2],
      pendingTurnId: null,
      version: "v2",
      failure: null,
    })).toEqual({ patched: false });

    // Live chat-message extras validation: accept complete aside/pin/decision items and reject incomplete rows.
    const validAside = { kind: "aside", key: "aside:1", sender: { kind: "person", name: "alex" }, text: "Hold deploy", at: "2026-10-07T12:00:00.000Z", replyTo: null };
    const validPin = { kind: "pin", key: "pin:1", pinKind: "digest", sender: { kind: "lead", leadId: "tl-1", name: "Ada" }, text: "Daily digest", at: "2026-10-07T12:00:00.000Z", editedAt: "2026-10-07T12:05:00.000Z", revision: 2 };
    const validDecision = { kind: "decision", key: "anchor:1", anchorId: 1, decisionKind: "lead_ask", refId: "9", underMessageKey: "lm:2", question: "Ship now?", options: ["Ship", "Wait"], state: "open", answeredBy: null, at: "2026-10-07T12:00:00.000Z", href: null };
    const baseChatDelta: Extract<LiveDelta, { kind: "chat-message" }> = {
      kind: "chat-message", sessionId: 7, threadId: 1, messages: [reply], messageIds: [1, 2],
      pendingTurnId: null, version: "v2", failure: null,
    };
    // A landing chat names the conversation only in its key. An alias needs its current id.
    const { threadKey, ...unidentified } = ws.conversation!;
    expect(applyLiveDelta({ ...ws, conversation: unidentified }, baseChatDelta)).toEqual({ patched: false });
    for (const thread of [{ threadKey: "lead:2" }, { threadKey: "task:totals", threadId: 2 }, { threadKey: null }]) {
      const conversation = { ...ws.conversation!, ...thread };
      expect(applyLiveDelta({ ...ws, conversation }, baseChatDelta)).toEqual({ patched: false });
    }
    expect(isLiveDelta({ ...baseChatDelta, extras: [validAside, validPin, validDecision] })).toBe(true);
    const malformedExtras: unknown[] = [
      { kind: "decision", key: "anchor:1", at: "2026-10-07T12:00:00.000Z" },
      { ...validDecision, options: null },
      { ...validDecision, state: "unknown" },
      { ...validDecision, href: "https://evil.example/d/1" },
      { kind: "aside", key: "aside:1", text: "Hold deploy", at: "2026-10-07T12:00:00.000Z", replyTo: null },
      { ...validAside, sender: { kind: "bot", name: "x" } },
      { ...validAside, text: 42 },
      { kind: "pin", key: "pin:1", at: "2026-10-07T12:00:00.000Z" },
      { ...validPin, revision: 0 },
      { ...validPin, sender: { kind: "lead", leadId: null } },
    ];
    for (const bad of malformedExtras) {
      expect(isLiveDelta({ ...baseChatDelta, extras: [bad] }), JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("LiveHub strict cursor sequencing (M3), handover, and reconnect", () => {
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

  test("a sequenced change spares only reads of other task families, including revisions", async () => {
    const { hub, calls } = streamHub();
    const leave = hub.subscribe("workspace", () => {});
    const stop = installPrefetch(() => null);
    vi.spyOn(window, "location", "get").mockReturnValue(new URL("https://example.test/") as unknown as Location);
    const task = new URL("/t/t-run?tab=result", window.location.href);
    const list = new URL("/projects", task);
    const answer = () => new Response(JSON.stringify(makeTaskWorkspace()), { headers: { "content-type": "application/json" } });
    const read = vi.spyOn(globalThis, "fetch").mockImplementation(async () => answer());
    try {
      await vi.advanceTimersByTimeAsync(0);
      const change = (cursor: number, delta?: unknown) => sse("change", { room: "workspace", cursor, seq: cursor, delta });
      const other = { taskId: "other", rootId: "other" };
      const row = { ...other, state: "running", updatedAt: "2026-10-07T12:00:00Z", repo: null, project: null };
      const activity = { kind: "task-now", ...other, runId: 1, activity: { what: "Testing", at: row.updatedAt, worker: "online" } };
      const stream = calls[0]!;
      stream.write(sse("hello", { incarnation: "s1", tick: 15_000 }) + change(1));
      await vi.advanceTimersByTimeAsync(0);
      prefetch(task);
      prefetch(list);
      await vi.advanceTimersByTimeAsync(0);
      expect(prefetchedKeys()).toHaveLength(2);
      stream.write(change(2, activity));
      await vi.advanceTimersByTimeAsync(0);
      expect(prefetchedKeys()).toEqual(["/t/t-run?tab=result"]);
      stream.write(change(3, { kind: "task-state", tasks: [row, { ...row, rootId: "t-run", taskId: "revision" }] }));
      await vi.advanceTimersByTimeAsync(0);
      expect(takePrefetched(task)).toBeNull();
      prefetch(task);
      await vi.advanceTimersByTimeAsync(0);
      expect(prefetchedKeys()).toHaveLength(1);
      stream.write(change(4));
      await vi.advanceTimersByTimeAsync(0);
      expect(takePrefetched(task)).toBeNull();
      // A late response must not restore an invalidated read, even after a click took it.
      for (const [cursor, rootId] of [[5, "other"], [6, "t-run"]] as const) {
        const held = Promise.withResolvers<Response>();
        read.mockReturnValueOnce(held.promise);
        prefetch(task);
        const ahead = takePrefetched(task);
        if (!ahead || !("pending" in ahead)) throw new Error("expected a pending read");
        stream.write(change(cursor, { kind: "task-state", tasks: [{ ...row, rootId }] }));
        await vi.advanceTimersByTimeAsync(0);
        held.resolve(answer());
        expect((await ahead.pending)?.path ?? null).toBe(rootId === "other" ? "/t/t-run" : null);
        expect(prefetchedKeys()).toEqual([]);
      }
      for (const event of ["gone", "lost", "reload"]) {
        prefetch(task);
        await vi.advanceTimersByTimeAsync(0);
        expect(prefetchedKeys()).toHaveLength(1);
        window.dispatchEvent(new CustomEvent("so:live", { detail: { room: "workspace", event, data: {} } }));
        expect(prefetchedKeys()).toEqual([]);
      }
      // A hover over Changes must not read the patch before the section opens.
      expect(mayPrefetch(new URL("/t/t-run?tab=result&section=changes", task))).toBe(false);
    } finally { stop(); leave(); }
  });

  test("M3: cursor 0, absent cursor, and unanchored deltas never bypass sequencing (all rewrite to resync)", async () => {
    const { hub, calls } = streamHub();
    const heard: Array<[LiveEventName, Record<string, unknown>]> = [];
    hub.subscribe("workspace", (event, data) => heard.push([event, data]));
    await vi.advanceTimersByTimeAsync(0);

    const first = calls[0]!;
    first.write(
      sse("hello", { incarnation: "s1", tick: 15_000 })
      // Unanchored delta (before any anchor frame!) -> resync.
      + sse("change", { room: "workspace", at: "v1:2", cursor: 2, seq: 1, delta: { kind: "noop" } })
      // Invalid cursor 0 (Codex M3 repro!) -> resync.
      + sse("change", { room: "workspace", at: "v1:3", cursor: 0, seq: 2, delta: { kind: "noop" } })
      // Absent cursor on a delta -> resync.
      + sse("change", { room: "workspace", at: "v1:4", seq: 3, delta: { kind: "noop" } }),
    );
    await vi.advanceTimersByTimeAsync(0);

    expect(heard.map(([, d]) => [d["delta"], d["cursorGap"]])).toEqual([
      [{ kind: "resync" }, true],
      [{ kind: "resync" }, true],
      [{ kind: "resync" }, true],
    ]);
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
      + sse("change", { room: "workspace", at: "v1:5", cursor: 5, seq: 5, entityId: "proposed-change", delta: { kind: "noop" } }),
    );
    await vi.advanceTimersByTimeAsync(0);

    expect(heard[0]).toEqual(["change", { room: "workspace", at: "v1:1", cursor: 1, seq: 1, anchor: true }]);
    expect(heard[1]).toEqual(["change", { room: "workspace", at: "v1:2", cursor: 2, seq: 2, delta: { kind: "noop" } }]);
    expect(heard[2]).toEqual(["change", { room: "workspace", at: "v1:5", cursor: 5, seq: 5, delta: { kind: "resync" }, cursorGap: true }]);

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

describe("useWorkspace mounted React regressions (H2, H3, H4, M2, M3)", () => {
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

  test("H2: Work and Chat detect SSR-to-stream drift on opening anchor and re-read; matching anchors cost 0 reads", async () => {
    const workFresh = makeWorkWorkspace({}, { liveRevision: "v1:6" });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(workFresh), { headers: { etag: '"e6"' } }));
    vi.stubGlobal("fetch", fetcher);

    // Work rendered at v1:5, stream opens at v1:6 -> immediately triggers 1 re-read.
    const getWork = await mountWorkspace(makeWorkWorkspace({}, { liveRevision: "v1:5" }));
    await act(async () => FakeEventSource.latest!.emit("change", { room: "workspace", at: "v1:6", revision: "v1:6", cursor: 1 }));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(getWork().workspace.liveRevision).toBe("v1:6");

    // Unmount and mount Chat rendered at version "v1", stream opens with turn anchor "v2" -> immediately triggers 1 re-read.
    await act(async () => root!.unmount());
    root = createRoot(host);
    fetcher.mockReset();
    const chatFresh = makeChatWorkspace(null, {
      liveRevision: "v1:2",
      conversation: { ...makeChatWorkspace(null).conversation!, version: "v2", messages: [makeMessage(1, "Hi", "operator"), makeMessage(2, "Missed during SSR")] },
    });
    fetcher.mockResolvedValue(new Response(JSON.stringify(chatFresh), { headers: { etag: '"c2"' } }));
    const getChat = await mountWorkspace(makeChatWorkspace(null, { liveRevision: "v1:2" }));
    await act(async () => {
      FakeEventSource.latest!.emit("change", { room: "workspace", at: "v1:2", revision: "v1:2", cursor: 1 });
      FakeEventSource.latest!.emit("turn", { room: "chat", state: "idle", cursor: 1, version: "v2", sessionId: 7, threadId: 1 });
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(getChat().workspace.conversation?.messages.map(m => m.id)).toEqual([1, 2]);
  });

  test("H3: several delta frames delivered in one batch before React renders all accumulate on the synchronous snapshot", async () => {
    const fetcher = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetcher);

    // 1. Two consecutive workspace task-now deltas for crew A and crew B in ONE act() (before React re-renders).
    const getWork = await mountWorkspace(makeWorkWorkspace({}, { liveRevision: "v1:1" }));
    await act(async () => {
      FakeEventSource.latest!.emit("change", { room: "workspace", at: "v1:1", revision: "v1:1", cursor: 1 });
      FakeEventSource.latest!.emit("change", {
        room: "workspace",
        at: "v1:2",
        revision: "v1:2",
        cursor: 2,
        delta: { kind: "task-now", taskId: "t-run-a", rootId: "t-run-a", runId: 10, activity: { what: "Edited A", at: "2026-10-07T12:00:01.000Z", worker: "online" } },
      });
      FakeEventSource.latest!.emit("change", {
        room: "workspace",
        at: "v1:3",
        revision: "v1:3",
        cursor: 3,
        delta: { kind: "task-now", taskId: "t-run-b", rootId: "t-run-b", runId: 11, activity: { what: "Edited B", at: "2026-10-07T12:00:02.000Z", worker: "online" } },
      });
    });
    expect(fetcher).not.toHaveBeenCalled();
    expect(getWork().workspace.crew.find(c => c.id === "t-run-a")?.activity?.what).toBe("Edited A");
    expect(getWork().workspace.crew.find(c => c.id === "t-run-b")?.activity?.what).toBe("Edited B");
    expect(getWork().workspace.liveRevision).toBe("v1:3");

    // 2. Two consecutive chat-message deltas in ONE batch before React renders -> BOTH messages preserved.
    await act(async () => root!.unmount());
    root = createRoot(host);
    const getChat = await mountWorkspace(makeChatWorkspace(null, { liveRevision: "v1:1" }));
    await act(async () => {
      FakeEventSource.latest!.emit("change", { room: "workspace", at: "v1:1", revision: "v1:1", cursor: 1 });
      FakeEventSource.latest!.emit("turn", { room: "chat", state: "idle", cursor: 1, version: "v1", sessionId: 7, threadId: 1 });
      FakeEventSource.latest!.emit("change", {
        room: "chat",
        revision: "v1:2",
        cursor: 2,
        delta: { kind: "chat-message", sessionId: 7, threadId: 1, messages: [makeMessage(2, "First reply")], messageIds: [1, 2], pendingTurnId: null, version: "v2", failure: null },
      });
      FakeEventSource.latest!.emit("change", {
        room: "chat",
        revision: "v1:3",
        cursor: 3,
        delta: { kind: "chat-message", sessionId: 7, threadId: 1, messages: [makeMessage(3, "Second reply")], messageIds: [1, 2, 3], pendingTurnId: null, version: "v3", failure: null },
      });
    });
    expect(fetcher).not.toHaveBeenCalled();
    expect(getChat().workspace.conversation?.messages.map(m => m.id)).toEqual([1, 2, 3]);
    expect(getChat().workspace.conversation?.version).toBe("v3");
  });

  test("H4: a late older HTTP recovery response replays buffered newer deltas (or queues follow-up when unpatchable) instead of undoing them", async () => {
    // Part 1: Patchable chat-message delta (v1:12) arrives while recovery HTTP read (returning older v1:11) is in flight.
    let resolveHttp!: (response: Response) => void;
    const fetcher = vi.fn<typeof fetch>().mockImplementationOnce(() => new Promise<Response>(resolve => { resolveHttp = resolve; }));
    vi.stubGlobal("fetch", fetcher);

    const getChat = await mountWorkspace(makeChatWorkspace(null, { liveRevision: "v1:10" }));
    await act(async () => {
      FakeEventSource.latest!.emit("change", { room: "workspace", at: "v1:10", revision: "v1:10", cursor: 1 });
      FakeEventSource.latest!.emit("turn", { room: "chat", state: "idle", cursor: 1, version: "v1", sessionId: 7, threadId: 1 });
    });

    // Cursor 5 triggers recovery HTTP read (in flight).
    await act(async () => {
      FakeEventSource.latest!.emit("change", { room: "chat", revision: "v1:11", cursor: 5, delta: { kind: "resync" } });
    });
    expect(fetcher).toHaveBeenCalledTimes(1);

    // While HTTP is STILL in flight, cursor 6 delivers a newer chat-message at v1:12.
    await act(async () => {
      FakeEventSource.latest!.emit("change", {
        room: "chat",
        revision: "v1:12",
        cursor: 6,
        delta: {
          kind: "chat-message",
          sessionId: 7,
          threadId: 1,
          messages: [makeMessage(3, "Newer than HTTP read")],
          messageIds: [1, 2, 3],
          pendingTurnId: null,
          version: "v6",
          failure: null,
        },
      });
    });

    // Now the older HTTP response arrives with v1:11 (only messages [1, 2]).
    const olderHttp = makeChatWorkspace(null, {
      liveRevision: "v1:11",
      conversation: { ...makeChatWorkspace(null).conversation!, version: "v5", messages: [makeMessage(1, "How is the build?", "operator"), makeMessage(2, "From v1:11")] },
    });
    await act(async () => {
      resolveHttp(new Response(JSON.stringify(olderHttp), { headers: { etag: '"e11"', "x-toolroll-revision": "v1:11" } }));
      await vi.advanceTimersByTimeAsync(0);
    });

    // Buffered v1:12 delta was replayed onto the v1:11 HTTP snapshot: msg 3 is NOT undone, and only 1 fetch ran!
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(getChat().workspace.conversation?.messages.map(m => m.id)).toEqual([1, 2, 3]);
    expect(getChat().workspace.conversation?.version).toBe("v6");
    expect(getChat().workspace.liveRevision).toBe("v1:12");

    // Part 2: Unpatchable Work task-state delta (v1:12) arrives while recovery HTTP read (returning older v1:11) is in flight -> queues 2nd read.
    await act(async () => root!.unmount());
    root = createRoot(host);
    let resolveWork1!: (response: Response) => void;
    const workV11 = makeWorkWorkspace({}, { liveRevision: "v1:11" });
    const workV12 = makeWorkWorkspace({
      needsCount: 0,
      list: { ...makeWorkWorkspace().view as BrowserWorkView extends { list: infer L } ? L : never, rows: [makeRow("t-1", { status: { label: "Cancelled", tone: "muted", token: "cancelled" } })] },
    }, { liveRevision: "v1:12" });
    const workFetcher = vi.fn<typeof fetch>()
      .mockImplementationOnce(() => new Promise<Response>(resolve => { resolveWork1 = resolve; }))
      .mockResolvedValueOnce(new Response(JSON.stringify(workV12), { headers: { etag: '"w12"', "x-toolroll-revision": "v1:12" } }));
    vi.stubGlobal("fetch", workFetcher);

    const getWork = await mountWorkspace(makeWorkWorkspace({}, { liveRevision: "v1:10" }));
    await act(async () => FakeEventSource.latest!.emit("change", { room: "workspace", at: "v1:10", revision: "v1:10", cursor: 1 }));
    await act(async () => FakeEventSource.latest!.emit("change", { room: "workspace", at: "v1:11", revision: "v1:11", cursor: 5, delta: { kind: "resync" } }));
    expect(workFetcher).toHaveBeenCalledTimes(1);
    // While v1:11 HTTP is in flight, cursor 6 cancels t-1 at v1:12 (unpatchable on Work under H6).
    await act(async () => FakeEventSource.latest!.emit("change", {
      room: "workspace",
      at: "v1:12",
      revision: "v1:12",
      cursor: 6,
      delta: { kind: "task-state", tasks: [{ taskId: "t-1", rootId: "t-1", repo: "/repo/demo", project: "demo", state: "cancelled", updatedAt: "2026-10-07T12:00:00.000Z" }] },
    }));
    await act(async () => {
      resolveWork1(new Response(JSON.stringify(workV11), { headers: { etag: '"w11"', "x-toolroll-revision": "v1:11" } }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(workFetcher).toHaveBeenCalledTimes(2);
    expect(getWork().workspace.liveRevision).toBe("v1:12");
    expect((getWork().workspace.view as BrowserWorkView).list.rows[0]!.status.token).toBe("cancelled");

    // Part 3: Standalone live pin at v1:12 changes thread fingerprint/extras without changing leadChatVersion (`v5`).
    // If it arrives while an HTTP refresh returning rev 11 (`v5`, no pins) is in flight, replay MUST keep the pin.
    await act(async () => root!.unmount());
    root = createRoot(host);
    let resolvePinHttp!: (response: Response) => void;
    const pinFetcher = vi.fn<typeof fetch>().mockImplementationOnce(() => new Promise<Response>(resolve => { resolvePinHttp = resolve; }));
    vi.stubGlobal("fetch", pinFetcher);

    const baseChatConv = makeChatWorkspace(null).conversation!;
    const initialPinChat = makeChatWorkspace(null, {
      liveRevision: "v1:10",
      conversation: { ...baseChatConv, threadKey: "lead:1", version: "v1", older: null, extras: [] },
    });
    const getPinChat = await mountWorkspace(initialPinChat);
    await act(async () => {
      FakeEventSource.latest!.emit("change", { room: "workspace", at: "v1:10", revision: "v1:10", cursor: 1 });
      FakeEventSource.latest!.emit("turn", { room: "chat", state: "idle", cursor: 1, version: "v1", sessionId: 7, threadId: 1 });
    });

    // Cursor gap triggers HTTP refresh (in flight).
    await act(async () => {
      FakeEventSource.latest!.emit("change", { room: "chat", revision: "v1:11", cursor: 5, delta: { kind: "resync" } });
    });
    expect(pinFetcher).toHaveBeenCalledTimes(1);

    // While rev 11 HTTP refresh is in flight, a standalone pin arrives at rev 12 with the same conversation version ("v5").
    const standalonePin = {
      kind: "pin" as const,
      key: "pin:1",
      pinKind: "status" as const,
      sender: { kind: "lead" as const, leadId: null, name: "Toolroll" },
      text: "Release checks are green.",
      at: "2026-10-07T12:00:05.000Z",
      editedAt: "2026-10-07T12:00:05.000Z",
      revision: 1,
    };
    await act(async () => {
      FakeEventSource.latest!.emit("change", { room: "workspace", at: "v1:12", revision: "v1:12", cursor: 2, delta: { kind: "noop" } });
      FakeEventSource.latest!.emit("change", {
        room: "chat",
        revision: "v1:12",
        cursor: 6,
        delta: {
          kind: "chat-message",
          sessionId: 7,
          threadId: 1,
          messages: [],
          messageIds: [1, 2],
          pendingTurnId: null,
          version: "v5",
          failure: null,
          older: null,
          extras: [standalonePin],
        },
      });
    });

    // Now the older HTTP refresh settles at rev 11 with version "v5" and zero pins.
    const refreshRev11 = makeChatWorkspace(null, {
      liveRevision: "v1:11",
      conversation: {
        ...baseChatConv,
        threadKey: "lead:1",
        version: "v5",
        messages: [makeMessage(1, "How is the build?", "operator"), makeMessage(2, "From rev 11")],
        older: null,
        extras: [],
      },
    });
    await act(async () => {
      resolvePinHttp(new Response(JSON.stringify(refreshRev11), { headers: { etag: '"p11"', "x-toolroll-revision": "v1:11" } }));
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(pinFetcher).toHaveBeenCalledTimes(1);
    expect(getPinChat().workspace.liveRevision).toBe("v1:12");
    expect(getPinChat().workspace.conversation?.version).toBe("v5");
    expect(getPinChat().workspace.conversation?.extras).toEqual([standalonePin]);
  });

  test("Task patches matching task-now with 0 fetches, rejects wrong runId, and falls back to 1 fetch on resync", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(makeTaskWorkspace()), { headers: { etag: '"e2"' } }));
    vi.stubGlobal("fetch", fetcher);
    const get = await mountWorkspace(makeTaskWorkspace());

    await act(async () => FakeEventSource.latest!.emit("change", { room: "task:t-run", at: "fp-1", revision: "v1:1", cursor: 1 }));
    await act(async () => FakeEventSource.latest!.emit("change", {
      room: "task:t-run",
      at: "fp-2",
      revision: "v1:2",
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

    // Wrong runId (run 99 vs displayed run 5) -> refuses to patch and falls back to full read (M2).
    await act(async () => FakeEventSource.latest!.emit("change", {
      room: "task:t-run",
      at: "fp-3",
      revision: "v1:3",
      cursor: 3,
      delta: {
        kind: "task-now",
        taskId: "t-run",
        rootId: "t-run",
        runId: 99,
        activity: { what: "Wrong run!", at: "2026-10-07T12:00:01.000Z", worker: "online" },
      },
    }));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect((get().workspace.view as BrowserTaskView).activity?.what).not.toBe("Wrong run!");
  });

  test("Chat patches chat-message deltas with 0 fetches and deduplicates replyDone", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(makeChatWorkspace(null)), { headers: { etag: '"e2"' } }));
    vi.stubGlobal("fetch", fetcher);
    const get = await mountWorkspace(makeChatWorkspace(11));

    await act(async () => {
      FakeEventSource.latest!.emit("change", { room: "workspace", at: "v1:1", revision: "v1:1", cursor: 1 });
      FakeEventSource.latest!.emit("turn", { room: "chat", cursor: 1, version: "v1", sessionId: 7, threadId: 1, steps: [], done: false });
    });
    await act(async () => { get().replyDone(); });
    await act(async () => FakeEventSource.latest!.emit("change", {
      room: "chat",
      revision: "v1:2",
      cursor: 2,
      delta: {
        kind: "chat-message",
        sessionId: 7,
        threadId: 1,
        messages: [makeMessage(2, "Done.")],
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

  test("N2: recovery replay compares against immutable HTTP snapshot revision and preserves same-revision workspace + task-room updates in both delivery orders", async () => {
    for (const order of ["workspace-first", "task-first"] as const) {
      await act(async () => root!.unmount());
      root = createRoot(host);

      const makeResultState = (rev: string, at: string, what: string) => makeTaskWorkspace(
        {
          work: { run: 5, live: true, agent: "claude", transcript: null },
          live: { room: "task:t-run", at },
          activity: { what, at: "2026-10-07T12:00:00.000Z", worker: "online" },
        },
        {
          liveRevision: rev,
          refreshSeconds: 30,
          crew: [{
            id: "t-run",
            title: "Run task",
            state: "working",
            label: "Building",
            tone: "live",
            updatedAt: "2026-10-07T11:59:00.000Z",
            project: "/repo/demo",
            href: "/t/t-run",
            resultHref: null,
            action: null,
            activity: { what, at: "2026-10-07T12:00:00.000Z", worker: "online" },
          }],
        },
      );

      let resolveHttp!: (response: Response) => void;
      const fetcher = vi.fn<typeof fetch>().mockImplementationOnce(() => new Promise<Response>(resolve => { resolveHttp = resolve; }));
      vi.stubGlobal("fetch", fetcher);

      const get = await mountWorkspace(makeResultState("v1:1", "fp-1", "Started"));
      await act(async () => {
        FakeEventSource.latest!.emit("change", { room: "workspace", at: "v1:1", revision: "v1:1", cursor: 1 });
        FakeEventSource.latest!.emit("change", { room: "task:t-run", at: "fp-1", revision: "v1:1", cursor: 1 });
      });

      // Trigger a recovery read (HTTP response will arrive delayed at v1:2).
      await act(async () => {
        FakeEventSource.latest!.emit("change", { room: "workspace", at: "v1:2", revision: "v1:2", cursor: 2, delta: { kind: "resync" } });
      });
      expect(fetcher).toHaveBeenCalledTimes(1);

      // While HTTP v1:2 is in flight, BOTH workspace and task:t-run deliver v1:3 "Edited" deltas.
      const wsDelta = {
        room: "workspace",
        at: "v1:3",
        revision: "v1:3",
        cursor: 3,
        delta: { kind: "task-now", taskId: "t-run", rootId: "t-run", runId: 5, activity: { what: "Edited", at: "2026-10-07T12:00:00.000Z", worker: "online" } },
      };
      const taskDelta = {
        room: "task:t-run",
        at: "fp-3",
        revision: "v1:3",
        cursor: 2,
        delta: { kind: "task-now", taskId: "t-run", rootId: "t-run", runId: 5, activity: { what: "Edited", at: "2026-10-07T12:00:00.000Z", worker: "online" } },
      };
      await act(async () => {
        if (order === "workspace-first") {
          FakeEventSource.latest!.emit("change", wsDelta);
          FakeEventSource.latest!.emit("change", taskDelta);
        } else {
          FakeEventSource.latest!.emit("change", taskDelta);
          FakeEventSource.latest!.emit("change", wsDelta);
        }
      });

      // Delayed HTTP recovery response arrives with v1:2 ("Started").
      const delayedV2 = makeResultState("v1:2", "fp-2", "Started");
      await act(async () => {
        resolveHttp(new Response(JSON.stringify(delayedV2), { headers: { etag: '"r2"', "x-toolroll-revision": "v1:2" } }));
        await vi.advanceTimersByTimeAsync(0);
      });

      const expectedFresh = makeResultState("v1:3", "fp-3", "Edited");
      expect(fetcher, `${order} recovery reads`).toHaveBeenCalledTimes(1);
      expect((get().workspace.view as BrowserTaskView).activity?.what, `${order} Result activity`).toBe("Edited");
      expect(get().workspace.crew[0]?.activity?.what, `${order} Crew activity`).toBe("Edited");
      expect(get().workspace, `${order} equals fresh authorized state`).toEqual(expectedFresh);
    }
  });

  test("N3: adopting an older in-place navigation response triggers recovery instead of restoring stale activity", async () => {
    const freshFiltered = makeWorkWorkspace({}, {
      path: "/?state=failed",
      refreshUrl: "/?state=failed",
      liveRevision: "v1:2",
      crew: [
        { ...makeWorkWorkspace().crew[0]!, activity: { what: "Edited A", at: "2026-10-07T12:00:01.000Z", worker: "online" } },
        makeWorkWorkspace().crew[1]!,
      ],
    });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(JSON.stringify(freshFiltered), { headers: { etag: '"f2"', "x-toolroll-revision": "v1:2" } }),
    );
    vi.stubGlobal("fetch", fetcher);

    const get = await mountWorkspace(makeWorkWorkspace({}, { liveRevision: "v1:1" }));
    await act(async () => {
      FakeEventSource.latest!.emit("change", { room: "workspace", at: "v1:1", revision: "v1:1", cursor: 1 });
      // Activity for A arrives while navigation to `/?state=failed` is in flight.
      FakeEventSource.latest!.emit("change", {
        room: "workspace",
        at: "v1:2",
        revision: "v1:2",
        cursor: 2,
        delta: { kind: "task-now", taskId: "t-run-a", rootId: "t-run-a", runId: 10, activity: { what: "Edited A", at: "2026-10-07T12:00:01.000Z", worker: "online" } },
      });
    });
    expect(fetcher).not.toHaveBeenCalled();

    // Adopt the older v1:1 navigation response (with A's stale "Started A" activity).
    const olderNav = makeWorkWorkspace({}, { path: "/?state=failed", refreshUrl: "/?state=failed", liveRevision: "v1:1" });
    await act(async () => {
      get().adopt(olderNav, false);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(get().workspace.liveRevision).toBe("v1:2");
    expect(get().workspace.crew.find(c => c.id === "t-run-a")?.activity?.what).toBe("Edited A");

    // Subsequent update to B at v1:3 patches cleanly onto recovered v1:2 -> BOTH A and B are fresh with 0 extra reads!
    await act(async () => {
      FakeEventSource.latest!.emit("change", {
        room: "workspace",
        at: "v1:3",
        revision: "v1:3",
        cursor: 3,
        delta: { kind: "task-now", taskId: "t-run-b", rootId: "t-run-b", runId: 11, activity: { what: "Edited B", at: "2026-10-07T12:00:02.000Z", worker: "online" } },
      });
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(get().workspace.crew.find(c => c.id === "t-run-a")?.activity?.what).toBe("Edited A");
    expect(get().workspace.crew.find(c => c.id === "t-run-b")?.activity?.what).toBe("Edited B");
    expect(get().workspace.liveRevision).toBe("v1:3");

    // Adopting an up-to-date v1:3 navigation response requires 0 recovery reads.
    const freshNav = makeWorkWorkspace({}, { path: "/", refreshUrl: "/", liveRevision: "v1:3" });
    await act(async () => {
      get().adopt(freshNav, false);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  test("N7: Chat stores a narrow chat-read delta without redrawing, with 0 fetches, and rejects mismatched threadId", async () => {
    const fetcher = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetcher);
    const initialChat = makeChatWorkspace(null, {
      liveRevision: "v1:1",
      conversation: { ...makeChatWorkspace(null).conversation!, threadKey: "lead:1", readMark: null },
    });
    const get = await mountWorkspace(initialChat);
    await act(async () => {
      FakeEventSource.latest!.emit("change", { room: "workspace", at: "v1:1", revision: "v1:1", cursor: 1 });
      FakeEventSource.latest!.emit("turn", { room: "chat", state: "idle", cursor: 1, version: "v1", sessionId: 7, threadId: 1 });
      FakeEventSource.latest!.emit("change", { room: "workspace", at: "v1:2", revision: "v1:2", cursor: 2, delta: { kind: "noop" } });
      FakeEventSource.latest!.emit("change", {
        room: "chat",
        at: "read:lm:1:2026-10-07T11:55:00.000Z",
        revision: "v1:2",
        cursor: 2,
        delta: { kind: "chat-read", threadId: 1, readMark: { key: "lm:1", at: "2026-10-07T11:55:00.000Z" } },
      });
    });
    expect(fetcher).not.toHaveBeenCalled();
    // Stored, never drawn on its own: a receipt redrawing the conversation moved a reader who had scrolled up.
    const drawn = get().workspace;
    expect(drawn.conversation?.readMark).toBeNull();
    expect(drawn.conversation?.version).toBe("v1");
    // What is stored (and drawn with the next change) equals the fresh read: the mark, at the receipt's revision.
    const stored = applyLiveDelta(drawn, { kind: "chat-read", threadId: 1, readMark: { key: "lm:1", at: "2026-10-07T11:55:00.000Z" } }, { room: "chat", revision: "v1:2" });
    expect(stored).toMatchObject({ patched: true, changed: false });
    expect(stored.patched && stored.workspace.conversation?.readMark).toEqual({ key: "lm:1", at: "2026-10-07T11:55:00.000Z" });
    expect(stored.patched && stored.workspace.liveRevision).toBe("v1:2");

    // Wrong threadId fails closed to resync.
    expect(applyLiveDelta(get().workspace, { kind: "chat-read", threadId: 99, readMark: null }, { room: "chat", revision: "v1:3" }))
      .toEqual({ patched: false });
  });

  test("chat-message delta preserves joined work parts and rapid consecutive turns still refresh on replyDone", () => {
    const initial = makeChatWorkspace(10, { liveRevision: "v1:1" });
    let current = initial;
    let refreshes = 0;
    const controller = createLiveDeltaController({
      current: () => current,
      hasPendingDraft: () => false,
      commit: next => { current = next; },
      refresh: () => { refreshes += 1; },
    });
    const savedWithJoined = {
      id: 3, role: "assistant" as const, text: "Done.", createdAt: "2026-10-07T12:00:05.000Z", activity: null, cards: [],
      blocks: [{ kind: "paragraph" as const, lines: [[{ kind: "text" as const, text: "Done." }]] }],
      work: {
        v: 1 as const, ms: 4000,
        parts: [
          { kind: "work" as const, id: "w1", summary: "Read 1 task", calls: [{ id: "c1", label: "Read task", state: "succeeded" as const }] },
          { kind: "message" as const, id: "m2", message: 2, text: "Joined mid-turn" },
        ],
      },
    };
    // Turn 10 finishes with a joined message part.
    controller.onChatEvent("change", {
      room: "chat", revision: "v1:2",
      delta: { kind: "chat-message", sessionId: 7, threadId: 1, messages: [savedWithJoined], messageIds: [1, 3], pendingTurnId: null, version: "v2", failure: null },
    });
    expect(current.conversation?.messages.find(m => m.id === 3)?.work?.parts).toEqual(savedWithJoined.work.parts);

    // Immediately (< 1500ms) Turn 11 starts and finishes/stops without a settling delta yet: onReplyDone must still schedule a refresh.
    controller.onChatEvent("change", {
      room: "chat", revision: "v1:3",
      delta: { kind: "chat-message", sessionId: 7, threadId: 1, messages: [], messageIds: [1, 3], pendingTurnId: 11, version: "v3", failure: null },
    });
    controller.onReplyDone();
    vi.advanceTimersByTime(200);
    expect(refreshes).toBe(1);
  });
});
