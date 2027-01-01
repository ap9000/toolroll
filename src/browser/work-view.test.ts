// @vitest-environment happy-dom
/** Work ("/", the one-workspace plan S2a): what needs you grouped Decide / Review / Unblock with exact counts (every ask
 * Home admitted, its own rows and links), then Running, Queued and Done; segments that are addresses; the selected row
 * open beside the list at a desk and a plain link on a phone; an agent's question answered in place through its own
 * one-click route. The rail is Work · Chat · Settings, with Projects and Manage projects under it. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { browserNavigationOf, type BrowserHomeRow, type BrowserTaskRow, type BrowserTasksView, type BrowserWorkView } from "../browser-workspace.js";
import { WorkView } from "./views/work-view.js";
import { ForYou } from "./views/for-you.js";
import type { ForYouGroup } from "../for-you.js";
import { FormToken } from "./ui/index.js";
import { WORKSPACE_NUDGE } from "./live-task.js";
import { rank } from "./commands/rank.js";
import { paletteRows } from "./commands/rows.js";
import { CORE_COMMANDS } from "../commands/core.js";
import { DESTINATIONS, LEGACY, searchIndex } from "./search.js";

const row = (id: string, extra: Partial<BrowserHomeRow> = {}): BrowserHomeRow => ({
  id, title: `Task ${id}`, href: `/t/${id}`, project: "shop", age: "4h ago", state: "needs", ask: "approve", group: "decide", reason: null, line: "Review the plan and approve it to start.",
  action: { label: "Review plan", href: `/t/${id}#approve` }, question: null, ...extra });
const taskRow = (id: string, rank: number, word: string, tone: BrowserTaskRow["word"]["tone"]): BrowserTaskRow => ({
  id, title: `Task ${id}`, href: `/t/${id}`, project: "shop", age: "1h ago", status: { label: word, tone: "neutral", token: word }, word: { word, tone }, ask: null, chip: null,
  group: rank === 1 ? "building" : "rest", rank, action: null, detail: null, problem: null, notes: [] });
const tab = (key: string, label: string, count: number, active = false) => ({ key, label, href: key === "all" ? "/" : `/?view=${key}`, count, active });
const list = (over: Partial<BrowserTasksView> = {}): BrowserTasksView => ({
  kind: "tasks", layout: "list", projects: null, layouts: { list: "/", board: "/?view=board" }, needsYou: 19, groups: null, empty: null, pages: { first: null, next: null }, tools: [],
  newTask: { label: "New task", href: "/tasks/new" }, limits: null,
  tabs: [tab("all", "All", 23, true), tab("needs-you", "Needs you", 19), tab("ready", "Ready", 16), tab("running", "Running", 1), tab("queued", "Queued", 1), tab("completed", "Finished", 2)],
  rows: [taskRow("a", 0, "Plan", "needs"), taskRow("w", 1, "Building", "live"), taskRow("k", 2, "Queued", ""), taskRow("d", 3, "Complete", "done")], ...over });
const view = (over: Partial<BrowserWorkView> = {}): BrowserWorkView => ({
  kind: "work", project: null, projectName: "All projects", setup: null, empty: null, needsCount: 20, list: list(),
  needs: [
    { key: "decide", label: "Decide", count: 2, rows: [row("a"), row("q", { ask: "answer", line: "How should retries back off?", action: null, question: { id: 7, text: "How should retries back off?", recap: "They hammer endpoints.", options: [
      { id: "exp", label: "Exponential", consequence: "Slow to give up.", recommended: true }, { id: "fixed", label: "Fixed", consequence: "Gives up fast.", recommended: false }] } })] },
    { key: "review", label: "Review", count: 16, rows: [row("r", { ask: "review", group: "review", action: { label: "Open result", href: "/t/r?tab=result&run=3" } })] },
    { key: "unblock", label: "Unblock", count: 2, rows: [row("f", { ask: "wrong", group: "unblock", reason: "Build failed", line: "Build failed.", action: { label: "Review and retry", href: "/t/f" } }),
      row("setup:builder", { ask: "setup", group: "unblock", href: "/start-builder", line: "Start a builder line", action: { label: "Start a builder", href: "/start-builder" } })] },
  ], ...over });

let root: Root | null = null;
const mount = async (v: BrowserWorkView) => {
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(createElement(FormToken.Provider, { value: "csrf-1" }, createElement(WorkView, { view: v, ForYou }))));
};
const desk = () => vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }));
const narrow = (width: number) => vi.stubGlobal("matchMedia", (query: string) => {
  const max = /max-width:\s*(\d+)px/.exec(query);
  return { matches: max !== null && width <= Number(max[1]), media: query, addEventListener() {}, removeEventListener() {} };
});
const selectedRow = () => document.querySelector("[data-row][data-selected]")?.getAttribute("data-row");
const pane = () => document.querySelector("[data-work-panel]")!;
beforeEach(() => {
  document.body.innerHTML = "";
  window.history.replaceState(null, "", "/");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
  desk();
});
afterEach(async () => { if (root) await act(async () => root?.unmount()); root = null; vi.unstubAllGlobals(); });

test("All leads with what needs you, Decide / Review / Unblock with exact counts, then Running, Queued and Complete; a waiting row is listed once", async () => {
  await mount(view());
  expect([...document.querySelectorAll("[data-group]")].map(one => [one.getAttribute("data-group"), one.querySelector(".k-grp")?.textContent]))
    .toEqual([["decide", "Decide2"], ["review", "Review16"], ["unblock", "Unblock2"], ["running", "Running1"], ["queued", "Queued1"], ["done", "Complete1"]]);
  expect([...document.querySelectorAll("[data-row]")].map(one => one.getAttribute("data-row"))).toEqual(["a", "q", "r", "f", "setup:builder", "w", "k", "d"]);
  // A group says its exact count past the rows this page lists; the list's own pages hold the rest.
  expect(document.querySelector('[data-group="review"] .k-grp')?.textContent).toBe("Review16");
  expect(document.querySelector(".so-tri-more")).toBeNull();
  // A single destination per result. Only distinct actions carry a second link.
  expect(document.querySelector('[data-group="review"] .k-grp .k-count.ink')).toBeNull();
  expect(document.querySelector('[data-row="a"] .k-row-d')?.textContent).toBe("Plan ready");
  expect(document.querySelector('[data-row="r"] .k-row-d .k-chip')).not.toBeNull();
  expect(document.querySelector('[data-row="r"] .k-chip')?.textContent).toBe("Review needed");
  expect(document.querySelector('[data-row="w"] [role=status]')?.getAttribute("aria-label")).toBe("Building");
  expect(document.querySelector('[data-row="a"] .k-row-t')?.getAttribute("href")).toBe("/t/a");
  expect(document.querySelector('[data-row="setup:builder"] .k-row-t')?.getAttribute("href")).toBe("/start-builder");
  expect([...document.querySelectorAll("[data-row] .k-row-a .k-btn")].map(one => one.textContent)).toEqual(["Watch"]);
  // The segments are addresses, Needs you first with the tasks' count: the same number as the rail's Work.
  expect([...document.querySelectorAll(".so-work-tools .k-seg a")].map(one => [one.textContent, one.getAttribute("href"), one.getAttribute("aria-current")]))
    .toEqual([["Needs you19", "/?view=needs-you", null], ["All23", "/", "page"], ["Running1", "/?view=running", null], ["Queued1", "/?view=queued", null], ["Done2", "/?view=completed", null]]);
  // A wide desk opens the first row beside the list.
  expect(selectedRow()).toBe("a");
  expect(pane().querySelector("[data-home-approval]")?.getAttribute("data-home-approval")).toBe("reading");
});

test("the Needs you view is the waiting groups alone; another view is the list's own rows", async () => {
  await mount(view({ list: list({ tabs: list().tabs.map(one => ({ ...one, active: one.key === "needs-you" })) }) }));
  expect([...document.querySelectorAll("[data-group]")].map(one => one.getAttribute("data-group"))).toEqual(["decide", "review", "unblock"]);
  await act(async () => root!.unmount()); root = null; document.body.innerHTML = "";
  await mount(view({ list: list({ tabs: list().tabs.map(one => ({ ...one, active: one.key === "running" })), rows: [taskRow("w", 1, "Building", "live")] }) }));
  expect([...document.querySelectorAll("[data-row]")].map(one => one.getAttribute("data-row"))).toEqual(["w"]);
});

const linkedGroup = (id: string, over: Partial<ForYouGroup> = {}): ForYouGroup => ({ id, title: `Task ${id}`, href: `/t/${id}`, project: null, at: "2026-09-08T16:00:00.000Z", kind: "approve",
  sentence: "Unblocks 1 task.", action: { label: "Review plan", href: `/t/${id}#approve` }, before: null, waiting: null, ...over });
const headings = () => [...document.querySelectorAll("[data-group]")].map(one => one.querySelector(".k-grp")?.textContent);
const typeSearch = async (value: string) => {
  const box = document.querySelector<HTMLInputElement>('input[aria-label="Search this page"], .so-work-filters input')!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, value); box.dispatchEvent(new Event("input", { bubbles: true })); });
};

test("Other tasks counts every one of them, not this page's; a view that draws no groups keeps its own headings and rows", async () => {
  const labels = { first: "Up first", other: "Other tasks" };
  await mount(view({ list: list({ tabs: [tab("needs-you", "Needs you", 19, true)], rows: [] }), forYou: { count: 19, labels, groups: [linkedGroup("a")], grouped: ["a"] } }));
  expect(headings()).toEqual(["Other tasks18"]);
  expect(document.querySelector('[data-row="a"]')).toBeNull();
  await act(async () => root!.unmount());
  document.body.innerHTML = "";
  // A later page, or Ready: the number stays, the groups are elsewhere.
  await mount(view({ list: list({ tabs: [tab("needs-you", "Needs you", 19, true)], rows: [] }), forYou: { count: 19, labels, groups: [], grouped: [] } }));
  expect(headings()).toEqual(["Decide2", "Review16", "Unblock2"]);
  expect(document.querySelector('[data-row="a"]')).not.toBeNull();
});

test("a plan that only its group lists is still found by searching and filtering", async () => {
  const next = linkedGroup("offerings", { title: "Offerings", before: { line: "Listing page, building", href: "/t/listing-page", working: true } });
  await mount(view({ list: list({ tabs: [tab("needs-you", "Needs you", 20, true)], rows: [] }), forYou: { count: 20, labels: { first: "Up first", other: "Other tasks" }, groups: [linkedGroup("a"), next], grouped: ["a", "offerings"] } }));
  const shown = () => [...document.querySelectorAll("[data-fy]")].map(one => one.getAttribute("data-fy"));
  expect(shown()).toEqual(["a", "offerings"]);
  await typeSearch("offer");
  expect(shown()).toEqual(["offerings"]);
  expect(document.body.textContent).not.toContain("No matches");
  // The other group's task is an ordinary row, once.
  await typeSearch("task a");
  expect(shown()).toEqual([]);
  expect(document.querySelectorAll('[data-row="a"]')).toHaveLength(1);
});

test("a release, a flow card and a setup step: their ids never meet a task's, and the panel is one link to their own page", async () => {
  const own = (id: string, ask: "release" | "flow" | "setup", label: string, href: string) => row(id, { ask, group: ask === "setup" ? "unblock" : "decide", href, line: `${label} line`, action: { label, href } });
  await mount(view({ needs: [{ key: "decide", label: "Decide", count: 2, rows: [own("release:rel", "release", "Review the release", "/t/rel/release"), own("flow:12", "flow", "Open the card", "/flows/3?card=12")] },
    { key: "unblock", label: "Unblock", count: 1, rows: [own("setup:builder", "setup", "Start a builder", "/start-builder")] }] }));
  const links = () => [...pane().querySelectorAll("a")].map(one => [one.textContent, one.getAttribute("href")]);
  expect(pane().querySelector("[data-home-approval]")).toBeNull();
  expect(pane().textContent).toContain("Review the release line");
  expect(links()).toEqual([["Review the release", "/t/rel/release"]]);
  const keys = document.querySelector<HTMLElement>(".so-work-list")!;
  const down = async () => act(async () => { keys.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
  await down();
  expect(links()).toEqual([["Open the card", "/flows/3?card=12"]]);
  await down();
  expect(links()).toEqual([["Start a builder", "/start-builder"]]);
  // Nothing was read for them: no page of theirs is a task's.
  expect(vi.mocked(fetch)).not.toHaveBeenCalled();
});

test("a click selects in place at a desk and keeps it in the address; arrows move the selection through every group", async () => {
  await mount(view());
  await act(async () => document.querySelector<HTMLAnchorElement>('[data-row="r"] .k-row-t')!.click());
  expect(selectedRow()).toBe("r");
  expect(new URL(window.location.href).searchParams.get("task")).toBe("r");
  const keys = document.querySelector<HTMLElement>(".so-work-list")!;
  await act(async () => { keys.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
  expect(selectedRow()).toBe("f");
  await act(async () => { keys.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })); });
  expect(selectedRow()).toBe("r");
  window.history.replaceState(null, "", "/");
});

test("one column keeps the active decision above plain links to the other tasks", async () => {
  narrow(390);
  await mount(view());
  expect(document.querySelectorAll("[data-work-panel]")).toHaveLength(1);
  expect(pane().getAttribute("data-card")).toBe("a");
  expect(selectedRow()).toBeUndefined();
  const link = document.querySelector<HTMLAnchorElement>('[data-row="w"] .k-row-t')!;
  expect(link.getAttribute("href")).toBe("/t/w");
  const click = new MouseEvent("click", { bubbles: true, cancelable: true });
  await act(async () => { link.dispatchEvent(click); });
  expect(click.defaultPrevented).toBe(false);
  expect(document.querySelector<HTMLSelectElement>("#home-mode")?.value).toBe("task");
});

test("Work uses the result’s own outcome in All and the review filter, even when its ask says Ready", async () => {
  const result = { ...taskRow("r", 0, "Checks unavailable", ""), ask: "review" as const, chip: "Ready" as const,
    need: row("r", { ask: "review", group: "review", line: "Open the result.", action: { label: "Open result", href: "/t/r?tab=result&run=3" } }) };
  for (const filter of ["all", "ready"]) {
    await mount(view({ needs: [{ key: "review", label: "Review", count: 1, rows: [] }],
      list: list({ rows: [result], tabs: list().tabs.map(one => ({ ...one, active: one.key === filter })) }) }));
    expect(document.querySelector('[data-row="r"] .k-row-d')?.textContent).toBe("Checks unavailable");
    expect(document.querySelector('[data-row="r"] .k-row-t')?.getAttribute("href")).toBe("/t/r?tab=result&run=3");
    await act(async () => root!.unmount()); root = null;
  }
});

test("phone keeps the main filters one tap away and offers the other views, sorting and selection in menus", async () => {
  narrow(390);
  const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
  await mount(view({ swipeDecide: true, list: list({ canMoveToRoadmap: true, rows: [{ ...taskRow("a", 0, "Plan", "ask"), movable: true }] }) }));
  const tools = document.querySelector(".so-work-tools")!;
  expect([...tools.querySelectorAll("a")].map(a => a.getAttribute("href"))).toEqual(["/?view=needs-you", "/"]);
  const press = async (scope: Element, name: string) => act(async () => {
    const button = [...scope.querySelectorAll("button")].find(one => (one.getAttribute("aria-label") ?? one.textContent) === name);
    expect(button, name).toBeDefined();
    button!.click();
  });
  await press(tools, "Status");
  const menu = () => document.querySelector('[role="dialog"]')!;
  expect(menu().textContent).toContain("Deck");
  await press(menu(), "Running");
  expect(assign).toHaveBeenCalledWith("/?view=running");
  await press(tools, "More task tools");
  expect(menu().querySelector("[aria-current]")?.textContent).toContain("Newest first");
  await press(menu(), "Oldest first");
  expect(assign).toHaveBeenCalledWith("/?order=oldest");
  document.cookie = "so-needs-order=; Path=/; Max-Age=0";
  await press(tools, "More task tools");
  await press(menu(), "Select");
  expect(document.querySelector('[data-work-pick="a"]')).not.toBeNull();
  assign.mockRestore();
});

test("the active phone filter is named and does not navigate a second time", async () => {
  narrow(390);
  const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
  await mount(view({ list: list({ tabs: list().tabs.map(one => ({ ...one, active: one.key === "running" })) }) }));
  const filter = [...document.querySelectorAll<HTMLButtonElement>(".so-work-tools button")].find(button => button.textContent === "Running")!;
  await act(async () => filter.click());
  await act(async () => document.querySelector<HTMLButtonElement>('[role="dialog"] [aria-current]')!.click());
  expect(assign).not.toHaveBeenCalled();
  assign.mockRestore();
});

test("a narrow desk still identifies Work and the current project above the one-column list", async () => {
  narrow(820);
  await mount(view());
  expect(document.querySelector("[data-work] h1")?.textContent).toBe("Work");
  expect(document.querySelector("[data-work] .k-tb-ctx")?.textContent).toBe("All projects");
  expect(pane().getAttribute("data-card")).toBe("a");
});

test("901 to 1149px: needs open inline and running tasks still use a drawer", async () => {
  narrow(1024);
  await mount(view());
  expect(document.querySelector(".so-work-drawer")).toBeNull();
  await act(async () => document.querySelector<HTMLAnchorElement>('[data-row="setup:builder"] .k-row-t')!.click());
  expect(pane().textContent).toContain("Start a builder line");
  expect(document.querySelector(".so-work-drawer")).toBeNull();
  const origin = document.querySelector<HTMLAnchorElement>('[data-row="w"] .k-row-t')!;
  await act(async () => origin.click());
  const drawer = document.querySelector(".so-work-drawer")!;
  expect(drawer.getAttribute("role")).toBe("dialog");
  expect(drawer.textContent).toContain("Task w");
  await act(async () => { drawer.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click(); });
  expect(document.querySelector(".so-work-drawer")).toBeNull();
  expect(document.activeElement).toBe(origin);
  window.history.replaceState(null, "", "/");
});

test("an empty project keeps an unsaved task draft and offers the task form when tab storage fails", async () => {
  vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: () => { throw new Error("Storage full"); } });
  await mount(view({ needs: [], needsCount: 0, empty: { title: "No tasks yet", text: "Describe a change in a sentence; an agent writes a plan for you to approve." }, list: list({ rows: [] }) }));
  expect(document.querySelector(".k-empty-t")?.textContent).toBe("No tasks yet");
  const draft = document.querySelector<HTMLTextAreaElement>("#home-text")!;
  const text = "Keep invoice totals visible when the filters change";
  const formLinks = () => document.querySelectorAll('a[href="/tasks/new"]');
  expect(formLinks()).toHaveLength(0);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(draft, text);
    draft.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => document.querySelector<HTMLButtonElement>(".so-home-ask .k-send")!.click());
  expect(document.querySelector<HTMLTextAreaElement>("#home-text")?.value).toBe(text);
  expect(formLinks()).toHaveLength(1);
});

// The yellow word itself is guarded everywhere by the design folder's own test; here, the tokens Work must not reach for.
test("Work's stylesheets name no warning or attention colour and no hand-written colour: tokens only", () => {
  for (const file of ["home.css", "work.css"]) {
    const css = readFileSync(join(process.cwd(), "src/browser/views", file), "utf8");
    expect(css, file).not.toMatch(/--tr-warning|--tr-needs|#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
  }
});

test("Home owns task and planning views, Library owns Canvas, Agents owns automation", () => {
  expect(browserNavigationOf("/").map(one => one.label)).toEqual(["Home", "Library", "Chat", "Agents", "Settings"]);
  for (const [label, paths] of Object.entries({
    Home:["/", "/t/x", "/d/7", "/tasks", "/archive", "/roadmap", "/roadmap/rm-1"],
    Library:["/library","/library?item=test","/canvas/one"], Chat:["/chat","/direct-chats"],
    Agents:["/agents","/term","/flows","/settings/lead/subagents"], Settings:["/settings/models"],
  })) for (const path of paths) {
    expect(browserNavigationOf(path).filter(one=>one.active).map(one=>one.label),path).toEqual([label]);
  }
  expect(browserNavigationOf("/", 3)[0]).toHaveProperty("count", 3);
  expect(browserNavigationOf("/", 3)[1]).not.toHaveProperty("count");
});

test("an agent's question is answered in place: the person picks the recommended option, the outcome said where it happened", async () => {
  const posts: { url: string; body: string }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => { posts.push({ url, body: String(init.body) }); return new Response("", { status: 200 }); }));
  await mount(view());
  await act(async () => document.querySelector<HTMLElement>('[data-row="q"]')!.click());
  expect(pane().textContent).toContain("How should retries back off?");
  expect(pane().querySelector("input:checked")).toBeNull();
  await act(async () => pane().querySelector<HTMLInputElement>('input[value="exp"]')!.click());
  expect(pane().textContent).toContain("Recommended");
  const answer = pane().querySelector<HTMLButtonElement>(".k-acts button")!;
  await act(async () => { answer.click(); });
  await vi.waitFor(() => expect(document.querySelector("[data-work-said]")).not.toBeNull());
  expect(posts).toEqual([{ url: "/d/7/answer", body: "csrf=csrf-1&choice=exp" }]);
  expect(document.querySelector("[data-work-said]")?.textContent).toContain("Answered");
  expect(pane().getAttribute("data-card")).toBe("r");
  window.history.replaceState(null, "", "/");
});

test("a refused answer stays in place and says nothing changed", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response('<main><div class="problem">already answered — somebody got there first</div></main>', { status: 409 })));
  await mount(view());
  await act(async () => document.querySelector<HTMLElement>('[data-row="q"]')!.click());
  await act(async () => pane().querySelector<HTMLInputElement>('input[value="exp"]')!.click());
  await act(async () => { pane().querySelector<HTMLButtonElement>(".k-acts button")!.click(); });
  await vi.waitFor(() => expect(pane().querySelector('[role="alert"]')).not.toBeNull());
  expect(pane().querySelector('[role="alert"]')?.textContent).toBe("Couldn’t answer: already answered — somebody got there first. Nothing changed.");
  window.history.replaceState(null, "", "/");
});


test("search finds a setting by any of its words and an old name says where it lives now", () => {
  const workspace = { crew: [], projects: [], chats: [], navigation: [{ label: "Work", href: "/", active: true }] } as never;
  const searchResults = (source: typeof workspace, q: string) =>
    rank(searchIndex(source).map(one => ({ ...one, key: one.title, aliases: one.also ?? "" })), q);
  expect(searchResults(workspace, "backup").filter(one => one.kind !== "action").map(one => one.title)).toEqual(["Backups"]);
  expect(searchResults(workspace, "opus").map(one => one.title)).toContain("Models");
  const workflows = searchResults(workspace, "recipes").filter(one => one.href === "/flows");
  expect(workflows.map(one => [one.title, one.sub])).toEqual([["Workflows", "Agents"]]);
  // Every destination is an address inside the console.
  for (const [, href] of [...DESTINATIONS, ...LEGACY]) expect(href.startsWith("/") && !href.startsWith("//")).toBe(true);
  // Ask in Chat never sends from a link: it only starts a draft.
  const ask = CORE_COMMANDS.find(one => one.id === "chat.ask")!;
  const rows = paletteRows(workspace, { v: 1, partition: "test", recentKey: "test", nouns: [], destinations: [],
    commands: [{ ...ask.description, transports: ["web-local"], minimum: ask.minimum, availability: { state: "available" } }] },
    [], null, "why is it slow", null);
  expect(rows.find(one => one.command?.id === "chat.ask")!.href).toBe("/chat?draft=why%20is%20it%20slow");
  const projects = ["/north/billing", "/south/billing", "/one/team/billing", "/two/team/billing"]
    .map(path => ({ path, name: "billing", href: "/?project=" + encodeURIComponent(path) }));
  const matches = searchResults({ projects, crew: [], navigation: [] } as never, "billing").filter(one => one.kind === "project");
  expect(new Set(matches.map(one => one.title)).size).toBe(projects.length);
  expect(matches.find(one => one.title.includes("north"))?.href).toBe(projects[0]!.href);
  const entries = [
    { key: "a", title: "Révision en cours", sub: "Billed", aliases: "/revise|/back" },
    { key: "b", title: "Revision", sub: "", aliases: "" },
  ];
  expect(rank(entries, "revision").map(entry => entry.key)).toEqual(["b", "a"]);
  expect(rank(entries, "/back")).toEqual([entries[0]]);
  expect(rank(entries, "no such task")).toEqual([]);
});

test("search with nothing found in a truncated read says so and offers every task", async () => {
  const { SearchView } = await import("./views/search-view.js");
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  const workspace = { crew: [], projects: [], chats: [], navigation: [] } as never;
  await act(async () => root!.render(createElement(SearchView, { view: { kind: "search", q: "zzqq", tasks: [], truncated: true }, workspace })));
  expect(host.textContent).toContain("so an older task may not show");
  expect(host.querySelector('.k-empty a[href="/"]')?.textContent).toBe("Open every task in Work");
});

test("the one Needs-you count moves when work does: the summary snapshot carries it, no list is read for it, and the rail, the dock and its sheet agree", async () => {
  const { Rail, publishNeeds } = await import("./shell.js");
  const { NeedsDock } = await import("./phone-header.js");
  const href = "/?view=needs-you";
  const workspace = { version: 1, path: "/search", title: "Search", user: "alex", csrf: "c", sensitive: false, refreshUrl: "/search", receipt: null, projects: [], crew: [], crewTruncated: false,
    conversation: null, focus: null, result: null, catchUp: null, controls: null, notices: [], navigation: [{ label: "Work", href: "/", active: false, count: 3 }],
    needsYou: { count: 3, saturated: false, scope: null, label: "3 need you across all your projects", href } } as unknown as import("../browser-workspace.js").BrowserWorkspace;
  const rows = Array.from({ length: 4 }, (_, n) => ({ id: `t${n}`, title: `Task ${n}`, href: `/t/t${n}`, project: null, age: "1h ago" }));
  const asked: string[] = [];
  // Work's Needs you: every ask it lists, in its groups; the count is the tasks' own.
  vi.stubGlobal("fetch", vi.fn(async (url: string) => { asked.push(url); return new Response(JSON.stringify({ view: { kind: "work", list: { needsYou: 4 },
    needs: [{ key: "decide", label: "Decide", count: 3, rows: rows.slice(0, 3) }, { key: "unblock", label: "Unblock", count: 1, rows: rows.slice(3) }] } }), { status: 200 }); }));
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width"), media: query, addEventListener() {}, removeEventListener() {} }));
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(createElement("div", null, createElement(Rail, { loadPins: () => import("./pinned-leads.js"), workspace, states: null, current: null }), createElement(NeedsDock, { workspace }))));
  expect(host.querySelector("[data-needs-count]")?.textContent).toBe("3");
  // New task is a plus beside the brand.
  expect(host.querySelector('.so-rail-top a[aria-label="New task"]')?.getAttribute("href")).toBe("/tasks/new");
  expect(host.querySelector('.so-rail-top a[aria-label="New task"] use')?.getAttribute("href")).toBe("#ki-plus");
  // Work moved: the snapshot's own count (every project's, the badge's scope here), with nothing read again for it.
  await act(async () => { publishNeeds([], 4); });
  expect(asked).toEqual([]);
  expect(host.querySelector("[data-needs-count]")?.textContent).toBe("4");
  expect(host.querySelector(".k-dock-needs")?.getAttribute("aria-label")).toBe("Needs you: 4 need you across all your projects");
  await act(async () => { host.querySelector<HTMLButtonElement>(".k-dock-needs")!.click(); });
  await vi.waitFor(() => expect(document.querySelector(".so-needs-sheet .so-ti")).not.toBeNull());
  const sheet = document.querySelector(".so-needs-sheet")!;
  // Opening the list is what reads it.
  expect(asked).toEqual(["/?view=needs-you&format=workspace"]);
  expect(sheet.querySelectorAll(".so-ti").length).toBe(4);
  expect(sheet.querySelector(".k-count")?.textContent).toBe("4");
  // Projects and Manage projects, always (even with no project yet).
  expect(host.querySelector(".so-rail [data-manage-projects]")?.getAttribute("href")).toBe("/projects");

  // On Work the filter already opens this list. Returning there removes the duplicate shortcuts.
  const work = { ...workspace, path: "/", view: view() };
  await act(async () => root!.render(createElement("div", null,
    createElement(Rail, { loadPins: () => import("./pinned-leads.js"), workspace: work, states: null, current: null }), createElement(NeedsDock, { workspace: work }),
    createElement(WorkView, { view: work.view, workspace: work }))));
  expect(host.querySelector("[data-needs-count], [aria-haspopup=dialog].k-dock-needs")).toBeNull();
  await act(async () => { publishNeeds([], 5); });
  expect(host.querySelector('.k-seg a[href="/?view=needs-you"] .k-count')?.textContent).toBe("5");
  expect(asked).toEqual(["/?view=needs-you&format=workspace"]);
});

test("a project's Needs-you figures follow the snapshot: the badge scoped to it reads its row, the rail each row's own", async () => {
  const { Rail, publishNeeds } = await import("./shell.js");
  const shop = "/r/shop", ops = "/r/ops";
  const workspace = { version: 1, path: "/t/a", title: "A", user: "alex", csrf: "c", sensitive: false, refreshUrl: "/t/a", receipt: null, crew: [], crewTruncated: false,
    projects: [{ path: shop, name: "shop" }, { path: ops, name: "ops" }], conversation: null, focus: null, result: null, catchUp: null, controls: null, notices: [],
    navigation: [{ label: "Work", href: "/", active: false, count: 1 }], needsYouByProject: [{ path: shop, count: 1 }, { path: ops, count: 0 }],
    needsYou: { count: 1, saturated: false, scope: shop, label: "1 needs you in shop", href: `/?project=${encodeURIComponent(shop)}&view=needs-you` } } as unknown as import("../browser-workspace.js").BrowserWorkspace;
  const row = (path: string, needsYou?: number) => ({ path, name: path.slice(3), href: `/?project=${encodeURIComponent(path)}`, state: "working", counts: { "needs-you": 0, failed: 0, stuck: 0, paused: 0, working: 1, waiting: 0, done: 0, idle: 0 },
    tasks: [], more: 0, asks: [], ...(needsYou === undefined ? {} : { needsYou }) }) as import("../browser-workspace.js").BrowserProjectState;
  const asked: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => { asked.push(url); return new Response("{}", { status: 200 }); }));
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  const figures = () => [host.querySelector("[data-needs-count]")?.textContent ?? null, [...host.querySelectorAll(".so-rail-projects .so-nav-n")].map(one => one.textContent)];
  await act(async () => root!.render(createElement(Rail, { loadPins: () => import("./pinned-leads.js"), workspace, states: null, current: null })));
  expect(figures()).toEqual(["1", ["1"]]);
  // A snapshot without the figures (an older server) leaves the page's; one with them moves both.
  const before = [row(shop), row(ops)], after = [row(shop, 3), row(ops, 2)];
  await act(async () => { publishNeeds(before, 9); root!.render(createElement(Rail, { loadPins: () => import("./pinned-leads.js"), workspace, states: before, current: null })); });
  expect(figures()).toEqual(["1", ["1"]]);
  await act(async () => { publishNeeds(after, 9); root!.render(createElement(Rail, { loadPins: () => import("./pinned-leads.js"), workspace, states: after, current: null })); });
  expect(figures()).toEqual(["3", ["3", "2"]]);
  // The highlighted project already has its own total in Work. The other project stays visible.
  await act(async () => root!.render(createElement(Rail, { loadPins: () => import("./pinned-leads.js"), workspace, states: after, current: shop })));
  expect(figures()).toEqual(["3", ["2"]]);
  expect(asked).toEqual([]);
});

test("a command to type reads as code, never with its backticks, in a row and in the setup step it opens", async () => {
  const say = "No coding agent is signed in. Run `claude auth login`, then it starts by itself.";
  await mount(view({ needs: [{ key: "unblock", label: "Unblock", count: 2, rows: [
    row("setup:agent", { ask: "setup", group: "unblock", href: "/welcome", line: "Run `claude auth login` in a terminal.", action: { label: "Open", href: "/welcome" } }),
    row("first", { ask: "wrong", group: "unblock", reason: null, line: say, action: { label: "Open", href: "/t/first" } })] }] }));
  const desc = document.querySelector('[data-row="first"] .k-row-d')!;
  expect(desc.textContent).toBe("Failed · No coding agent is signed in. Run claude auth login, then it starts by itself.");
  expect(desc.querySelector("code")?.textContent).toBe("claude auth login");
  // The setup step opens beside the list (a desk selects the first row): its line, the command as code.
  expect(selectedRow()).toBe("setup:agent");
  expect(pane().querySelector(".so-open-x")?.textContent).toBe("Run claude auth login in a terminal.");
  expect(pane().querySelector(".so-open-x code")?.textContent).toBe("claude auth login");
});

/** 60 decisions raised a minute apart (d0 the oldest), half waiting tasks on the list's own rows (in the server's
 * order for `order`) and half asks that are no task's row, and two results to review: more than any old cap. */
