// @vitest-environment happy-dom
/** The settings frame's sidebar (docs/plans/settings-revamp.md S2): a sensitive page keeps the same slots as any other
 * page — the live parts become static text, with no states, no forms and no summary room — and the project picker
 * names the session's open project. */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { NO_COUNTS } from "../agent-state-words.js";
import type { BrowserWorkspace } from "../browser-workspace.js";
import { currentProjectOf, isKitPage, WorkspaceApp } from "./app.js";
import { withRenderEnv } from "./render-env.js";
import { Rail } from "./shell.js";

const shop = { name: "shop", path: "/r/shop", href: "/tasks?project=%2Fr%2Fshop", knowledgeHref: "/settings/knowledge?repo=%2Fr%2Fshop" };
const ops = { name: "ops", path: "/r/ops", href: "/tasks?project=%2Fr%2Fops", knowledgeHref: "/settings/knowledge?repo=%2Fr%2Fops" };
const workspace = (over: Partial<BrowserWorkspace>): BrowserWorkspace => ({
  version: 1, path: "/settings/retention", title: "Retention", user: "alex", csrf: "c", sensitive: false, refreshUrl: "/settings/retention", receipt: null,
  projects: [shop, ops], crew: [], crewTruncated: false, conversation: null, focus: null, result: null, catchUp: null, controls: null, notices: [],
  navigation: [{ label: "Settings", href: "/settings", active: true }], openProject: "/r/shop", ...over,
});
const live = workspace({
  projectStates: [{ path: "/r/shop", name: "shop", href: shop.href, state: "needs-you", counts: { ...NO_COUNTS, "needs-you": 2 }, tasks: [], more: 0, asks: [] }],
  fresh: { minutes: 9, forget: "/session/forget-password" },
  needsYouByProject: [{ path: "/r/shop", count: 2 }],
});
const sensitive = workspace({ sensitive: true });

function rows(markup: string): string[] {
  const host = document.createElement("div");
  host.innerHTML = markup;
  return [...host.querySelectorAll("a[href], summary, button")].filter(el => el.closest("[data-live]") === null)
    .map(el => `${el.tagName.toLowerCase()} ${el.getAttribute("href") ?? ""} ${(el.textContent ?? "").trim()}`);
}

test("a sensitive page keeps the same slots: project names as text, no live counts, no forms but sign-out", () => {
  const ordinary = renderToStaticMarkup(createElement(Rail, { loadPins: () => import("./pinned-leads.js"), workspace: live, states: live.projectStates ?? null, current: "/r/shop" }));
  const quiet = renderToStaticMarkup(createElement(Rail, { loadPins: () => import("./pinned-leads.js"), workspace: sensitive, states: null, current: "/r/shop" }));
  expect(rows(quiet)).toEqual(rows(ordinary));
  expect(quiet).toMatch(/data-live="true" data-sidebar-slot="projects"/);
  expect(quiet).toContain(">shop<");
  expect(quiet).not.toContain("need you");
  expect(ordinary).toContain('aria-label="2 need you"');
  expect(quiet.match(/<form/g)?.length).toBe(1);
  expect(quiet).not.toContain("forget-password");
  expect(ordinary).toContain("forget-password");
});

test("the rail names the open project; a page about another project names that one", () => {
  expect(currentProjectOf(workspace({}))?.name).toBe("shop");
  expect(currentProjectOf(workspace({ path: "/settings/tools?repo=%2Fr%2Fops" }))?.name).toBe("ops");
  expect(currentProjectOf(workspace({ openProject: null }))).toBeUndefined();
  expect(currentProjectOf(workspace({ openProject: "/r/gone" }))).toBeUndefined();
  expect(renderToStaticMarkup(createElement(Rail, { loadPins: () => import("./pinned-leads.js"), workspace: sensitive, states: null, current: "/r/shop" }))).toMatch(/aria-current="true" title="shop"/);
});

test("the page owns its scope, including an explicit all-projects view", () => {
  const page = (view: unknown) => workspace({ path: "/", view: view as NonNullable<BrowserWorkspace["view"]> });
  for (const kind of ["work", "archive"]) {
    expect.soft(currentProjectOf(page({ kind, project: null }))).toBeUndefined();
    expect.soft(currentProjectOf(page({ kind, project: ops.path }))).toEqual(ops);
  }
  expect.soft(currentProjectOf(page({ kind: "agents", selected: null }))).toBeUndefined();
  expect.soft(currentProjectOf(workspace({ path: "/chat", conversation: { project: null } as BrowserWorkspace["conversation"] }))).toBeUndefined();
  expect.soft(currentProjectOf(page({ kind: "roadmap", board: { board: { repo: ops.path } }, query: { repo: null } }))).toEqual(ops);
});

test("the phone identifies the view even under another navigation destination and links details back to their list", () => {
  const check = (path: string, title: string, view: unknown, name: string, back?: string) => {
    const initial = workspace({ path, title, view: view as NonNullable<BrowserWorkspace["view"]> });
    expect.soft(isKitPage(initial)).toBe(true);
    const host = document.createElement("div");
    host.innerHTML = withRenderEnv({ width: 390, now: 0, zone: "UTC", locale: "en-US" }, () => renderToStaticMarkup(createElement(WorkspaceApp, { initial })));
    const header = host.querySelector(".so-ph")!;
    expect.soft(header.textContent).toContain(name);
    expect.soft(header.querySelector('a[aria-label="Back"]')?.getAttribute("href")).toBe(back);
  };
  check("/agents", "Agents", { kind: "agents", selected: null }, "Agents");
  check("/agents?view=live", "Agents", { kind: "agents", live: true }, "Live", "/agents");
  check("/archive", "Archive", { kind: "archive", project: null }, "Archive");
  check("/roadmap", "Roadmap", { kind: "roadmap", board: { board: { name: "Summer launch", repo: null } }, query: { repo: null } }, "Summer launch");
  check("/roadmap/rm-1", "rm-1 · Launch", { kind: "roadmap-item", detail: { item: { id: "rm-1" } } }, "rm-1", "/roadmap");
});
