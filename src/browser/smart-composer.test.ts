// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { BrowserMessage, BrowserWorkspace } from "../browser-workspace.js";
import { WorkspaceApp } from "./app.js";
import { lazyPartsReady } from "./lazy-views.js";
import {
  countPasteLines,
  formatPastedSnippetMeta,
  LONG_PASTE_MAX_CHARS,
  LONG_PASTE_MAX_LINES,
  makePastedSnippetFile,
  newestOperatorMessageId,
  shouldConvertPasteToChip,
  TAKE_BACK_WINDOW_MS,
  takeBackRemainingMs,
} from "./smart-composer.js";

const message = (
  id: number,
  role: "operator" | "assistant",
  text: string,
  createdAt: string,
  extra: Partial<BrowserMessage> = {},
): BrowserMessage => ({
  id,
  role,
  text,
  blocks: [{ kind: "paragraph", lines: [[{ kind: "text", text }]] }],
  cards: [],
  activity: null,
  createdAt,
  ...extra,
});

const conversation = (over: Partial<NonNullable<BrowserWorkspace["conversation"]>> = {}): NonNullable<BrowserWorkspace["conversation"]> => ({
  sessionId: 7,
  user: "alex",
  version: "v1",
  messages: [],
  pendingTurnId: null,
  requestId: "a".repeat(32),
  maxChars: 2000,
  taskId: null,
  resultRunId: null,
  ...over,
});

const workspace = (over: Partial<BrowserWorkspace> = {}): BrowserWorkspace => ({
  version: 1,
  path: "/chat",
  title: "chat",
  user: "alex",
  csrf: "csrf-token",
  sensitive: false,
  refreshUrl: "/chat",
  receipt: null,
  projects: [{ name: "payments-api", path: "/repos/payments-api", href: "/projects/x", knowledgeHref: "/k" }],
  crewTruncated: false,
  crew: [],
  conversation: conversation(),
  focus: null,
  result: null,
  catchUp: null,
  controls: null,
  notices: [],
  navigation: [{ label: "Chat", href: "/chat", active: true }],
  leadName: "Ada",
  ...over,
} as BrowserWorkspace);

let root: Root | null = null;
const mount = async (initial: BrowserWorkspace) => {
  await lazyPartsReady(initial);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(createElement(WorkspaceApp, { initial })));
};

describe("smart-composer pure helpers", () => {
  test("converts paste exceeding 20 lines OR 2,000 chars, and preserves normal pastes", () => {
    const twentyLines = Array.from({ length: LONG_PASTE_MAX_LINES }, (_, i) => `line ${i + 1}`).join("\n");
    const twentyOneLines = Array.from({ length: LONG_PASTE_MAX_LINES + 1 }, (_, i) => `line ${i + 1}`).join("\n");
    expect(countPasteLines(twentyLines)).toBe(20);
    expect(countPasteLines(twentyOneLines)).toBe(21);
    expect(shouldConvertPasteToChip(twentyLines)).toBe(false);
    expect(shouldConvertPasteToChip(twentyOneLines)).toBe(true);

    expect(shouldConvertPasteToChip("x".repeat(LONG_PASTE_MAX_CHARS))).toBe(false);
    expect(shouldConvertPasteToChip("x".repeat(LONG_PASTE_MAX_CHARS + 1))).toBe(true);
    expect(shouldConvertPasteToChip("")).toBe(false);

    const snippet = makePastedSnippetFile(twentyOneLines);
    expect(snippet.file.name).toBe("pasted-snippet.txt");
    expect(snippet.file.type).toBe("text/plain");
    expect(snippet.lines).toBe(21);
    expect(formatPastedSnippetMeta(21, 2048)).toBe("21 lines · 2 KB");
  });

  test("takeBackRemainingMs and newestOperatorMessageId compute 60s window accurately", () => {
    const baseMs = Date.parse("2026-12-01T12:00:00.000Z");
    const msgs = [
      { id: 1, role: "operator" },
      { id: 2, role: "assistant" },
      { id: 3, role: "operator" },
      { id: 4, role: "assistant" },
    ];
    expect(newestOperatorMessageId(msgs)).toBe(3);
    expect(takeBackRemainingMs("2026-12-01T11:59:30.000Z", baseMs)).toBe(30_000);
    expect(takeBackRemainingMs("2026-12-01T11:58:59.000Z", baseMs)).toBe(0);
    expect(TAKE_BACK_WINDOW_MS).toBe(60_000);
  });
});