const many = (order: "newest" | "oldest" = "newest"): BrowserWorkView => {
  const at = (n: number) => new Date(Date.parse("2026-11-29T10:00:00.000Z") + n * 60_000).toISOString();
  const decide = Array.from({ length: 60 }, (_, n) => row(`d${n}`, { at: at(n) }));
  const served = <T,>(rows: T[]) => order === "newest" ? [...rows].reverse() : rows;
  const tasks = served(decide.filter((_, n) => n % 2 === 0)), asks = decide.filter((_, n) => n % 2 === 1).map(one => ({ ...one, id: `flow:${one.id}`, ask: "flow" as const }));
  const review = served([row("r0", { ask: "review", group: "review", at: at(5) }), row("r1", { ask: "review", group: "review", at: at(70) })]);
  return view({ needsCount: 62, list: list({ order, tabs: list().tabs.map(one => ({ ...one, active: one.key === "needs-you" })),
    rows: [...tasks.map(need => ({ ...taskRow(need.id, 0, "Plan", "ask"), need })),
      ...review.map(need => ({ ...taskRow(need.id, 0, need.id === "r1" ? "Checks failed" : "Checks unavailable", need.id === "r1" ? "failed" : ""),
        ask: "review" as const, need: { ...need, action: { label: "Open result", href: need.href + "?tab=result&run=3" } } }))] }),
    needs: [{ key: "decide", label: "Decide", count: 60, rows: asks }, { key: "review", label: "Review", count: 2, rows: [] }] });
};
const order = (group: string) => [...document.querySelectorAll(`[data-group="${group}"] [data-row]`)].map(one => one.getAttribute("data-row")!.replace("flow:", ""));
const newest = Array.from({ length: 60 }, (_, n) => `d${59 - n}`);

