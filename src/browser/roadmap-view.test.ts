// @vitest-environment happy-dom
/**
 * Roadmap web views (`/roadmap`, `/roadmap/:id`) — behavioral, security, and Signal-token invariants:
 * - Zero raw colors or warning tokens in `roadmap.css`; zero `dangerouslySetInnerHTML` in `roadmap-view.tsx`.
 * - `--so-needs` class (`rm-needs`) applied strictly when `card.needsYou === true`.
 * - Untrusted item/comment Markdown renders safely via AST blocks without raw HTML injection.
 * - Read-only viewers see no mutation controls.
 * - Linear keyboard events toggle Board/List, surface the floating Bulk bar, and open Peek.
 * - Stale `409` promote responses block submission and offer Reload preview with a fresh digest.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { BrowserRoadmapItemView, BrowserRoadmapView } from "../browser-workspace.js";
import { ROADMAP_KEY_EVENT, type RoadmapShortcutAction } from "../keymap.js";
import { parseRoadmapMarkdown } from "../roadmap-markdown.js";
import type { RoadmapBoardRead, RoadmapCard, RoadmapItemDetailRead } from "../roadmap-types.js";
import { RoadmapView } from "./views/roadmap-view.js";
import { RoadmapItemView } from "./views/roadmap-detail.js";
import { apiFetch, ensureRoadmapStyles } from "./views/roadmap-shared.js";
import { saveBinding, storageKey } from "./bindings.js";
import { installShortcuts } from "./shortcuts.js";
import { installKitBehavior } from "./ui/kit/behavior.js";

function sampleCard(over: Partial<RoadmapCard> = {}): RoadmapCard {
  return {
    id: "rm-1",
    boardId: "global",
    columnId: "inbox",
    position: 1000,
    title: "Tighten webhook retry backoff",
    repo: "/repos/shop",
    projectName: "shop",
    priority: 2,
    dueAt: "2026-12-20T00:00:00.000Z",
    labels: [{ k: "area", v: "api" }],
    extraLabelsCount: 0,
    parentItemId: null,
    parentTitle: null,
    schemaId: "default",
    assignee: null,
    subItemsDone: 1,
    subItemsTotal: 2,
    blockedByCount: 0,
    commentsCount: 1,
    linkedTasks: [],
    extraTasksCount: 0,
    createdVia: "console",
    contentProvenance: "person",
    actor: { person: "alex", agent: null },
    needsYou: false,
    version: 1,
    completedAt: null,
    archivedAt: null,
    createdAt: "2026-12-09T10:00:00.000Z",
    updatedAt: "2026-12-09T10:00:00.000Z",
    ...over,
  };
}

function sampleBoard(over: Partial<RoadmapBoardRead> = {}): RoadmapBoardRead {
  return {
    version: 1,
    board: {
      id: "global",
      name: "Roadmap",
      repo: null,
      agentInboxColumnId: "inbox",
      statusSync: false,
    },
    projects: [{ path: "/repos/shop", name: "shop" }],
    columns: [
      { id: "inbox", name: "Inbox", role: "inbox", position: 1000, wipLimit: null, totalCount: 1, shownCount: 1, hasMore: false, items: [sampleCard({ id: "rm-1", needsYou: false })], nextCursor: null },
      { id: "next_up", name: "Next up", role: "next_up", position: 2000, wipLimit: null, totalCount: 1, shownCount: 1, hasMore: false, items: [sampleCard({ id: "rm-2", columnId: "next_up", title: "Review release notes", needsYou: true })], nextCursor: null },
      { id: "in_progress", name: "In progress", role: "in_progress", position: 3000, wipLimit: 3, totalCount: 0, shownCount: 0, hasMore: false, items: [], nextCursor: null },
      { id: "done", name: "Done", role: "done", position: 4000, wipLimit: null, totalCount: 0, shownCount: 0, hasMore: false, items: [], nextCursor: null },
    ],
    latestSeq: 12,
    canEdit: true,
    totalCount: 2,
    shownCount: 2,
    ...over,
  };
}

function sampleDetail(over: Partial<RoadmapItemDetailRead> = {}): RoadmapItemDetailRead {
  const card = sampleCard({ id: "rm-1", contentProvenance: "agent", createdVia: "auto-review" });
  return {
    version: 1,
    columns: [
      { id: "inbox", name: "Inbox", role: "inbox", position: 1000, wipLimit: null },
      { id: "next_up", name: "Next up", role: "next_up", position: 2000, wipLimit: null },
      { id: "in_progress", name: "In progress", role: "in_progress", position: 3000, wipLimit: 3 },
      { id: "done", name: "Done", role: "done", position: 4000, wipLimit: null },
    ],
    projects: [{ path: "/repos/shop", name: "shop" }],
    item: {
      ...card,
      body: "Safe **bold** text and <script>window.__xss=1</script> plus [bad](javascript:alert(1)).",
      bodyBlocks: parseRoadmapMarkdown("Safe **bold** text and <script>window.__xss=1</script> plus [bad](javascript:alert(1))."),
      links: [],
      allLabels: card.labels,
      allLinkedTasks: [],
      fields: {},
      sourceRef: null,
      archiveReason: null,
      archivedBy: null,
    },
    subItems: [],
    deps: [],
    comments: [
      {
        id: 1,
        body: "Comment with <img src=x onerror=alert(1)>",
        blocks: parseRoadmapMarkdown("Comment with <img src=x onerror=alert(1)>"),
        actor: { person: "alex", agent: "builder" },
        contentProvenance: "agent",
        createdAt: "2026-12-09T11:00:00.000Z",
      },
    ],
    activity: [],
    canEdit: true,
    canPromote: true,
    ...over,
  };
}

let root: Root | null = null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  installKitBehavior();
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404, headers: { "content-type": "application/json" } })));
});

afterEach(() => {
  if (root) {
    act(() => { root!.unmount(); });
    root = null;
  }
  document.body.innerHTML = "";
  window.history.replaceState(null, "", "/roadmap");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mountBoard(board = sampleBoard(), layout: "board" | "list" = "board", viewer = "alex", q = "") {
  const view: BrowserRoadmapView = {
    kind: "roadmap",
    layout,
    board,
    room: "roadmap:global",
    selectedItem: null,
    viewer,
    query: { repo: null, q, archived: false },
  };
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const onBoard = vi.fn();
  await act(async () => {
    root!.render(createElement(RoadmapView, { view, csrf: "csrf-rm", onBoard }));
  });
  return onBoard;
}

async function mountItem(detail = sampleDetail(), viewer = "alex") {
  const view: BrowserRoadmapItemView = { kind: "roadmap-item", detail, room: "roadmap:global", viewer };
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(RoadmapItemView, { view, csrf: "csrf-rm" }));
  });
}

function fireKey(action: RoadmapShortcutAction) {
  window.dispatchEvent(new CustomEvent(ROADMAP_KEY_EVENT, { detail: { action } }));
}

test("roadmap stylesheet uses tokens only and views use zero dangerouslySetInnerHTML", () => {
  const css = readFileSync(join(process.cwd(), "src/browser/views/roadmap.css"), "utf8");
  expect(css).not.toMatch(/--so-warning|--so-attention|#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
  const tsx = readFileSync(join(process.cwd(), "src/browser/views/roadmap-view.tsx"), "utf8");
  expect(tsx).not.toMatch(/dangerouslySetInnerHTML\s*=/);
  const overlays = readFileSync(join(process.cwd(), "src/browser/views/roadmap-overlays.tsx"), "utf8");
  expect(overlays).not.toMatch(/dangerouslySetInnerHTML\s*=/);
  const detailTsx = readFileSync(join(process.cwd(), "src/browser/views/roadmap-detail.tsx"), "utf8");
  expect(detailTsx).not.toMatch(/dangerouslySetInnerHTML\s*=/);
});

test("needs-you accent applies only when needsYou is true and read-only viewers see no edit buttons", async () => {
  await mountBoard(sampleBoard({ canEdit: false }));
  const card1 = document.querySelector('[data-roadmap-card="rm-1"]')!;
  const card2 = document.querySelector('[data-roadmap-card="rm-2"]')!;
  expect(card1.classList.contains("rm-needs")).toBe(false);
  expect(card2.classList.contains("rm-needs")).toBe(true);
  expect(document.body.textContent).not.toContain("New item");
});

function emptyBoard() {
  return sampleBoard({ totalCount: 0, shownCount: 0,
    columns: sampleBoard().columns.map(col => ({ ...col, items: [], totalCount: 0, shownCount: 0 })) });
}

test.each(["board", "list"] as const)("empty %s opens the first item without column or search controls", async layout => {
  await mountBoard(emptyBoard(), layout);
  expect(document.querySelector('input[type="search"]')).toBeNull();
  expect(document.querySelector('[aria-label="Board actions"]')).not.toBeNull();
  const create = [...document.querySelectorAll("button")].filter(b => b.textContent === "New item");
  expect(create).toHaveLength(1);
  await act(async () => create[0]!.click());
  await vi.waitFor(() => expect(document.querySelector("[data-roadmap-create-form]")).not.toBeNull());
});

test.each(["board", "list"] as const)("no matches in %s clears filters and restores results in the same layout", async layout => {
  const board = sampleBoard({ canEdit: false });
  const request = vi.fn(async (url: string) => url.startsWith("/engine/roadmap?")
    ? Response.json(board) : new Response("{}", { status: 404 }));
  vi.stubGlobal("fetch", request);
  await mountBoard({ ...emptyBoard(), canEdit: false }, layout, "alex", "no match");
  const clear = [...document.querySelectorAll("button")].find(b => b.textContent === "Clear filters");
  expect(clear).toBeDefined();
  await act(async () => clear!.click());
  expect(document.querySelector<HTMLInputElement>('input[type="search"]')?.value).toBe("");
  expect(document.querySelector("[data-roadmap-layout]")?.getAttribute("data-roadmap-layout")).toBe(layout);
  expect(document.body.textContent).toContain(board.columns[0]!.items[0]!.title);
  expect(request.mock.calls.map(([url]) => url).filter(url => url.startsWith("/engine/roadmap?"))).toEqual(["/engine/roadmap?board=global"]);
});

test("an empty display can reveal hidden items, and a failed clear stays retryable", async () => {
  window.history.replaceState(null, "", "/roadmap?showCompleted=hide");
  const request = vi.fn(async (url: string) => url.includes("showCompleted=hide")
    ? Response.json(emptyBoard()) : Response.json({ message: "Board unavailable" }, { status: 503 }));
  vi.stubGlobal("fetch", request);
  await mountBoard(emptyBoard());
  const clear = () => [...document.querySelectorAll("button")].find(b => b.textContent === "Clear filters");
  expect(clear()).toBeDefined();
  await act(async () => clear()!.click());
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Board unavailable");
  expect(clear()).toBeDefined();
  expect(request.mock.calls.at(-1)?.[0]).toBe("/engine/roadmap?board=global");
});

test("list rows distinguish a decision from an unverified item and keep each selection separate", async () => {
  await mountBoard(sampleBoard(), "list");
  const first = document.querySelector('[data-roadmap-row="rm-1"]')!;
  const next = document.querySelector('[data-roadmap-row="rm-2"]')!;
  expect(first.textContent).not.toContain("Needs you");
  expect(next.textContent).toContain("Needs you");
  await act(async () => next.querySelector("input")!.click());
  expect(first.querySelector("input")!.checked).toBe(false);
  expect(next.querySelector("input")!.checked).toBe(true);
  expect(document.querySelector("[data-roadmap-bulk-bar]")).not.toBeNull();
});

test("untrusted Markdown in item body and comments renders safely with zero raw HTML or javascript links", async () => {
  await mountItem();
  expect(document.querySelectorAll("script, iframe, img")).toHaveLength(0);
  const anchors = [...document.querySelectorAll("a")];
  expect(anchors.some(a => (a.getAttribute("href") ?? "").toLowerCase().startsWith("javascript:"))).toBe(false);
  expect(document.body.textContent).toContain("Tighten webhook retry backoff");
  expect(document.body.textContent).toContain("Agent or external text");
});

test("opening a list item with the keyboard returns focus to its link on close", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/items/rm-1")
    ? Response.json(sampleDetail()) : new Response("{}", { status: 404 })));
  await mountBoard(sampleBoard(), "list");
  await act(async () => fireKey("move-down"));
  await act(async () => fireKey("open"));
  await vi.waitFor(() => expect(document.querySelector('[data-roadmap-detail="rm-1"]')).not.toBeNull());
  await act(async () => document.querySelector<HTMLButtonElement>('[role="dialog"] [data-k-close]')!.click());
  expect(document.activeElement?.getAttribute("href")).toBe("/roadmap/rm-1");
});

test("Linear keyboard actions switch Board to List, open Bulk bar on select, and toggle Peek card", async () => {
  await mountBoard();
  expect(document.querySelector(".rm-board")).not.toBeNull();

  await act(async () => { fireKey("toggle-layout"); });
  expect(document.querySelector(".rm-list")).not.toBeNull();

  await act(async () => { fireKey("move-down"); });
  await act(async () => { fireKey("select"); });
  const bar = document.querySelector('[aria-label="Bulk actions"]');
  expect(bar).not.toBeNull();
  expect(bar!.textContent).toContain("1 selected");

  await act(async () => { fireKey("escape"); });
  expect(document.querySelector('[aria-label="Bulk actions"]')).toBeNull();

  await act(async () => { fireKey("peek"); });
  expect(document.querySelector('[data-roadmap-peek]')?.getAttribute("aria-label")).toBe("Peek rm-1");
});

test("stale 409 promote response surfaces Reload preview and refreshes proposal digest before commit", async () => {
  const calls: Array<{ url: string; method: string; body: Record<string, unknown> | undefined }> = [];
  let previewCount = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    calls.push({ url, method, body });
    if (url.endsWith("/promote-preview")) {
      previewCount += 1;
      const digest = previewCount === 1 ? "digest-v1" : "digest-v2";
      return new Response(JSON.stringify({
        version: 1,
        itemId: "rm-1",
        itemVersion: previewCount,
        boardId: "global",
        proposalDigest: digest,
        repo: "/repos/shop",
        title: "Tighten webhook retry backoff",
        goal: "Fenced brief",
        outOfScope: null,
        touches: [],
        acceptance: [{ id: "a1", statement: "Retry backoff unit test passes", how: null, evidence: [] }],
        contentProvenance: "agent",
        createdVia: "auto-review",
        quarantined: true,
        planning: "required",
        deliverable: "branch",
        checks: "full",
        existingTaskIds: [],
        requiresAdditionalAck: false,
        allowAdditionalTask: false,
        projects: [{ path: "/repos/shop", name: "shop" }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.endsWith("/promote")) {
      if (body?.["proposalDigest"] === "digest-v1") {
        return new Response(JSON.stringify({ version: 1, ok: false, error: "stale-proposal", message: "This item changed while you were reviewing.", itemId: "rm-1", taskId: null, taskHref: null, replayed: false }), {
          status: 409,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ version: 1, ok: true, error: null, message: null, itemId: "rm-1", taskId: "task-99", taskHref: "/t/task-99", replayed: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("{}", { status: 200 });
  }));

  await mountItem();
  const openBtn = [...document.querySelectorAll("button")].find(b => b.textContent?.includes("Turn into task"))!;
  await act(async () => { openBtn.click(); });
  await vi.waitFor(() => {
    expect([...document.querySelectorAll("button")].some(b => b.textContent?.includes("Create task"))).toBe(true);
  });

  const confirmBtn = [...document.querySelectorAll("button")].find(b => b.textContent?.includes("Create task"))!;
  await act(async () => { confirmBtn.click(); });
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("changed while you were reviewing");
  });

  const reloadBtn = [...document.querySelectorAll("button")].find(b => b.textContent?.includes("Reload preview"))!;
  expect(reloadBtn).toBeDefined();

  await act(async () => { reloadBtn.click(); });
  await vi.waitFor(() => {
    expect(previewCount).toBe(2);
  });
  expect(calls.some(c => c.url.endsWith("/promote") && c.body?.["proposalDigest"] === "digest-v1")).toBe(true);
});

test("Activity shows plain column names (moved to Next up, never raw next_up) and renders typed schema fields", async () => {
  const detail = sampleDetail({
    item: {
      ...sampleDetail().item,
      schemaId: "bug@1",
      fields: { severity: "high", repro: "Click save twice" },
      retiredFieldValues: { severity: "urgent" },
    },
    activity: [
      {
        seq: 2,
        boardId: "global",
        itemId: "rm-1",
        repo: "/repos/shop",
        kind: "moved",
        actor: { person: "alex", agent: null },
        detail: { fromColumnId: "inbox", fromColumnName: "Inbox", toColumnId: "next_up", toColumnName: "Next up" },
        createdAt: "2026-12-10T10:00:00.000Z",
      },
      {
        seq: 1,
        boardId: "global",
        itemId: "rm-1",
        repo: "/repos/shop",
        kind: "moved",
        actor: { person: "alex", agent: null },
        detail: { toColumnId: "in_progress" },
        createdAt: "2026-12-09T10:00:00.000Z",
      },
    ],
  });
  await mountItem(detail);
  const text = document.body.textContent ?? "";
  expect(text).toContain("moved to Next up");
  expect(text).toContain("moved to In progress");
  expect(text).not.toContain("moved to next_up");
  expect(text).not.toContain("moved to in_progress");
  expect(text).toContain("bug@1");
  expect(text).toContain("Click save twice");
});

test("Display options popover, + Filter + AI filter preview, Saved views Revert/Save banner, and Markdown import preview flow", async () => {
  const fetchCalls: { url: string; method: string; body: Record<string, unknown> | undefined }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    fetchCalls.push({ url, method, body });
    if (url.startsWith("/engine/roadmap/views")) {
      return new Response(JSON.stringify({
        version: 1,
        boardId: "global",
        views: [
          {
            id: "v-1",
            boardId: "global",
            name: "High bugs",
            owner: null,
            shared: true,
            isDefault: false,
            spec: {
              display: {
                layout: "list",
                grouping: "priority",
                groupLabelKey: "area",
                subGrouping: "none",
                ordering: "priority",
                orderCompletedByRecency: false,
                showCompleted: "all",
                showSubItems: true,
                showEmptyGroups: false,
                properties: ["id", "status", "actor", "priority", "labels", "linked_task"],
              },
              filter: { repo: "/repos/shop", priorities: [3], schemas: ["bug@1"] },
            },
            updatedAt: "2026-12-10T10:00:00.000Z",
          },
        ],
        defaultDisplay: null,
        boards: [{ id: "global", repo: null, name: "Roadmap", itemCount: 2 }],
        schemas: [
          { id: "item@1", title: "Item", fields: [] },
          { id: "bug@1", title: "Bug", fields: [{ name: "severity", kind: "enum", required: false, values: ["low", "high"] }] },
        ],
        ingestNotice: { cappedCount: 1, failedCount: 0, latestNote: "Project cap reached." },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url === "/engine/roadmap/filter-preview") {
      return new Response(JSON.stringify({
        version: 1,
        prompt: "high priority bugs",
        explanation: "Show items priority High · type bug@1 (1 matching).",
        filter: { priorities: [3], schemas: ["bug@1"] },
        matchCount: 1,
        unrecognized: [],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url === "/engine/roadmap/import") {
      const applied = body?.["apply"] === true;
      return new Response(JSON.stringify({
        version: 1,
        boardId: "global",
        repo: "/repos/shop",
        applied,
        items: [{
          index: 1, title: "Imported audit", body: "", columnId: "next_up", columnName: "Next up",
          priority: 2, labels: [], schemaId: "item@1", valid: true, problem: null,
        }],
        validCount: 1,
        invalidCount: 0,
        createdIds: applied ? ["rm-9"] : [],
        warnings: [],
      }), { status: applied ? 201 : 200, headers: { "content-type": "application/json" } });
    }
    if (url.startsWith("/engine/roadmap?")) {
      return new Response(JSON.stringify(sampleBoard()), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ version: 1, ok: true, error: null, message: null, itemId: null, itemVersion: null, seq: 13, affected: 1, replayed: false }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }));

  const onBoard = await mountBoard();
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("High bugs");
  });
  // Ingest notice surfaces visibly
  expect(document.body.textContent).toContain("Project cap reached.");

  // 1. Open Display options popover and toggle ID property off
  const displayBtn = [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Display")!;
  expect(displayBtn).toBeDefined();
  await act(async () => { displayBtn.click(); });
  await vi.waitFor(() => {
    expect(document.querySelector("[data-roadmap-display-popover]")).not.toBeNull();
  });
  const idPropBtn = [...document.querySelectorAll<HTMLButtonElement>("[data-roadmap-display-popover] button")].find(b => b.textContent?.trim() === "ID")!;
  await act(async () => { idPropBtn.click(); });
  expect(document.querySelector('[data-roadmap-card="rm-1"] .rm-id')).toBeNull();
  const resetBtn = [...document.querySelectorAll<HTMLButtonElement>("[data-roadmap-display-popover] button")].find(b => b.textContent?.trim() === "Reset")!;
  await act(async () => { resetBtn.click(); });
  expect(document.querySelector('[data-roadmap-card="rm-1"] .rm-id')).not.toBeNull();
  const closeDisplay = document.querySelector(".k-pop [data-k-close]") as HTMLButtonElement | null;
  if (closeDisplay) await act(async () => { closeDisplay.click(); });

  // 2. Open + Filter menu and run Lead AI filter preview
  const filterBtn = [...document.querySelectorAll("button")].find(b => b.textContent?.includes("Filter"))!;
  expect(filterBtn).toBeDefined();
  await act(async () => { filterBtn.click(); });
  await vi.waitFor(() => {
    expect(document.querySelector("[data-roadmap-filter-popover]")).not.toBeNull();
  });
  const aiInput = document.querySelector("[data-roadmap-ai-filter-input]") as HTMLInputElement;
  await act(async () => {
    Reflect.set(HTMLInputElement.prototype, "value", "high priority bugs", aiInput);
    aiInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const previewBtn = [...document.querySelectorAll<HTMLButtonElement>("[data-roadmap-filter-popover] button")].find(b => b.textContent?.trim() === "Preview")!;
  await act(async () => { previewBtn.click(); });
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("1 matching");
  });
  const applyPreviewBtn = [...document.querySelectorAll<HTMLButtonElement>("[data-roadmap-filter-popover] button")].find(b => b.textContent?.trim() === "Apply preview")!;
  await act(async () => { applyPreviewBtn.click(); });
  await vi.waitFor(() => {
    expect(fetchCalls.some(c => c.url.includes("priority=3") && c.url.includes("schema=bug%401"))).toBe(true);
  });

  // 3. Select saved view "High bugs" -> change filter -> Unsaved changes banner shows Revert / Save as / Save
  const viewBtn = [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "High bugs")!;
  await act(async () => { viewBtn.click(); });
  await vi.waitFor(() => {
    expect(document.querySelector("[data-roadmap-list]")).not.toBeNull();
  });
  expect(onBoard).toHaveBeenLastCalledWith({ name: "Roadmap", project: "/repos/shop" });
  // Toggle layout to trigger unsaved changes banner
  await act(async () => { fireKey("toggle-layout"); });
  await vi.waitFor(() => {
    const banner = document.querySelector("[data-roadmap-view-dirty]");
    expect(banner).not.toBeNull();
    expect(banner!.textContent).toContain("Revert");
    expect(banner!.textContent).toContain("Save as");
    expect(banner!.textContent).toContain("Save");
  });
  const revertBtn = [...document.querySelectorAll<HTMLButtonElement>("[data-roadmap-view-dirty] button")].find(b => b.textContent?.trim() === "Revert")!;
  await act(async () => { revertBtn.click(); });
  await vi.waitFor(() => {
    expect(document.querySelector("[data-roadmap-view-dirty]")).toBeNull();
    expect(document.querySelector("[data-roadmap-list]")).not.toBeNull();
  });

  // 4. Open Board actions -> Import Markdown -> Preview -> Import
  const moreBtn = [...document.querySelectorAll("button")].find(b => b.getAttribute("aria-label") === "Board actions")!;
  await act(async () => { moreBtn.click(); });
  const importMenuItem = [...document.querySelectorAll<HTMLButtonElement>(".k-menu button")].find(b => b.textContent?.includes("Import Markdown"))!;
  await act(async () => { importMenuItem.click(); });
  await vi.waitFor(() => {
    expect(document.querySelector("[data-roadmap-import-sheet]")).not.toBeNull();
  });
  const mdArea = document.querySelector("[data-roadmap-import-sheet] textarea") as HTMLTextAreaElement;
  await act(async () => {
    Reflect.set(HTMLTextAreaElement.prototype, "value", "## Next up\n- Imported audit", mdArea);
    mdArea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const previewImportBtn = [...document.querySelectorAll<HTMLButtonElement>("[data-roadmap-import-sheet] button")].find(b => b.textContent?.includes("Preview import"))!;
  await act(async () => { previewImportBtn.click(); });
  await vi.waitFor(() => {
    expect(document.querySelector("[data-roadmap-import-preview]")?.textContent).toContain("Imported audit");
  });
  const applyImportBtn = [...document.querySelectorAll<HTMLButtonElement>("[data-roadmap-import-sheet] button")].find(b => b.textContent?.includes("Import 1 item"))!;
  await act(async () => { applyImportBtn.click(); });
  await vi.waitFor(() => {
    expect(fetchCalls.some(c => c.url === "/engine/roadmap/import" && c.body?.["apply"] === true)).toBe(true);
  });
});

test("BLOCKER 14: live version refresh preserves dirty title/body draft and exposes conflict actions", async () => {
  const d1 = sampleDetail();
  const view1: BrowserRoadmapItemView = { kind: "roadmap-item", detail: d1, room: "roadmap" };
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(RoadmapItemView, { view: view1, csrf: "csrf-rm" }));
  });

  // Start editing title & body
  const editBtn = [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Edit")!;
  await act(async () => { editBtn.click(); });
  const titleInput = document.querySelector('input[type="text"], input:not([type])') as HTMLInputElement;
  expect(titleInput).not.toBeNull();
  await act(async () => {
    Reflect.set(HTMLInputElement.prototype, "value", "My unsaved in-progress title", titleInput);
    titleInput.dispatchEvent(new Event("input", { bubbles: true }));
  });

  // Simulate SSE refresh bumping item version (e.g. another person added a comment or edited the item)
  const d2 = sampleDetail({
    item: {
      ...d1.item,
      version: 2,
      title: "Remote concurrent title",
    },
  });
  await act(async () => {
    root!.render(createElement(RoadmapItemView, { view: { kind: "roadmap-item", detail: d2, room: "roadmap" }, csrf: "csrf-rm" }));
  });

  // Must remain in edit mode, preserve the unsaved draft, and show a conflict notice
  const stillInput = document.querySelector('input[type="text"], input:not([type])') as HTMLInputElement | null;
  expect(stillInput).not.toBeNull();
  expect(stillInput!.value).toBe("My unsaved in-progress title");
  expect(document.querySelector("[data-roadmap-edit-conflict]")).not.toBeNull();
});

test("BLOCKER 15: switching items in detail sheet resets comment draft so it never posts to the next item", async () => {
  const detail1 = sampleDetail();
  const detail2 = sampleDetail({
    item: {
      ...sampleDetail().item,
      id: "rm-2",
      title: "Review release notes",
    },
  });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/engine/roadmap/items/rm-1")) {
      return new Response(JSON.stringify(detail1), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.includes("/engine/roadmap/items/rm-2")) {
      return new Response(JSON.stringify(detail2), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ version: 1, boardId: "global", views: [], defaultDisplay: null, boards: [], schemas: [], ingestNotice: null }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }));

  await mountBoard();
  const card1 = document.querySelector('[data-roadmap-card="rm-1"]') as HTMLElement;
  await act(async () => { card1.click(); });
  await vi.waitFor(() => {
    expect(document.querySelector('[data-roadmap-detail="rm-1"]')).not.toBeNull();
  });

  // Type a comment draft on rm-1
  const commentArea = document.querySelector('textarea[aria-label="Add a comment"]') as HTMLTextAreaElement;
  expect(commentArea).not.toBeNull();
  await act(async () => {
    Reflect.set(HTMLTextAreaElement.prototype, "value", "Draft meant only for rm-1", commentArea);
    commentArea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(commentArea.value).toBe("Draft meant only for rm-1");

  // Click Next item -> moves to rm-2; comment draft MUST be cleared!
  const nextBtn = document.querySelector('button[aria-label="Next item"]') as HTMLButtonElement;
  expect(nextBtn).not.toBeNull();
  await act(async () => { nextBtn.click(); });
  await vi.waitFor(() => {
    expect(document.querySelector('[data-roadmap-detail="rm-2"]')).not.toBeNull();
  });
  const commentArea2 = document.querySelector('textarea[aria-label="Add a comment"]') as HTMLTextAreaElement;
  expect(commentArea2.value).toBe("");

  // Moving within the drawer does not change where Close returns the keyboard.
  const origin = card1.querySelector<HTMLAnchorElement>("a")!;
  await act(async () => document.querySelector<HTMLButtonElement>('[role="dialog"] [data-k-close]')!.click());
  expect(document.activeElement).toBe(origin);
});

test("BLOCKER 16 & 17 (browser): Load more forwards all active filters and works even when column starts with 0 shown", async () => {
  const urls: string[] = [];
  const board = sampleBoard({
    columns: [
      { id: "inbox", name: "Inbox", role: "inbox", position: 1000, wipLimit: null, totalCount: 25, shownCount: 1, hasMore: true, items: [sampleCard({ id: "rm-1", priority: 3 })], nextCursor: "cur1" },
      { id: "next_up", name: "Next up", role: "next_up", position: 2000, wipLimit: null, totalCount: 20, shownCount: 0, hasMore: true, items: [], nextCursor: null },
      { id: "in_progress", name: "In progress", role: "in_progress", position: 3000, wipLimit: null, totalCount: 0, shownCount: 0, hasMore: false, items: [], nextCursor: null },
      { id: "done", name: "Done", role: "done", position: 4000, wipLimit: null, totalCount: 0, shownCount: 0, hasMore: false, items: [], nextCursor: null },
    ],
    totalCount: 45,
    shownCount: 1,
  });

  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    urls.push(url);
    if (url.startsWith("/engine/roadmap/column/")) {
      return new Response(JSON.stringify({
        version: 1,
        boardId: "global",
        columnId: url.includes("/next_up") ? "next_up" : "inbox",
        items: [sampleCard({ id: "rm-99", columnId: url.includes("/next_up") ? "next_up" : "inbox", priority: 3 })],
        totalCount: 25,
        hasMore: false,
        nextCursor: null,
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.startsWith("/engine/roadmap/views")) {
      return new Response(JSON.stringify({ version: 1, boardId: "global", views: [], defaultDisplay: null, boards: [], schemas: [], ingestNotice: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify(board), { status: 200, headers: { "content-type": "application/json" } });
  }));

  const view: BrowserRoadmapView = {
    kind: "roadmap",
    layout: "board",
    board,
    room: "roadmap",
    selectedItem: null,
    query: { repo: "/repos/shop", q: "webhook", archived: true },
  };
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(RoadmapView, { view, csrf: "csrf-rm" }));
  });

  // Click Load more in Inbox -> must include q=webhook, project=/repos/shop, archived=1, cursor=cur1
  const inboxLoadMore = document.querySelector('.rm-col[data-column-id="inbox"] button:not([aria-label])') as HTMLButtonElement;
  expect(inboxLoadMore?.textContent).toContain("Load more");
  await act(async () => { inboxLoadMore.click(); });
  await vi.waitFor(() => {
    expect(urls.some(u => u.includes("/engine/roadmap/column/inbox?"))).toBe(true);
  });
  const inboxCall = urls.find(u => u.includes("/engine/roadmap/column/inbox?"))!;
  expect(inboxCall).toContain("q=webhook");
  expect(inboxCall).toContain("archived=1");
  expect(inboxCall).toContain("cursor=cur1");

  // Column with shownCount=0, hasMore=true, nextCursor=null MUST still render Load more and load without cursor
  const nextUpLoadMore = [...document.querySelectorAll<HTMLButtonElement>('.rm-col[data-column-id="next_up"] button')].find(b => b.textContent?.includes("Load more"));
  expect(nextUpLoadMore).toBeDefined();
  await act(async () => { nextUpLoadMore!.click(); });
  await vi.waitFor(() => {
    expect(urls.some(u => u.includes("/engine/roadmap/column/next_up?"))).toBe(true);
  });
});

test("lazy Roadmap shortcut delegate handles Roadmap keydown events and ? help overlay when on /roadmap", () => {
  const prevPath = window.location.pathname;
  window.history.replaceState(null, "", "/roadmap");
  const stop = installShortcuts("alex");
  const actions: RoadmapShortcutAction[] = [];
  const onKey = (event: Event) => {
    actions.push((event as CustomEvent<{ action: RoadmapShortcutAction }>).detail.action);
  };
  window.addEventListener(ROADMAP_KEY_EVENT, onKey);
  try {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
    for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
      for (const key of ["d", "b"]) {
        const event = new KeyboardEvent("keydown", { key, ...modifier, cancelable: true });
        document.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(false);
      }
    }
    expect(saveBinding("alex", "g j", "g v")).toBeNull();
    const drawer = vi.fn();
    window.addEventListener("so:terminals", drawer);
    try {
      for (const key of ["g", "j"]) document.dispatchEvent(new KeyboardEvent("keydown", { key }));
      expect(drawer).not.toHaveBeenCalled();
      for (const key of ["g", "v"]) document.dispatchEvent(new KeyboardEvent("keydown", { key }));
      expect(drawer).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("so:terminals", drawer);
      localStorage.removeItem(storageKey("alex"));
    }
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "g", bubbles: true }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "i", bubbles: true }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "m", bubbles: true }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "x", bubbles: true }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "?", bubbles: true }));
    expect(actions).toEqual(["move-down", "go-inbox", "dep-blocks"]);
    const help = document.querySelector<HTMLElement>(".kbd-help");
    expect(help?.hidden).toBe(false);
    expect(help?.textContent).toContain("Roadmap keyboard shortcuts");
  } finally {
    window.removeEventListener(ROADMAP_KEY_EVENT, onKey);
    stop();
    window.history.replaceState(null, "", prevPath || "/");
  }
});

test("the installed window keeps Roadmap’s layout command", () => {
  window.history.replaceState(null, "", "/roadmap");
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(display-mode: standalone)" }));
  const stop = installShortcuts();
  const action = vi.fn();
  window.addEventListener(ROADMAP_KEY_EVENT, action);
  try {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "b", metaKey: true }));
    expect(action.mock.calls[0]?.[0].detail.action).toBe("toggle-layout");
  } finally {
    window.removeEventListener(ROADMAP_KEY_EVENT, action);
    stop();
  }
});

test("ensureRoadmapStyles does not block hydration when a server-linked stylesheet already failed before the helper runs", async () => {
  const href = "/assets/chunk-roadmap.test-early-error.css";
  const g = globalThis as { __SO_ROADMAP_CSS__?: string };
  const prevHref = g.__SO_ROADMAP_CSS__;
  const happySettings = (window as {
    happyDOM?: {
      settings?: {
        disableCSSFileLoading?: boolean | undefined;
        fetch?: { interceptor?: { beforeAsyncRequest?: (ctx: { request: { url: string } }) => Promise<Response | undefined> | Response | undefined } | null };
      };
    };
  }).happyDOM?.settings;
  const prevDisableCss = happySettings?.disableCSSFileLoading;
  const prevInterceptor = happySettings?.fetch?.interceptor;
  let cssMode: "fail" | "ok" | "hang" = "fail";
  let cssRequests = 0;
  const hangRef: { release: (() => void) | null } = { release: null };
  if (happySettings?.fetch) {
    happySettings.disableCSSFileLoading = false;
    happySettings.fetch.interceptor = {
      beforeAsyncRequest: async ({ request }) => {
        if (!request.url.includes(href)) return undefined;
        cssRequests += 1;
        if (cssMode === "ok") return new window.Response(".rm-board { display: flex; }", { status: 200, headers: { "content-type": "text/css" } }) as unknown as Response;
        if (cssMode === "fail") return new window.Response("missing", { status: 404 }) as unknown as Response;
        return await new Promise<Response>(resolve => {
          hangRef.release = () => resolve(new window.Response("missing", { status: 404 }) as unknown as Response);
        });
      },
    };
  }
  const consoleErrSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  g.__SO_ROADMAP_CSS__ = href;
  const cleanupLinks = () => {
    for (const el of document.head.querySelectorAll(`link[rel="stylesheet"][href="${href}"]`)) el.remove();
  };
  try {
    cleanupLinks();

    // 1. Server-linked stylesheet fails BEFORE ensureRoadmapStyles() executes (its error event already passed; sheet === null).
    cssMode = "fail";
    const broken = document.createElement("link");
    broken.rel = "stylesheet";
    broken.setAttribute("href", href);
    const earlyFailed = new Promise<void>(resolve => broken.addEventListener("error", () => resolve(), { once: true }));
    document.head.append(broken);
    await earlyFailed;
    expect(broken.sheet).toBeNull();
    expect(cssRequests).toBe(1);

    // Now the helper runs after the error event has already fired.
    // Even if the retry recovers, hydration must not wait on the dead link's already-missed error event.
    cssMode = "ok";
    let settled = false;
    const ready = ensureRoadmapStyles().then(() => { settled = true; });
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(settled).toBe(true);
    await ready;

    // Stale failed link is replaced with a fresh retry link that actually loads and populates `.sheet`.
    const retried = await vi.waitFor(() => {
      const links = Array.from(document.head.querySelectorAll<HTMLLinkElement>(`link[rel="stylesheet"][href="${href}"]`));
      expect(links).toHaveLength(1);
      expect(links[0]).not.toBe(broken);
      expect(links[0]!.sheet).not.toBeNull();
      return links[0]!;
    });
    expect(cssRequests).toBe(2);

    // Calling again once loaded is a no-op and keeps the exact link.
    await ensureRoadmapStyles();
    expect(document.head.querySelector(`link[rel="stylesheet"][href="${href}"]`)).toBe(retried);
    expect(cssRequests).toBe(2);

    // 2. When the background retry ALSO fails, it removes itself cleanly so a later navigation can retry again.
    cleanupLinks();
    cssMode = "fail";
    const broken2 = document.createElement("link");
    broken2.rel = "stylesheet";
    broken2.setAttribute("href", href);
    const earlyFailed2 = new Promise<void>(resolve => broken2.addEventListener("error", () => resolve(), { once: true }));
    document.head.append(broken2);
    await earlyFailed2;
    await ensureRoadmapStyles();
    await vi.waitFor(() => {
      expect(document.head.querySelector(`link[rel="stylesheet"][href="${href}"]`)).toBeNull();
    });

    // 3. Missing stylesheet (e.g. client-side navigation): attaches a link and settles once loaded.
    cssMode = "ok";
    await ensureRoadmapStyles();
    const added = document.head.querySelector<HTMLLinkElement>(`link[rel="stylesheet"][href="${href}"]`);
    expect(added).not.toBeNull();
    expect(added!.sheet).not.toBeNull();

    // 4. Missing stylesheet whose fetch stalls still settles via bounded timeout without blocking hydration.
    cleanupLinks();
    cssMode = "hang";
    vi.useFakeTimers();
    try {
      let stalledSettled = false;
      const stalled = ensureRoadmapStyles().then(() => { stalledSettled = true; });
      await vi.advanceTimersByTimeAsync(2_000);
      await stalled;
      expect(stalledSettled).toBe(true);
    } finally {
      vi.useRealTimers();
      hangRef.release?.();
      hangRef.release = null;
    }
  } finally {
    hangRef.release?.();
    cleanupLinks();
    consoleErrSpy.mockRestore();
    if (happySettings) {
      if (prevDisableCss !== undefined) happySettings.disableCSSFileLoading = prevDisableCss;
      if (happySettings.fetch) happySettings.fetch.interceptor = prevInterceptor ?? null;
    }
    if (prevHref === undefined) delete g.__SO_ROADMAP_CSS__;
    else g.__SO_ROADMAP_CSS__ = prevHref;
  }
});

test("server-grouped board switches grouping via API and Load more paginates via /engine/roadmap/column/_group", async () => {
  const urls: string[] = [];
  const prioBoard = sampleBoard({
    columns: sampleBoard().columns.map(c => ({ ...c, items: [], shownCount: 0, hasMore: false, nextCursor: null })),
    groups: [
      {
        id: "3",
        name: "High",
        role: null,
        wipLimit: null,
        isColumn: false,
        totalCount: 3,
        shownCount: 1,
        hasMore: true,
        nextCursor: "cur-high-1",
        items: [sampleCard({ id: "rm-1", priority: 3 })],
      },
      {
        id: "1",
        name: "Low",
        role: null,
        wipLimit: null,
        isColumn: false,
        totalCount: 1,
        shownCount: 1,
        hasMore: false,
        nextCursor: null,
        items: [sampleCard({ id: "rm-2", priority: 1, title: "Low item" })],
      },
    ],
    totalCount: 4,
    shownCount: 2,
  });

  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    urls.push(url);
    if (url.startsWith("/engine/roadmap/views")) {
      return new Response(JSON.stringify({ version: 1, boardId: "global", views: [], defaultDisplay: null, boards: [], schemas: [], ingestNotice: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.startsWith("/engine/roadmap/column/_group")) {
      return new Response(JSON.stringify({
        version: 1,
        boardId: "global",
        columnId: "3",
        items: [sampleCard({ id: "rm-3", priority: 3, title: "High page 2" })],
        totalCount: 3,
        hasMore: false,
        nextCursor: null,
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.startsWith("/engine/roadmap?")) {
      return new Response(JSON.stringify(prioBoard), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }));

  await mountBoard();
  const displayBtn = [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Display")!;
  await act(async () => { displayBtn.click(); });
  await vi.waitFor(() => {
    expect(document.querySelector('select[aria-label="Grouping"]')).not.toBeNull();
  });
  const groupingSel = document.querySelector('select[aria-label="Grouping"]') as HTMLSelectElement;
  await act(async () => {
    groupingSel.value = "priority";
    groupingSel.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await vi.waitFor(() => {
    expect(urls.some(u => u.includes("/engine/roadmap?") && u.includes("groupBy=priority"))).toBe(true);
    expect(document.querySelector('[data-column-id="3"]')).not.toBeNull();
  });

  const loadMoreBtn = [...document.querySelectorAll<HTMLButtonElement>('[data-column-id="3"] button')].find(b => b.textContent?.includes("Load more"))!;
  expect(loadMoreBtn).toBeDefined();
  await act(async () => { loadMoreBtn.click(); });
  await vi.waitFor(() => {
    expect(urls.some(u => u.includes("/engine/roadmap/column/_group?") && u.includes("groupBy=priority") && u.includes("groupKey=3") && u.includes("cursor=cur-high-1"))).toBe(true);
    expect(document.querySelector('[data-roadmap-card="rm-3"]')).not.toBeNull();
  });
});

test("Shift+F clears only the last filter, Opt+Shift+F clears all, and every item/navigation shortcut acts directly", async () => {
  const calls: Array<{ url: string; method: string; body: Record<string, unknown> | undefined }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    calls.push({ url, method, body });
    if (url.startsWith("/engine/roadmap/views")) {
      return new Response(JSON.stringify({ version: 1, boardId: "global", views: [], defaultDisplay: null, boards: [], schemas: [], ingestNotice: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.startsWith("/engine/roadmap?")) {
      return new Response(JSON.stringify(sampleBoard()), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ version: 1, ok: true, error: null, message: null, itemId: "rm-1", itemVersion: 2, seq: 15, affected: 1, replayed: false }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }));

  await mountBoard();

  // 1. Apply two filters sequentially, verify Shift+F pops ONLY the second filter and Opt+Shift+F clears all.
  const filterBtn = [...document.querySelectorAll("button")].find(b => b.textContent?.includes("Filter"))!;
  await act(async () => { filterBtn.click(); });
  await vi.waitFor(() => { expect(document.querySelector("[data-roadmap-filter-popover]")).not.toBeNull(); });
  const prioSel = document.querySelector('select[aria-label="Filter priority"]') as HTMLSelectElement;
  await act(async () => {
    prioSel.value = "3";
    prioSel.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const blockedSel = document.querySelector('select[aria-label="Filter blocked state"]') as HTMLSelectElement;
  await act(async () => {
    blockedSel.value = "only";
    blockedSel.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const closeFilter = document.querySelector(".k-pop [data-k-close]") as HTMLButtonElement | null;
  if (closeFilter) await act(async () => { closeFilter.click(); });

  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("Priority: High");
    expect(document.body.textContent).toContain("Blocked only");
  });

  // Shift+F -> removes ONLY "Blocked only"; "Priority: High" remains!
  await act(async () => { fireKey("filter-clear-last"); });
  await vi.waitFor(() => {
    expect(document.body.textContent).not.toContain("Blocked only");
    expect(document.body.textContent).toContain("Priority: High");
  });

  // Opt+Shift+F -> clears remaining filter too
  await act(async () => { fireKey("filter-clear-all"); });
  await vi.waitFor(() => {
    expect(document.body.textContent).not.toContain("Priority: High");
  });

  // 2. Focus rm-1 (j), press i (assign-me) -> immediate PATCH { assignee: "alex" }
  await act(async () => { fireKey("move-down"); });
  await act(async () => { fireKey("assign-me"); });
  await vi.waitFor(() => {
    expect(calls.some(c => c.method === "PATCH" && c.url.includes("/items/rm-1") && c.body?.["assignee"] === "alex")).toBe(true);
  });

  // 3. Press p (priority) -> opens quick action popover -> click High -> PATCH { priority: 3 }
  await act(async () => { fireKey("priority"); });
  await vi.waitFor(() => {
    expect(document.querySelector('[data-roadmap-quick-action="priority"]')).not.toBeNull();
  });
  const highBtn = [...document.querySelectorAll<HTMLButtonElement>('[data-roadmap-quick-action="priority"] button')].find(b => b.textContent?.trim() === "High")!;
  await act(async () => { highBtn.click(); });
  await vi.waitFor(() => {
    expect(calls.some(c => c.method === "PATCH" && c.url.includes("/items/rm-1") && c.body?.["priority"] === 3)).toBe(true);
  });

  // 4. Press m b (dep-blocked-by) -> posts on target item with targetItemId: "rm-1"
  await act(async () => { fireKey("dep-blocked-by"); });
  await vi.waitFor(() => {
    expect(document.querySelector('[data-roadmap-quick-action="dep-blocked-by"]')).not.toBeNull();
  });
  const depInput = document.querySelector('[data-roadmap-quick-action="dep-blocked-by"] input') as HTMLInputElement;
  await act(async () => {
    Reflect.set(HTMLInputElement.prototype, "value", "rm-2", depInput);
    depInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const linkBtn = [...document.querySelectorAll<HTMLButtonElement>('[data-roadmap-quick-action="dep-blocked-by"] button')].find(b => b.textContent?.trim() === "Link")!;
  await act(async () => { linkBtn.click(); });
  await vi.waitFor(() => {
    expect(calls.some(c => c.method === "POST" && c.url.includes("/items/rm-2/deps") && c.body?.["kind"] === "blocks" && c.body?.["targetItemId"] === "rm-1")).toBe(true);
  });

  // 5. Verify g m toggles actor=alex filter, and g b focuses rm-2 in Next up
  await act(async () => { fireKey("go-mine"); });
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("Actor: alex");
  });
  await act(async () => { fireKey("go-mine"); });
  await vi.waitFor(() => {
    expect(document.body.textContent).not.toContain("Actor: alex");
  });
  await act(async () => { fireKey("go-next"); });
  await vi.waitFor(() => {
    expect(document.querySelector('[data-roadmap-card="rm-2"]')?.classList.contains("rm-focused")).toBe(true);
  });

  // 6. Verify g p and g s open project & saved-views quick pickers
  await act(async () => { fireKey("go-project"); });
  await vi.waitFor(() => { expect(document.querySelector('[data-roadmap-quick-action="go-project"]')).not.toBeNull(); });
  await act(async () => { fireKey("go-views"); });
  await vi.waitFor(() => { expect(document.querySelector('[data-roadmap-quick-action="go-views"]')).not.toBeNull(); });
});

test("standalone RoadmapItemView handles item quick-action shortcuts (i and p)", async () => {
  const calls: Array<{ url: string; method: string; body: Record<string, unknown> | undefined }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    calls.push({ url, method, body });
    if (method === "GET") {
      return new Response(JSON.stringify(sampleDetail()), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ version: 1, ok: true, error: null, message: null, itemId: "rm-1", itemVersion: 2, seq: 15, affected: 1, replayed: false }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }));

  await mountItem();
  await act(async () => { fireKey("assign-me"); });
  await vi.waitFor(() => {
    expect(calls.some(c => c.method === "PATCH" && c.url.includes("/items/rm-1") && c.body?.["assignee"] === "alex")).toBe(true);
  });

  await act(async () => { fireKey("priority"); });
  await vi.waitFor(() => {
    expect(document.querySelector('[data-roadmap-quick-action="priority"]')).not.toBeNull();
  });
});

test("shared apiFetch sets CSRF + mutation-key headers on writes, same-origin credentials, and maps JSON/status/network errors", async () => {
  const seen: Array<{ url: string; init: RequestInit | undefined }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    seen.push({ url, init });
    if (url === "/ok-get") return new Response(JSON.stringify({ value: 42 }), { status: 200 });
    if (url === "/ok-post") return new Response(JSON.stringify({ ok: true }), { status: 201 });
    if (url === "/err-msg") return new Response(JSON.stringify({ error: "code", message: "Plain failure" }), { status: 409 });
    if (url === "/err-code") return new Response(JSON.stringify({ error: "stale" }), { status: 400 });
    if (url === "/err-raw") return new Response("not json", { status: 502 });
    throw new Error("offline");
  }));

  const mutationKey = "a".repeat(64);
  localStorage.setItem("toolroll.key", JSON.stringify({ key: mutationKey }));
  try {
    const getRes = await apiFetch<{ value: number }>("GET", "/ok-get", "csrf-1");
    expect(getRes).toEqual({ ok: true, status: 200, data: { value: 42 }, error: "" });
    expect(seen[0]!.init).toEqual({ method: "GET", credentials: "same-origin", headers: { accept: "application/json" } });

    const postRes = await apiFetch<{ ok: boolean }>("POST", "/ok-post", "csrf-1", { title: "Ship" });
    expect(postRes).toEqual({ ok: true, status: 201, data: { ok: true }, error: "" });
    expect(seen[1]!.init).toEqual({
      method: "POST",
      credentials: "same-origin",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": "csrf-1",
        accept: "application/json",
        "x-toolroll-key": mutationKey,
      },
      body: JSON.stringify({ title: "Ship" }),
    });

    expect(await apiFetch("PATCH", "/err-msg", "csrf-1", {})).toEqual({
      ok: false, status: 409, data: { error: "code", message: "Plain failure" }, error: "Plain failure",
    });
    expect(await apiFetch("DELETE", "/err-code", "csrf-1")).toEqual({
      ok: false, status: 400, data: { error: "stale" }, error: "stale",
    });
    expect(await apiFetch("POST", "/err-raw", "csrf-1", {})).toEqual({
      ok: false, status: 502, data: null, error: "Request failed (502).",
    });
    expect(await apiFetch("GET", "/boom", "csrf-1")).toEqual({
      ok: false, status: 0, data: null, error: "Could not reach Toolroll. Check your connection and try again.",
    });
  } finally {
    localStorage.removeItem("toolroll.key");
  }
});
