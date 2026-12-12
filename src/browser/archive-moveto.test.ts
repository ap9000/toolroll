// @vitest-environment happy-dom
import { afterEach, describe, expect, test, vi } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { BrowserArchiveView, BrowserTaskView, BrowserWorkView } from "../browser-workspace.js";
import { FormToken } from "./ui/index.js";
import { ArchiveView } from "./views/archive-view.js";
import { TaskView } from "./views/task-view.js";
import { WorkView } from "./views/work-view.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(async () => {
  vi.unstubAllGlobals();
  if (root !== null) await act(async () => { root!.unmount(); });
  root = null;
  host?.remove();
  host = null;
});

async function mount(node: ReactElement): Promise<HTMLDivElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(createElement(FormToken.Provider, { value: "csrf-test" }, node)); });
  return host;
}

describe("Archive third place view", () => {
  test("lists archived tasks with reason, who/when, and Restore; empty and filtered states keep project scope", async () => {
    const view: BrowserArchiveView = {
      kind: "archive",
      q: "",
      project: null,
      projects: null,
      totalCount: 1,
      rows: [{
        id: "old-cleanup",
        title: "Remove legacy flag",
        href: "/t/old-cleanup",
        project: "shop",
        by: "alex",
        byKind: "person",
        reason: "Done with it",
        at: "2026-12-10T20:00:00.000Z",
        age: "2h ago",
        restore: { action: "/t/old-cleanup/restore", returnTo: "/archive" },
      }],
      pages: { first: null, next: null },
      putAway: { label: "Archive old tasks", href: "/tasks/archive" },
    };
    const el = await mount(createElement(ArchiveView, { view }));
    expect(el.textContent).toContain("Remove legacy flag");
    expect(el.textContent).toContain("Done with it");
    expect(el.textContent).toContain("Archived by alex");
    const restoreBtn = el.querySelector<HTMLButtonElement>('[data-restore="old-cleanup"]');
    expect(restoreBtn?.textContent).toBe("Restore");
    expect(restoreBtn?.closest("form")?.getAttribute("action")).toBe("/t/old-cleanup/restore");

    await act(async () => {
      root!.render(createElement(FormToken.Provider, { value: "csrf-test" }, createElement(ArchiveView, { view: { ...view, totalCount: 0, rows: [] } })));
    });
    expect.soft(el.querySelector('input[type="search"]')).toBeNull();
    expect.soft(el.querySelector('.k-empty a')?.getAttribute("href")).toBe("/tasks/archive");
    expect(el.querySelectorAll('a[href="/tasks/archive"]')).toHaveLength(1);

    for (const project of ["/shop & tools", null]) {
      const filtered = { ...view, q: "missing", project, rows: [], totalCount: 0 };
      await act(async () => root!.render(createElement(ArchiveView, { key: project ?? "all", view: filtered })));
      expect(el.querySelector('input[type="search"]')).not.toBeNull();
      const clear = [...el.querySelectorAll<HTMLAnchorElement>('a[href^="/archive"]')];
      expect.soft(clear.map(link => link.getAttribute("href"))).toEqual([project ? "/archive?project=%2Fshop+%26+tools" : "/archive?scope=all"]);
    }
  });

  test.each(["/repos/Shop & Co", null])("clearing a search keeps the archive scope %s, including explicit All", async project => {
    const view: BrowserArchiveView = {
      kind: "archive", q: "release", project, projects: null, totalCount: 0, rows: [],
      pages: { first: null, next: null }, putAway: null,
    };
    const el = await mount(createElement(ArchiveView, { view }));
    const links = [...el.querySelectorAll("a")].filter(link => link.textContent?.startsWith("Clear"));
    expect(links).toHaveLength(1);
    const scope = project === null ? { scope: "all" } : { project };
    expect(Object.fromEntries(new URL(links[0]!.href).searchParams)).toEqual(scope);
    expect(Object.fromEntries(new FormData(el.querySelector("form")!))).toMatchObject({ ...scope, q: view.q });
  });
});