test("Needs you lists every decision in the server's order, the other asks merged in by when each was raised", async () => {
  await mount(many());
  // No cap: all 60 decisions and both results are rows, Newest first.
  expect(order("decide")).toEqual(newest);
  expect(order("review")).toEqual(["r1", "r0"]);
  await act(async () => root!.unmount()); root = null; document.body.innerHTML = "";
  await mount(many("oldest"));
  expect(order("decide")).toEqual([...newest].reverse());
  expect(order("review")).toEqual(["r0", "r1"]);
  // The groups keep their order.
  expect([...document.querySelectorAll("[data-group]")].map(one => one.getAttribute("data-group"))).toEqual(["decide", "review"]);
});

test("the sort sits in the views' own row; choosing keeps it in this browser and reads the list again from its first page", async () => {
  window.history.replaceState(null, "", "/?view=needs-you&cursor=abc");
  const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
  await mount(many());
  const select = document.querySelector<HTMLSelectElement>(".so-work-tools [data-needs-order] select")!;
  expect([...select.options].map(one => one.textContent)).toEqual(["Newest first", "Oldest first"]);
  expect(select.getAttribute("aria-label")).toBe("Sort: Newest first");
  // Never a line of its own above the groups.
  expect(document.querySelector(".so-work-list [data-needs-order]")).toBeNull();
  await act(async () => { select.value = "oldest"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(document.cookie).toContain("so-needs-order=oldest");
  expect(assign).toHaveBeenCalledWith("/?view=needs-you&order=oldest");
  await act(async () => root!.unmount()); root = null; document.body.innerHTML = "";
  window.history.replaceState(null, "", "/?view=needs-you&order=oldest");
  await mount(many("oldest"));
  const again = document.querySelector<HTMLSelectElement>(".so-work-tools [data-needs-order] select")!;
  expect(again.value).toBe("oldest");
  await act(async () => { again.value = "newest"; again.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(document.cookie).not.toContain("so-needs-order=oldest");
  expect(assign).toHaveBeenLastCalledWith("/?view=needs-you");
  assign.mockRestore();
  window.history.replaceState(null, "", "/");
});

test("one decision, or the Running view, has no sort and leaves no gap; a row with no time keeps its place after the timed ones", async () => {
  await mount(view({ needsCount: 1, needs: [{ key: "decide", label: "Decide", count: 1, rows: [row("only")] }], list: list({ rows: [] }) }));
  expect(document.querySelector("[data-needs-order]")).toBeNull();
  await act(async () => root!.unmount()); root = null; document.body.innerHTML = "";
  await mount(view({ list: list({ tabs: list().tabs.map(one => ({ ...one, active: one.key === "running" })), rows: [taskRow("w", 1, "Building", "live")] }) }));
  expect(document.querySelector("[data-needs-order]")).toBeNull();
  const { byRaised } = await import("./needs-order.js");
  const rows = [{ id: "x" }, { id: "b", at: "2026-01-02" }, { id: "y" }, { id: "a", at: "2026-01-01" }];
  expect(byRaised(rows, one => one.at, "newest").map(one => one.id)).toEqual(["b", "a", "x", "y"]);
  expect(byRaised(rows, one => one.at, "oldest").map(one => one.id)).toEqual(["a", "b", "x", "y"]);
});

test("the server draws the list in the browser's order, and the browser hydrates that markup without a mismatch", async () => {
  const { renderToString } = await import("react-dom/server");
  const { hydrateRoot } = await import("react-dom/client");
  const { hydrated, pinForHydration, withRenderEnv } = await import("./render-env.js");
  const env = { now: Date.parse("2026-11-29T12:00:00Z"), zone: "UTC", locale: "en-US", width: 1280 };
  const element = createElement(FormToken.Provider, { value: "csrf-1" }, createElement(WorkView, { view: many("oldest") }));
  const markup = withRenderEnv(env, () => renderToString(element));
  const host = document.createElement("div"); host.innerHTML = markup; document.body.append(host);
  expect(order("decide")).toEqual([...newest].reverse());
  expect(host.querySelector("[data-needs-order] select option[selected]")?.textContent).toBe("Oldest first");
  const mismatches: unknown[] = [], errors: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(" ")); });
  pinForHydration(env, host, () => undefined);
  await act(async () => { root = hydrateRoot(host, element, { onRecoverableError: error => { mismatches.push(error); } }); });
  await act(async () => { hydrated(); });
  expect(mismatches).toEqual([]);
  expect(errors.filter(one => /hydrat|didn't match/i.test(one))).toEqual([]);
  expect(order("decide")).toEqual([...newest].reverse());
  expect(host.querySelector<HTMLSelectElement>("[data-needs-order] select")!.value).toBe("oldest");
});

test("the phone's Needs-you sheet lists every waiting task and ask; its sort, in its header, asks the server again", async () => {
  const { NeedsDock } = await import("./phone-header.js");
  const workspace = { navigation: [], needsYou: { count: 62, saturated: false, scope: null, label: "62 need you", href: "/?view=needs-you" } } as unknown as import("../browser-workspace.js").BrowserWorkspace;
  const asked: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => { asked.push(url); return new Response(JSON.stringify({ view: many(url.includes("order=oldest") ? "oldest" : "newest") }), { status: 200 }); }));
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(createElement(NeedsDock, { workspace })));
  await act(async () => { host.querySelector<HTMLButtonElement>(".k-dock-needs")!.click(); });
  await vi.waitFor(() => expect(document.querySelector(".so-needs-sheet .so-ti-t")).not.toBeNull());
  const sheet = document.querySelector(".so-needs-sheet")!;
  const titles = () => [...sheet.querySelectorAll(".so-ti-t")].map(one => one.textContent!.replace("Task ", "").replace("flow:", ""));
  // The waiting tasks (on the list's own rows) are listed too, not only the other asks; nothing is cut off.
  expect(titles()).toEqual([...newest, "r1", "r0"]);
  expect(sheet.textContent).not.toContain("See them all in Work");
  expect(sheet.querySelector('a[href="/t/r1?tab=result&run=3"] .k-chip.failed')?.textContent).toBe("Checks failed");
  expect(sheet.querySelector('a[href="/t/r0?tab=result&run=3"] .k-chip')?.textContent).toBe("Checks unavailable");
  const select = sheet.querySelector<HTMLSelectElement>(".k-sheet-h [data-needs-order] select")!;
  expect(select.value).toBe("newest");
  await act(async () => { select.value = "oldest"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await act(async () => { await vi.waitFor(() => expect(asked).toHaveLength(2)); });
  expect(asked).toEqual(["/?view=needs-you&format=workspace", "/?view=needs-you&order=oldest&format=workspace"]);
  expect(titles()).toEqual([...[...newest].reverse(), "r0", "r1"]);
  expect(document.cookie).toContain("so-needs-order=oldest");
  document.cookie = "so-needs-order=; Path=/; Max-Age=0";
});

test("B1: WorkView renders harness-problem agent text only in attributed quote blocks, never as title or Toolroll copy", async () => {
  const hpRow = row("harness-problem:77", {
    title: "An agent reported a problem with a credential",
    href: "/t/t-hp",
    ask: "wrong",
    group: "unblock",
    reason: null,
    line: "Check the credential or sign-in in Settings -> Integrations or Tools, refresh it if expired, then retry.",
    action: { label: "Open task", href: "/t/t-hp" },
    agentQuote: {
      attribution: "Reported by builder in run #42 (task t-hp):",
      text: "Untrusted text with `backticks` and <b>tags</b>",
    },
  });
  await mount(view({
    needs: [{ key: "unblock", label: "Unblock", count: 1, rows: [hpRow] }],
    list: list({ rows: [] }),
  }));

  const listRow = document.querySelector('[data-row="harness-problem:77"]')!;
  expect(listRow.querySelector(".k-row-t")?.textContent).toBe("An agent reported a problem with a credential");
  expect(listRow.querySelector(".k-row-t")?.textContent).not.toContain("Untrusted text");
  const rowQuote = listRow.querySelector("[data-agent-quote]");
  expect(rowQuote).not.toBeNull();
  expect(rowQuote!.querySelector("figcaption")?.textContent).toContain("Reported by builder in run #42 (task t-hp):");
  expect(rowQuote!.querySelector("blockquote")?.textContent).toBe("Untrusted text with `backticks` and <b>tags</b>");
  expect(rowQuote!.querySelector("blockquote code, blockquote b")).toBeNull();

  // Desktop detail pane renders the Toolroll title + attributed quote block too (never falls through to TaskPanel)
  expect(pane().querySelector(".so-open-t")?.textContent).toBe("An agent reported a problem with a credential");
  const paneQuote = pane().querySelector("[data-agent-quote]");
  expect(paneQuote).not.toBeNull();
  expect(paneQuote!.querySelector("figcaption")?.textContent).toContain("Reported by builder in run #42 (task t-hp):");
  expect(paneQuote!.querySelector("blockquote")?.textContent).toBe("Untrusted text with `backticks` and <b>tags</b>");
});

test.each([
  { status: 403, words: "Only an approver can dismiss a harness problem.", html: false },
  { status: 403, words: "An approver can dismiss a harness problem.", html: true },
  { status: 500, words: "Couldn’t save the change. Try again.", html: false },
  { status: 500, words: "Toolroll couldn't finish that. Open the page again to see what changed before you try again.", html: true },
])("Dismiss keeps the report and shows the $status refusal in its row until retry (HTML: $html)", async ({ status, words, html }) => {
  if (status === 500) narrow(390);
  const page = status === 403
    ? `<div class="k-refusal"><p class="k-notice" role="alert"><span>${words}</span></p></div>`
    : `<div class="k-out"><p class="k-out-sub">${words}</p></div>`;
  vi.mocked(fetch)
    .mockResolvedValueOnce(html
      ? new Response(page, { status, headers: { "content-type": "text/html" } })
      : Response.json({ outcome: "refused", words }, { status }))
    .mockResolvedValueOnce(Response.json({ outcome: "done", words: "Dismissed." }));
  const hpRow = row("harness-problem:77", {
    title: "An agent reported a problem with a credential",
    href: "/t/t-hp",
    ask: "wrong",
    group: "unblock",
    reason: null,
    line: "Check the credential or sign-in in Settings -> Integrations or Tools, refresh it if expired, then retry.",
    action: { label: "Open task", href: "/t/t-hp" },
    agentQuote: {
      attribution: "Reported by builder in run #42 (task t-hp):",
      text: "GitHub token expired",
    },
  });
  await mount(view({
    needs: [{ key: "unblock", label: "Unblock", count: 2, rows: [hpRow, { ...hpRow, id: "harness-problem:78" }] }],
    list: list({ rows: [] }),
  }));

  const report = document.querySelector('[data-row="harness-problem:77"], [data-card="harness-problem:77"]')!;
  const dismiss = report.querySelector<HTMLButtonElement>('[data-dismiss-harness-problem="77"]')!;
  await act(async () => dismiss.click());
  expect(fetch).toHaveBeenCalledWith(
    "/harness-problems/77/dismiss",
    expect.objectContaining({ method: "POST" }),
  );
  expect(report.isConnected).toBe(true);
  expect(report.querySelector('[role="alert"]')?.textContent).toBe(words);
  expect([...document.querySelectorAll('[role="alert"]')].map(alert => alert.textContent).filter(Boolean)).toEqual([words]);
  expect(report.querySelector("blockquote")?.textContent).toBe(hpRow.agentQuote!.text);
  expect(document.querySelector("[data-work-said]")).toBeNull();
  await act(async () => dismiss.click());
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(report.querySelector('[role="alert"]')).toBeNull();
  expect(document.querySelector("[data-work-said]")?.textContent).toContain("Dismissed.");
});

test("one Dismiss at a time per report, and a late success doesn't move a newer selection", async () => {
  let finish: (response: Response) => void = () => {};
  vi.mocked(fetch).mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
  const hpRow = row("harness-problem:77", {
    title: "An agent reported a problem with a credential",
    href: "/t/t-hp",
    ask: "wrong",
    group: "unblock",
    reason: null,
    line: "Check the credential, then retry.",
    action: { label: "Open task", href: "/t/t-hp" },
    agentQuote: { attribution: "Reported by builder in run #42 (task t-hp):", text: "GitHub token expired" },
  });
  const other = { ...hpRow, id: "harness-problem:78", title: "Second report" };
  const third = { ...hpRow, id: "harness-problem:79", title: "Third report" };
  await mount(view({
    needs: [{ key: "unblock", label: "Unblock", count: 3, rows: [hpRow, other, third] }],
    list: list({ rows: [] }),
  }));
  // The row's Dismiss and the open panel's Dismiss for the same report send one request between them.
  const buttons = [...document.querySelectorAll<HTMLButtonElement>('[data-dismiss-harness-problem="77"]')];
  expect(buttons.length).toBeGreaterThanOrEqual(2);
  await act(async () => { for (const one of buttons) one.click(); });
  expect(fetch).toHaveBeenCalledTimes(1);
  // While it's in flight the person opens the third report; the late success must leave them there.
  const thirdRow = document.querySelector<HTMLElement>('[data-row="harness-problem:79"]')!;
  await act(async () => thirdRow.click());
  await act(async () => finish(Response.json({ outcome: "done", words: "Dismissed." })));
  expect(pane().querySelector(".so-open-t")?.textContent).toBe("Third report");
});

test("phone card navigation keeps the exact result and never answers a decision", async () => {
  narrow(390);
  await mount(view());
  const right = () => act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
  const track = pane().parentElement!;
  Object.defineProperties(track, { clientWidth: { value: 358 }, scrollWidth: { value: 366 * track.children.length - 8 } });
  [...track.children].forEach((slide, at) => Object.defineProperty(slide, "offsetLeft", { value: at * 366 }));
  const swipe = async (left: number) => act(async () => {
    track.scrollLeft = left;
    track.dispatchEvent(new Event("scroll"));
  });
  await swipe(230);
  expect(pane().getAttribute("data-card")).toBe("a");
  await swipe(365.5);
  expect(pane().getAttribute("data-card")).toBe("q");
  await right();
  expect(track.scrollLeft).toBe(732);
  expect(pane().getAttribute("data-card")).toBe("r");
  expect(pane().querySelector("[data-work-open]")?.getAttribute("href")).toBe("/t/r?tab=result&run=3");
  expect(fetch).not.toHaveBeenCalled();
});

test("the list exposes only supplied diff totals and distinguishes active work from a queue", async () => {
  const rows = list().rows;
  rows[3] = { ...rows[3]!, diff: { additions: 519, deletions: 259 } };
  await mount(view({ list: list({ rows }) }));
  expect(document.querySelector('[data-row="d"]')?.textContent).toContain("+519 −259");
  expect(document.querySelector('[data-row="w"] [role=status]')).not.toBeNull();
  expect(document.querySelector('[data-row="k"] [role=status]')).toBeNull();
  expect(document.querySelector('[data-row="k"]')?.textContent).not.toContain("+0");
});

test("Home keeps plan evidence with the right task and shows a blocked build without an active status", async () => {
  const rows = list().rows;
  rows[0] = { ...rows[0]!, need: { ...row("a"), plan: { summary: "Round the balance after tax", facts: ["2 paths", "1 check"] } } };
  rows[1] = { ...rows[1]!, blocked: true, detail: "Waiting for ledger access" };
  await mount(view({ list: list({ rows }), needs: [{ key: "decide", label: "Decide", count: 1, rows: [] }] }));
  const plan = document.querySelector('[data-row="a"]')!;
  expect(pane().textContent).toContain("Round the balance after tax");
  expect(plan.textContent).toContain("2 paths · 1 check");
  expect(document.querySelector('[data-row="w"] [role=status]')).toBeNull();
  expect(document.querySelector('[data-row="w"]')?.textContent).toContain("Waiting for ledger access");
});

test("Home renders a single Work title and scoped count, keeps the first complete plan sentence and omits account details", async () => {
  const { withRenderEnv } = await import("./render-env.js");
  const { renderToString } = await import("react-dom/server");
  const goal = "Download the CSV for each project.";
  const data = view({ needs: [{ key: "decide", label: "Decide", count: 1, rows: [
    row("a", { plan: { summary: goal + " Replace the streaming wr…", facts: ["8 paths", "6 checks"] } }),
  ] }] });
  const host = document.createElement("div");
  host.innerHTML = withRenderEnv({ now: Date.parse("2026-12-12T16:00Z"), zone: "America/Los_Angeles", locale: "en-US", width: 1440 },
    () => renderToString(createElement(WorkView, { view: data, workspace: { user: "alex.pelletier" } as import("../browser-workspace.js").BrowserWorkspace })));
  expect([...host.querySelectorAll("h1")].map(one => one.textContent)).toEqual(["Work"]);
  expect(host.textContent).not.toContain("Alex");
  expect(host.querySelector(".so-work-hero")).toBeNull();
  expect(host.querySelector("[data-card]")?.textContent).toContain(goal);
  expect(host.textContent).not.toContain("streaming wr");
});

test("paging selects one decision, keeps its identity on arrival and clears new only when seen", async () => {
  const data = view();
  await mount(data);
  const id = () => document.querySelector("[data-card]")?.getAttribute("data-card");
  const next = () => document.querySelector<HTMLButtonElement>('[aria-label="Next card"]')!;
  expect(document.querySelectorAll("[data-card]")).toHaveLength(1);
  expect(id()).toBe("a");
  await act(async () => next().click());
  expect(id()).toBe("q");
  const updated = structuredClone(data);
  updated.needs[0]!.rows.unshift(row("new-plan"));
  updated.needs[0]!.count++;
  await act(async () => root!.render(createElement(FormToken.Provider, { value: "csrf-1" }, createElement(WorkView, { view: updated }))));
  expect(id()).toBe("q");
  expect(document.querySelector("[data-new-cards]")?.textContent).toBe("1 new");
  await act(async () => document.querySelector<HTMLElement>('[data-row="new-plan"] .k-row-t')!.click());
  expect(id()).toBe("new-plan");
  expect(document.querySelector("[data-new-cards]")).toBeNull();
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
  expect(id()).toBe("a");
  expect(fetch).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ method: "POST" }));
});

