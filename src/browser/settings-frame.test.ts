// @vitest-environment happy-dom
/** The settings frame's sidebar (docs/plans/settings-revamp.md S2): a sensitive page keeps the same slots as any other
 * page — the live parts become static text, with no states, no forms and no summary room — and the project picker
 * names the session's open project. */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { NO_COUNTS } from "../agent-state-words.js";
import type { BrowserWorkspace } from "../browser-workspace.js";
import { currentProjectOf } from "./app.js";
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
  const ordinary = renderToStaticMarkup(createElement(Rail, { workspace: live, states: live.projectStates ?? null, current: "/r/shop" }));
  const quiet = renderToStaticMarkup(createElement(Rail, { workspace: sensitive, states: null, current: "/r/shop" }));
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
  expect(renderToStaticMarkup(createElement(Rail, { workspace: sensitive, states: null, current: "/r/shop" }))).toMatch(/aria-current="true" title="shop"/);
});