describe("TaskView moved-to-roadmap & promoted lineage", () => {
  test("renders Moved to Roadmap banner with link and Restore to Work, plus promoted lineage", async () => {
    const taskView: BrowserTaskView = {
      kind: "task",
      id: "t-old",
      title: "Migrate session table",
      project: "shop",
      scout: false,
      tabs: [],
      version: null,
      archived: null,
      movedToRoadmap: {
        itemId: "rm-7",
        itemTitle: "Session store overhaul",
        itemHref: "/roadmap/rm-7",
        label: "Moved to Roadmap → rm-7",
        words: "Moved to Roadmap (rm-7) by alex: Defer to Q3",
        at: "2026-12-10T21:00:00.000Z",
        restore: { action: "/t/t-old/restore", returnTo: "/t/t-old" },
      },
      promotedFromRoadmap: {
        itemId: "rm-7",
        itemTitle: "Session store overhaul",
        itemHref: "/roadmap/rm-7",
        earlierTasks: [{ taskId: "t-earlier", title: "Earlier draft", href: "/t/t-earlier" }],
      },
      status: null,
      approval: null,
      lead: [],
      facts: [],
      sections: [],
      manage: [],
      cancel: null,
    };
    const el = await mount(createElement(TaskView, { view: taskView, csrf: "csrf-test" }));
    expect(el.querySelector('[data-moved-to-roadmap="rm-7"]')).not.toBeNull();
    expect(el.textContent).toContain("Moved to Roadmap → rm-7");
    expect(el.querySelector('a[href="/roadmap/rm-7"]')).not.toBeNull();
    expect(el.querySelector("[data-restore]")?.textContent).toBe("Restore to Work");
    expect(el.textContent).toContain("Earlier draft");
  });
});

describe("WorkView multi-select Move to Roadmap", () => {
  test("Select toggles checkboxes on movable rows only and confirms Move to Roadmap with digest", async () => {
    const calls: { url: string; body: string | null }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
      calls.push({ url: String(input), body: typeof init?.body === "string" ? init.body : null });
      if (String(input) === "/work/move-to-roadmap/preview") {
        return new Response(JSON.stringify({
          ok: true,
          preview: {
            digest: "a".repeat(32),
            target: { kind: "new", boardId: "global" },
            reason: "",
            eligible: [{ taskId: "t-1", rootId: "t-1", title: "Queued cleanup", versionsCount: 1 }],
            skipped: [],
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (String(input) === "/work/move-to-roadmap") {
        return new Response(JSON.stringify({
          ok: true,
          moved: [{ rootId: "t-1", itemId: "rm-42", title: "Queued cleanup" }],
          skipped: [],
          digest: "a".repeat(32),
          itemId: "rm-42",
          itemHref: "/roadmap/rm-42",
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("{}", { status: 404 });
    }));

    const workView: BrowserWorkView = {
      kind: "work",
      project: null,
      projectName: "All projects",
      needsCount: 0,
      needs: [],
      setup: null,
      empty: null,
      list: {
        kind: "tasks",
        layout: "list",
        canMoveToRoadmap: true,
        tabs: [{ key: "all", label: "All", href: "/", count: 2, active: true }],
        layouts: { list: "/", board: "/?view=board" },
        needsYou: 0,
        groups: null,
        rows: [
          {
            id: "t-1", title: "Queued cleanup", href: "/t/t-1", project: "shop", age: "1h ago",
            status: { label: "Queued", tone: "neutral", token: "queued" },
            word: { word: "Queued", tone: "" }, ask: null, chip: null, group: "rest", rank: 2,
            action: null, detail: null, problem: null, notes: [], movable: true,
          },
          {
            id: "t-run", title: "Live build", href: "/t/t-run", project: "shop", age: "2m ago",
            status: { label: "Building", tone: "live", token: "running" },
            word: { word: "Building", tone: "live" }, ask: null, chip: null, group: "building", rank: 1,
            action: null, detail: null, problem: null, notes: [],
          },
        ],
        empty: null,
        pages: { first: null, next: null },
        tools: [],
        newTask: { label: "New task", href: "/tasks/new" },
        limits: null,
      },
    };
    const el = await mount(createElement(WorkView, { view: workView }));
    const toggle = el.querySelector<HTMLButtonElement>("[data-work-select-toggle]");
    expect(toggle).not.toBeNull();
    await act(async () => { toggle!.click(); });

    expect(el.querySelector('[data-work-pick="t-1"]')).not.toBeNull();
    expect(el.querySelector('[data-work-pick="t-run"]')).toBeNull();

    await act(async () => { el.querySelector<HTMLInputElement>('[data-work-pick="t-1"]')!.click(); });
    const bulkBtn = el.querySelector<HTMLButtonElement>("[data-work-bulk-move]")!;
    expect(bulkBtn.disabled).toBe(false);
    await act(async () => { bulkBtn.click(); });
    const confirm = await vi.waitFor(() => {
      const btn = document.body.querySelector<HTMLButtonElement>("[data-confirm-move-to-roadmap]");
      expect(btn).not.toBeNull();
      expect(btn!.disabled).toBe(false);
      return btn!;
    });
    await act(async () => { confirm.click(); });
    await vi.waitFor(() => {
      expect(calls.some(c => c.url === "/work/move-to-roadmap")).toBe(true);
      expect(el.textContent).toContain("Moved to Roadmap → rm-42.");
    });
  });
});