test("a suggested choice waits for a pick before it can be submitted", async () => {
  await mount(view());
  await act(async () => document.querySelector<HTMLElement>('[data-row="q"]')!.click());
  expect(pane().querySelector("input:checked")).toBeNull();
  const submit = pane().querySelector<HTMLButtonElement>(".k-acts button")!;
  expect(submit.disabled).toBe(true);
  await act(async () => pane().querySelector<HTMLInputElement>('input[value="fixed"]')!.click());
  expect(submit.disabled).toBe(false);
});

test("Activity follows the live projects across a filtered view and is unavailable on a sensitive page", async () => {
  const { Rail } = await import("./shell.js");
  const { NO_COUNTS } = await import("../agent-state-words.js");
  const states = ["shop", "ops"].map((name, index) => ({
    path: "/" + name, name, href: "/?project=" + name, state: "working" as const,
    counts: { ...NO_COUNTS, working: 1 }, more: index, asks: [],
    tasks: (index ? ["done", "failed"] as const : ["working", "needs-you"] as const).map(state =>
      ({ id: state, title: name + " task", href: "/t/" + state, state, line: "" })),
  }));
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  const draw = async (sensitive: boolean) => {
    const workspace = { sensitive, path: "/", projects: [], navigation: [], user: "Alex", projectStates: states } as unknown as import("../browser-workspace.js").BrowserWorkspace;
    await act(async () => root!.render(createElement(Rail, { loadPins: () => import("./pinned-leads.js"), workspace, states, current: "/shop" })));
  };
  const shortcut = () => act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: ".", metaKey: true, cancelable: true })));
  await draw(false);
  await shortcut();
  const links = () => [...document.querySelectorAll('[role="dialog"] a[href^="/t/"]')].map(one => one.getAttribute("href"));
  expect(links()).toEqual(["/t/needs-you", "/t/failed", "/t/working", "/t/done"]);
  states[0]!.tasks = [];
  await draw(false);
  expect(links()).toEqual(["/t/failed", "/t/done"]);
  await shortcut();
  expect(links()).toEqual([]);
  await draw(true);
  await shortcut();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

