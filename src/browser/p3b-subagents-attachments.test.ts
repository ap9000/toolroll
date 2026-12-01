// @vitest-environment happy-dom
/**
 * Track P3b DOM & unit tests:
 * 1. Lead <KComposer> attachment upload (picker, drag-and-drop, clipboard paste),
 *    removable pills, validation (type & 10 MiB cap), and attachmentIds submission.
 * 2. Nested `file=sub` subagent helper visibility inside TaskView Activity and /agents?run=N.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { AssignmentCard } from "../assignment-presentation.js";
import type { BrowserAgentDetail, BrowserAgentsView, BrowserTaskView, BrowserWorkspace } from "../browser-workspace.js";
import { WorkspaceApp } from "./app.js";
import { lazyPartsReady } from "./lazy-views.js";
import { formatAttachmentBytes, MAX_ATTACHMENT_BYTES, validateAttachmentFile } from "./chat-attachments.js";
import { applySubagentWindow, KComposer } from "./ui/kit/index.js";
import { TaskView } from "./views/task-view.js";
import { AgentsView } from "./views/agents-view.js";

let root: Root | null = null;
let host: HTMLElement;

beforeEach(() => {
  document.body.innerHTML = "";
  sessionStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("pointer: fine") || query.includes("min-width: 1100px"),
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  }));
  host = document.createElement("div");
  document.body.append(host);
});

afterEach(async () => {
  if (root !== null) await act(async () => root!.unmount());
  root = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Lead <KComposer> attachments", () => {
  const leadWorkspace = (): BrowserWorkspace => ({
    version: 1,
    path: "/chat",
    title: "chat",
    user: "alex",
    csrf: "csrf-att",
    sensitive: false,
    refreshUrl: "/chat",
    receipt: null,
    projects: [{ name: "toolroll", path: "/repos/toolroll", href: "/projects/x", knowledgeHref: "/k" }],
    crewTruncated: false,
    crew: [],
    conversation: {
      sessionId: 7,
      user: "alex",
      version: "v1",
      messages: [],
      pendingTurnId: null,
      requestId: "a".repeat(32),
      maxChars: 2000,
      taskId: null,
      resultRunId: null,
    },
    focus: null,
    result: null,
    catchUp: null,
    controls: null,
    notices: [],
    navigation: [{ label: "Chat", href: "/chat", active: true }],
    leadName: "Ada",
  } as BrowserWorkspace);

  test("validates supported types and 10 MiB limit and formats sizes", () => {
    expect(validateAttachmentFile({ name: "shot.png", type: "image/png", size: 2048 })).toBeNull();
    expect(validateAttachmentFile({ name: "spec.pdf", type: "application/pdf", size: 5000 })).toBeNull();
    expect(validateAttachmentFile({ name: "notes.ts", type: "", size: 400 })).toBeNull();
    expect(validateAttachmentFile({ name: "empty.txt", type: "text/plain", size: 0 })).toContain("empty");
    expect(validateAttachmentFile({ name: "huge.png", type: "image/png", size: MAX_ATTACHMENT_BYTES + 1 })).toContain("10 MiB");
    expect(validateAttachmentFile({ name: "app.dmg", type: "application/octet-stream", size: 1024 })).toContain("Attach an image");
    expect(formatAttachmentBytes(512)).toBe("512 B");
    expect(formatAttachmentBytes(12_288)).toBe("12 KB");
    expect(formatAttachmentBytes(2 * 1024 * 1024)).toBe("2.0 MB");
  });

  test("uploads via POST /chat/attachments with CSRF, renders removable pills, and submits attachmentIds to Lead", async () => {
    const uploads: { csrfHeader: string | null; body: Record<string, unknown> }[] = [];
    const chatPosts: URLSearchParams[] = [];
    let uploadCount = 0;

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/chat/attachments" && init?.method === "POST") {
        uploadCount += 1;
        const headers = new Headers(init.headers);
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        uploads.push({ csrfHeader: headers.get("x-csrf-token"), body });
        return new Response(JSON.stringify({
          ok: true,
          attachment: {
            id: `att-${uploadCount}`,
            filename: body["filename"],
            mime: body["mime"],
            bytes: 128,
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url === "/chat" && init?.method === "POST") {
        const params = new URLSearchParams(String(init.body));
        chatPosts.push(params);
        return new Response(JSON.stringify({ ok: true, queued: true, request: params.get("request") }), {
          status: 202,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(null, { status: 204 });
    }));

    const initial = leadWorkspace();
    await lazyPartsReady(initial);
    root = createRoot(host);
    await act(async () => root!.render(createElement(WorkspaceApp, { initial })));

    // 1. Attach via hidden file input (two files: PNG + TS code file).
    const fileInput = document.querySelector<HTMLInputElement>('[data-composer-file-input="lead-chat"]')!;
    const png = new File([new Uint8Array([137, 80, 78, 71])], "ui.png", { type: "image/png" });
    const code = new File(["export const x = 1;"], "demo.ts", { type: "text/plain" });
    Object.defineProperty(fileInput, "files", { configurable: true, value: [png, code] });
    await act(async () => { fileInput.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => { await vi.waitFor(() => expect(document.querySelectorAll("[data-composer-attachment]")).toHaveLength(2)); });

    expect(uploads).toHaveLength(2);
    expect(uploads[0]!.csrfHeader).toBe("csrf-att");
    expect(uploads[0]!.body["filename"]).toBe("ui.png");
    expect(uploads[0]!.body["mime"]).toBe("image/png");
    expect(typeof uploads[0]!.body["dataBase64"]).toBe("string");

    // Pills appear above the textarea with filename, formatted size, and × remove button.
    const chips = [...document.querySelectorAll("[data-composer-attachment]")];
    expect(chips.map(one => one.getAttribute("data-composer-attachment"))).toEqual(["att-1", "att-2"]);
    expect(chips[0]!.textContent).toContain("ui.png");
    expect(chips[0]!.textContent).toContain("128 B");

    // 2. Remove the first attachment pill.
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-remove-attachment="att-1"]')!.click();
    });
    expect([...document.querySelectorAll("[data-composer-attachment]")].map(one => one.getAttribute("data-composer-attachment"))).toEqual(["att-2"]);

    // 3. Type a message and submit: attachmentIds carries the remaining uploaded id.
    const box = document.querySelector<HTMLTextAreaElement>("#lead-message")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Please review this file");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      document.querySelector<HTMLFormElement>("form[data-workspace-composer]")!.requestSubmit();
    });
    await act(async () => { await vi.waitFor(() => expect(chatPosts).toHaveLength(1)); });

    expect(chatPosts).toHaveLength(1);
    expect(chatPosts[0]!.get("message")).toBe("Please review this file");
    expect(chatPosts[0]!.get("attachmentIds")).toBe(JSON.stringify(["att-2"]));
    // Draft and chips clear after queued send.
    expect(document.querySelectorAll("[data-composer-attachment]")).toHaveLength(0);
  });

  test("KComposer handles drag-and-drop and clipboard image paste", async () => {
    const received: string[] = [];
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(KComposer, {
        id: "test-comp",
        label: "Message",
        value: "",
        onChange: () => {},
        onSend: () => {},
        attach: file => { received.push(`${file.name}:${file.type}`); },
      }));
    });

    const composer = host.querySelector<HTMLElement>('[data-k-composer="test-comp"]')!;
    const textarea = host.querySelector<HTMLTextAreaElement>("textarea")!;

    // Drag-and-drop a PDF file onto the composer drop zone.
    const pdf = new File(["%PDF-1.4"], "design.pdf", { type: "application/pdf" });
    const dropEvent = new Event("drop", { bubbles: true, cancelable: true }) as Event & { dataTransfer: unknown };
    dropEvent.dataTransfer = { files: [pdf], types: ["Files"] };
    await act(async () => { composer.dispatchEvent(dropEvent); });
    expect(received).toEqual(["design.pdf:application/pdf"]);

    // Clipboard paste an image into the textarea.
    const pasted = new File([new Uint8Array([1, 2, 3])], "clip.png", { type: "image/png" });
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
    pasteEvent.clipboardData = {
      items: [{ kind: "file", type: "image/png", getAsFile: () => pasted }],
      files: [pasted],
      getData: () => "",
    };
    await act(async () => { textarea.dispatchEvent(pasteEvent); });
    expect(received).toEqual(["design.pdf:application/pdf", "clip.png:image/png"]);
  });
});

describe("Nested file=sub subagent visibility in TaskView Activity and /agents?run=N", () => {
  const card: AssignmentCard = {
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

  test("applySubagentWindow folds child, step, say, done, and end records", () => {
    const map = applySubagentWindow(new Map(), {
      records: [
        { k: "child", s: 1, desc: "Explore parser" },
        { k: "step", s: 1, id: "st-1", kind: "read", target: "src/parser.ts" },
        { k: "say", s: 1, t: ["Found the tokenizer"] },
        { k: "child", s: 2, via: 1, desc: "Check edge cases" },
        { k: "end", s: 2, ok: true },
      ],
    });
    expect(map.get(1)?.open.at(-1)?.[1]).toBe("Reading src/parser.ts");
    expect(map.get(1)?.lines).toContain("Found the tokenizer");
    expect(map.get(2)?.via).toBe(1);
    expect(map.get(2)?.ended).toBe(true);
    expect(map.get(2)?.ok).toBe(true);
  });

  test("TaskView Activity panel fetches and renders nested file=sub helper tree", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.startsWith("/agents/live/run/5?file=sub")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            cursor: "c1",
            more: false,
            records: [
              { k: "child", s: 1, desc: "Audit diff parser" },
              { k: "step", s: 1, id: "c1", kind: "search", target: "parseDiff" },
              { k: "child", s: 2, via: 1, desc: "Verify tests" },
            ],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ records: [], nextOffset: 0, gen: "g", final: false, older: 0, notes: [] }),
      };
    }));

    const taskView: BrowserTaskView = {
      kind: "task",
      id: "t-sub",
      title: "Show subagents",
      project: null,
      scout: false,
      tabs: [],
      version: null,
      status: card,
      approval: null,
      lead: [],
      facts: [],
      sections: [],
      manage: [],
      cancel: null,
      tab: "activity",
      thread: [],
      work: { run: 5, live: true, agent: "Claude", transcript: "/r/5?fragment=transcript&shape=records" },
      stop: { action: "/t/t-sub/stop", run: 5 },
      steering: null,
      activity: null,
    };

    root = createRoot(host);
    await act(async () => root!.render(createElement(TaskView, { view: taskView, csrf: "csrf" })));
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });

    const subs = host.querySelector("[data-work-subagents]")!;
    expect(subs).not.toBeNull();
    expect(subs.textContent).toContain("Audit diff parser");
    expect(subs.textContent).toContain("Searching for parseDiff");
    expect(subs.querySelector('[data-work-subagent="1"] [data-work-subagent="2"]')?.textContent).toContain("Verify tests");
  });

  test("/agents?run=N renders nested file=sub helper tree inside KWorkConversation", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    class Events extends EventTarget {
      readyState = 1;
      close = vi.fn();
      constructor(readonly url: string) { super(); }
    }
    vi.stubGlobal("EventSource", Events);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.startsWith("/agents/live/run/7?file=sub")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            cursor: "c1",
            more: false,
            records: [{ k: "child", s: 1, desc: "Inspect database schema" }],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ records: [], nextOffset: 0, gen: "g", final: false, older: 0, notes: [] }),
      };
    }));

    const selected: BrowserAgentDetail = {
      runId: 7,
      taskId: "t-7",
      title: "Run 7",
      project: "toolroll",
      href: "/agents?run=7",
      group: "working",
      label: "Working",
      line: "Building",
      quiet: false,
      startedAt: "2026-10-11T11:55:00.000Z",
      endedAt: null,
      diff: null,
      agent: "Claude",
      live: true,
      question: null,
      transcript: "/r/7?fragment=transcript&shape=records",
      peek: null,
      files: [],
      filesMore: 0,
      steer: { action: "/t/t-7/steer", run: 7 },
      canAct: true,
      taskHref: "/t/t-7",
      resultHref: null,
      room: "agent:7",
      said: null,
    };
    const agentsView: BrowserAgentsView = { kind: "agents", empty: null, selected, groups: [] };

    root = createRoot(host);
    await act(async () => root!.render(createElement(AgentsView, { view: agentsView, LiveGrid: () => null })));
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });

    const subs = host.querySelector("[data-work-subagents]")!;
    expect(subs).not.toBeNull();
    expect(subs.textContent).toContain("Inspect database schema");
  });
});
