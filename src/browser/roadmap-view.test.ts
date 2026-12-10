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
import { RoadmapItemView, RoadmapView } from "./views/roadmap-view.js";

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
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
});

afterEach(() => {
  if (root) {
    act(() => { root!.unmount(); });
    root = null;
  }
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mountBoard(board = sampleBoard(), layout: "board" | "list" = "board") {
  const view: BrowserRoadmapView = {
    kind: "roadmap",
    layout,
    board,
    room: "roadmap:global",
    selectedItem: null,
    query: { repo: null, q: "", archived: false },
  };
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(RoadmapView, { view, csrf: "csrf-rm" }));
  });
}

async function mountItem(detail = sampleDetail()) {
  const view: BrowserRoadmapItemView = { kind: "roadmap-item", detail, room: "roadmap:global" };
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

test("roadmap stylesheet uses tokens only and view uses zero dangerouslySetInnerHTML", () => {
  const css = readFileSync(join(process.cwd(), "src/browser/views/roadmap.css"), "utf8");
  expect(css).not.toMatch(/--so-warning|--so-attention|#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
  const tsx = readFileSync(join(process.cwd(), "src/browser/views/roadmap-view.tsx"), "utf8");
  expect(tsx).not.toMatch(/dangerouslySetInnerHTML\s*=/);
});

test("needs-you accent applies only when needsYou is true and read-only viewers see no edit buttons", async () => {
  await mountBoard(sampleBoard({ canEdit: false }));
  const card1 = document.querySelector('[data-roadmap-card="rm-1"]')!;
  const card2 = document.querySelector('[data-roadmap-card="rm-2"]')!;
  expect(card1.classList.contains("rm-needs")).toBe(false);
  expect(card2.classList.contains("rm-needs")).toBe(true);
  expect(document.body.textContent).not.toContain("New item");
});

test("untrusted Markdown in item body and comments renders safely with zero raw HTML or javascript links", async () => {
  await mountItem();
  expect(document.querySelectorAll("script, iframe, img")).toHaveLength(0);
  const anchors = [...document.querySelectorAll("a")];
  expect(anchors.some(a => (a.getAttribute("href") ?? "").toLowerCase().startsWith("javascript:"))).toBe(false);
  expect(document.body.textContent).toContain("Tighten webhook retry backoff");
  expect(document.body.textContent).toContain("Agent or external text");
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