test("choosing a row after minimising a decision reveals its controls, and editing never pages", async () => {
  await mount(view());
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Minimise card"]')!.click());
  await act(async () => document.querySelector<HTMLElement>('[data-row="q"]')!.click());
  expect(pane().querySelector("input")!.closest("[hidden]")).toBeNull();
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Minimise card"]')!.click());
  await act(async () => document.querySelector<HTMLElement>('[data-row="q"]')!.click());
  const choice = pane().querySelector<HTMLInputElement>('[value="fixed"]')!;
  expect(choice.closest("[hidden]")).toBeNull();
  await act(async () => choice.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
  expect(pane().getAttribute("data-card")).toBe("q");
  expect(fetch).not.toHaveBeenCalled();
});

test("a decision removed by a live update advances to the next one and stays there on arrival", async () => {
  const data = view();
  await mount(data);
  await act(async () => document.querySelector<HTMLElement>('[data-row="q"]')!.click());
  const draw = async () => act(async () => root!.render(createElement(FormToken.Provider, { value: "csrf-1" }, createElement(WorkView, { view: structuredClone(data) }))));
  data.needs[0]!.rows.pop();
  data.needs[0]!.count--;
  await draw();
  expect(pane().getAttribute("data-card")).toBe("r");
  expect(new URL(window.location.href).searchParams.get("task")).toBe("r");
  data.needs[0]!.rows.unshift(row("another"));
  data.needs[0]!.count++;
  await draw();
  expect(pane().getAttribute("data-card")).toBe("r");
  expect(document.querySelector("[data-new-cards]")?.textContent).toBe("1 new");
});

test("paging away from an unanswered question keeps the person's choice for this question only", async () => {
  const data = view();
  await mount(data);
  const pick = (id: string) => act(async () => document.querySelector<HTMLElement>(`[data-row="${id}"]`)!.click());
  await pick("q");
  await act(async () => pane().querySelector<HTMLInputElement>('[value="fixed"]')!.click());
  await pick("a");
  await pick("q");
  expect(pane().querySelector<HTMLInputElement>("input:checked")?.value).toBe("fixed");
  const next = structuredClone(data);
  next.needs[0]!.rows[1]!.question!.id++;
  await act(async () => root!.render(createElement(FormToken.Provider, { value: "csrf-1" }, createElement(WorkView, { view: next }))));
  expect(pane().querySelector("input:checked")).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

test("a pending answer survives paging and a refusal returns to that question", async () => {
  let respond!: (response: Response) => void;
  vi.mocked(fetch).mockImplementation(() => new Promise<Response>(resolve => { respond = resolve; }));
  await mount(view());
  const pick = (id: string) => act(async () => document.querySelector<HTMLElement>(`[data-row="${id}"]`)!.click());
  await pick("q");
  await act(async () => pane().querySelector<HTMLInputElement>('[value="fixed"]')!.click());
  const send = () => pane().querySelector<HTMLButtonElement>(".k-acts button")!;
  await act(async () => send().click());
  await pick("a");
  await pick("q");
  expect(send().disabled).toBe(true);
  await act(async () => respond(new Response(JSON.stringify({ words: "Already answered." }), { status: 409 })));
  expect(pane().querySelector('[role="alert"]')?.textContent).toContain("Already answered.");
  expect(pane().querySelector<HTMLInputElement>("input:checked")?.value).toBe("fixed");
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("leaving the page right after an answer re-reads Work once and leaves no timer behind", async () => {
  vi.useFakeTimers();
  try {
    vi.mocked(fetch).mockImplementation(async () => new Response("", { status: 200 }));
    await mount(view());
    await act(async () => document.querySelector<HTMLElement>('[data-row="q"]')!.click());
    await act(async () => pane().querySelector<HTMLInputElement>('[value="fixed"]')!.click());
    await act(async () => pane().querySelector<HTMLButtonElement>(".k-acts button")!.click());
    expect(document.querySelector("[data-work-said]")).not.toBeNull();
    let reads = 0;
    const nudged = () => { reads++; };
    window.addEventListener(WORKSPACE_NUDGE, nudged);
    onTestFinished(() => window.removeEventListener(WORKSPACE_NUDGE, nudged));
    await act(async () => root!.unmount()); root = null;
    expect(reads).toBe(1);
    vi.runAllTimers();
    expect(reads).toBe(1);
  } finally { vi.useRealTimers(); }
});

test("a late answer leaves a new question on the same task open", async () => {
  let respond!: (response: Response) => void;
  vi.mocked(fetch).mockImplementation(() => new Promise<Response>(resolve => { respond = resolve; }));
  const data = view();
  await mount(data);
  await act(async () => document.querySelector<HTMLElement>('[data-row="q"]')!.click());
  await act(async () => pane().querySelector<HTMLInputElement>('[value="fixed"]')!.click());
  await act(async () => pane().querySelector<HTMLButtonElement>(".k-acts button")!.click());
  const next = structuredClone(data);
  next.needs[0]!.rows[1]!.question!.id++;
  await act(async () => root!.render(createElement(FormToken.Provider, { value: "csrf-1" }, createElement(WorkView, { view: next }))));
  await act(async () => respond(new Response("", { status: 200 })));
  expect(pane().getAttribute("data-card")).toBe("q");
  expect(pane().querySelector("input:checked")).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
});