describe("LeadChat smart composer UI", () => {
  let requests: { url: string; init?: RequestInit | undefined }[] = [];
  let responder: (url: string, init?: RequestInit) => Response;

  beforeEach(() => {
    document.body.innerHTML = "";
    sessionStorage.clear();
    requests = [];
    responder = () => new Response(null, { status: 204 });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, init });
      return responder(url, init);
    }));
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("pointer: fine"),
      media: query,
      addEventListener() {},
      removeEventListener() {},
    }));
  });

  afterEach(async () => {
    vi.useRealTimers();
    if (root) await act(async () => root?.unmount());
    root = null;
    vi.unstubAllGlobals();
  });

  test("pasting >20 lines auto-uploads pasted-snippet.txt and renders a removable chip with line count and size", async () => {
    const longPaste = Array.from({ length: 24 }, (_, i) => `const row_${i + 1} = "payload";`).join("\n");
    const expectedBytes = new TextEncoder().encode(longPaste).byteLength;

    responder = (url) => {
      if (url === "/chat/attachments") {
        return new Response(JSON.stringify({
          ok: true,
          attachment: { id: "a".repeat(32), filename: "pasted-snippet.txt", mime: "text/plain", bytes: expectedBytes },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(null, { status: 204 });
    };

    await mount(workspace());
    const box = document.querySelector<HTMLTextAreaElement>("#lead-message")!;
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as unknown as ClipboardEvent;
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: {
        items: [],
        files: [],
        getData: (type: string) => (type === "text/plain" ? longPaste : ""),
      },
    });

    await act(async () => { box.dispatchEvent(pasteEvent); });
    await act(async () => { await vi.waitFor(() => expect(document.querySelector(`[data-composer-attachment="${"a".repeat(32)}"]`)).not.toBeNull()); });

    expect(pasteEvent.defaultPrevented).toBe(true);
    expect(box.value).toBe("");
    const uploadReq = requests.find(r => r.url === "/chat/attachments");
    expect(uploadReq).toBeDefined();
    const chip = document.querySelector(`[data-composer-attachment="${"a".repeat(32)}"]`);
    expect(chip).not.toBeNull();
    expect(chip!.textContent).toContain("pasted-snippet.txt");
    expect(chip!.textContent).toContain("24 lines");

    // Removing the chip clears it
    await act(async () => {
      chip!.querySelector<HTMLButtonElement>(`[data-remove-attachment="${"a".repeat(32)}"]`)!.click();
    });
    expect(document.querySelector(`[data-composer-attachment="${"a".repeat(32)}"]`)).toBeNull();
  });

  test("short paste <=20 lines and <=2,000 chars is not intercepted", async () => {
    await mount(workspace());
    const box = document.querySelector<HTMLTextAreaElement>("#lead-message")!;
    const shortPaste = "line 1\nline 2\nline 3";
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as unknown as ClipboardEvent;
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: {
        items: [],
        files: [],
        getData: (type: string) => (type === "text/plain" ? shortPaste : ""),
      },
    });

    await act(async () => {
      box.dispatchEvent(pasteEvent);
    });

    expect(pasteEvent.defaultPrevented).toBe(false);
    expect(requests.find(r => r.url === "/chat/attachments")).toBeUndefined();
  });

  test("shows quiet Take back on newest user message for 60s, auto-hides at 60s, and restores text + attachments on click", async () => {
    vi.useFakeTimers();
    const t0 = new Date("2026-12-01T12:00:00.000Z");
    vi.setSystemTime(t0);

    const olderAt = new Date(t0.getTime() - 10_000).toISOString();
    const newestAt = new Date(t0.getTime() - 5_000).toISOString();
    await mount(workspace({
      conversation: conversation({
        messages: [
          message(1, "operator", "First question", olderAt),
          message(2, "assistant", "First reply", olderAt),
          message(3, "operator", "Oops wrong branch", newestAt),
        ],
      }),
    }));

    // Older operator message has NO Take back; newest operator message DOES
    expect(document.querySelector('[data-message-id="1"] [data-take-back]')).toBeNull();
    const takeBackBtn = document.querySelector<HTMLButtonElement>('[data-message-id="3"] [data-take-back]');
    expect(takeBackBtn).not.toBeNull();
    expect(takeBackBtn!.textContent).toBe("Take back");

    // Clicking Take back calls POST /chat/mate/take-back and restores text + attachment into composer
    responder = (url) => {
      if (url === "/chat/mate/take-back") {
        return new Response(JSON.stringify({
          ok: true,
          messageId: 3,
          restoredText: "Oops wrong branch",
          attachmentIds: ["b".repeat(32)],
          attachments: [{ id: "b".repeat(32), filename: "pasted-snippet.txt", mime: "text/plain", bytes: 512 }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(null, { status: 204 });
    };

    await act(async () => {
      takeBackBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const tbReq = requests.find(r => r.url === "/chat/mate/take-back");
    expect(tbReq).toBeDefined();
    expect(JSON.parse(String(tbReq!.init?.body))).toMatchObject({ csrf: "csrf-token", messageId: "3" });
    expect(document.querySelector<HTMLTextAreaElement>("#lead-message")!.value).toBe("Oops wrong branch");
    expect(document.querySelector(`[data-composer-attachment="${"b".repeat(32)}"]`)).not.toBeNull();

    // Advance past the 60s window and verify the Take back button auto-hides
    await act(async () => {
      vi.advanceTimersByTime(56_000);
    });
    expect(document.querySelector('[data-message-id="3"] [data-take-back]')).toBeNull();
  });
});
