// @vitest-environment happy-dom
/**
 * Settings → Models' role menus, read when needed (models-menus.ts): the page draws each role's current choice only, the
 * full menus are fetched when opened, and More agents / Fewer agents swaps them in place. Every unsaved choice, typed
 * model id and the filter survive the switch both ways, and the form then posts exactly those choices.
 */
import { act, createElement } from "react";
import { createRoot, hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ModelsMenus, ModelsView } from "../../settings-data.js";
import { choiceLabel, menuGroups } from "./models-menus.js";
import { ModelsPageView } from "./settings-pages-view.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CLAUDE = { label: "Claude", options: [{ value: "sonnet", label: "Sonnet", isNew: false }, { value: "opus", label: "Opus", isNew: false }] };
const CODEX = { label: "Codex", options: [{ value: "gpt-5", label: "GPT-5", isNew: false }] };
const SHORT: ModelsMenus = { scope: "installation", agents: { all: false, hidden: 1 }, providers: { claude: CLAUDE }, roles: { plan: ["claude"], build: ["claude"], review: ["claude"] } };
const ALL: ModelsMenus = { scope: "installation", agents: { all: true, hidden: 1 }, providers: { claude: CLAUDE, codex: CODEX }, roles: { plan: ["claude", "codex"], build: ["claude", "codex"], review: ["claude", "codex"] } };

const role = (key: string, label: string, current: string) => ({
  key, label, current, words: current === "" ? "Not set" : "Claude · sonnet", unset: "Not set", tier: false,
  // As the page draws it: the current choice only.
  groups: current === "" ? [] : [{ label: "Claude", provider: "claude", options: [CLAUDE.options[0]!] }],
});
const VIEW = {
  runtimes: [], watch: { on: false }, roles: [role("plan", "Planner", "claude|sonnet"), role("build", "Builder", ""), role("review", "Reviewer", "claude|sonnet")],
  agents: { all: false, hidden: 1 }, menusLater: true, chat: null, fresh: [], csrf: "t", canManage: true, said: null, problem: null,
  scope: { value: "installation", label: "All projects", options: [{ value: "installation", label: "All projects" }], digest: "d".repeat(64) },
  inUse: null, presets: [], newer: [], preview: null, unresolved: null,
  sizing: { small: "", routine: "", large: "", risky: "", classifier: "" }, routing: "", recent: [], waiting: [],
} as unknown as ModelsView;
const props = { view: VIEW, projects: [], repo: "installation", providerKeys: [], openrouter: null, advancedOn: false, said: null, problem: null };

let root: Root | null = null, host: HTMLElement, fetched: string[];
beforeEach(() => {
  fetched = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    fetched.push(url);
    return new Response(JSON.stringify(url.includes("agents=all") ? ALL : SHORT), { status: 200, headers: { "content-type": "application/json" } });
  }));
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const settle = async () => { for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); }); };
const select = (key: string) => host.querySelector<HTMLSelectElement>(`#role-${key}`)!;
const options = (key: string) => [...select(key).options].map(one => one.value);
const setValue = (el: HTMLInputElement | HTMLSelectElement, value: string, event: "input" | "change") => {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event(event, { bubbles: true }));
};
const choose = (key: string, value: string) => act(() => setValue(select(key), value, "change"));
const agentsLink = () => [...host.querySelectorAll("a")].find(one => /^(More|Fewer) agents$/.test(one.textContent ?? ""))!;
const filter = () => host.querySelector<HTMLInputElement>('input[name="filter"]')!;
const posted = () => {
  const form = select("plan").closest("form")!;
  const data = new FormData(form);
  return { plan: data.getAll("plan"), build: data.getAll("build"), review: data.getAll("review") };
};

test("the page draws the current choice only; the menus load when opened", async () => {
  const drawn = renderToString(createElement(ModelsPageView, props));
  expect(drawn).toContain('value="claude|sonnet"');
  expect(drawn).not.toContain('value="claude|opus"');
  expect(drawn).toContain("More agents");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(createElement(ModelsPageView, props)));
  expect(fetched).toEqual([]);
  const details = host.querySelector("details")!;
  act(() => { details.open = true; details.dispatchEvent(new Event("toggle")); });
  expect(host.textContent).toContain("Loading models…");
  await settle();
  expect(fetched).toEqual(["/settings/models/menus?scope=installation&agents=short"]);
  expect(host.textContent).not.toContain("Loading models…");
  expect(options("build")).toEqual(["clear", "claude|sonnet", "claude|opus", "claude|__custom__"]);
});

test("More agents and Fewer agents keep every unsaved choice, typed model id and the filter; saving posts them", async () => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(createElement(ModelsPageView, props)));
  const before = window.location.href;

  // Opened through More agents: the full menus come in place, no page load.
  expect(agentsLink().textContent).toBe("More agents");
  act(() => { agentsLink().click(); });
  await settle();
  expect(window.location.href).toBe(before);
  expect(fetched).toEqual(["/settings/models/menus?scope=installation&agents=all"]);
  expect(options("plan")).toContain("codex|gpt-5");

  choose("build", "claude|opus");
  choose("plan", "codex|gpt-5");
  choose("review", "codex|__custom__");
  const custom = host.querySelector<HTMLInputElement>("#role-review-custom")!;
  act(() => setValue(custom, "gpt-6-preview", "input"));
  act(() => setValue(filter(), "opus", "input"));

  const check = () => {
    expect(select("build").value).toBe("claude|opus");
    expect(select("plan").value).toBe("codex|gpt-5");
    expect(select("review").value).toBe("codex|__custom__");
    expect(host.querySelector<HTMLInputElement>("#role-review-custom")!.value).toBe("gpt-6-preview");
    expect(filter().value).toBe("opus");
    expect(posted()).toEqual({ plan: ["codex|gpt-5"], build: ["claude|opus"], review: ["codex|gpt-6-preview"] });
  };
  check();

  // Fewer agents: Codex leaves the menus, but the choices made from it stay chosen under their own names.
  act(() => { agentsLink().click(); });
  await settle();
  expect(agentsLink().textContent).toBe("More agents");
  expect(fetched).toEqual(["/settings/models/menus?scope=installation&agents=all", "/settings/models/menus?scope=installation&agents=short"]);
  expect([...select("plan").options].find(one => one.value === "codex|gpt-5")?.textContent).toBe("Codex · GPT-5");
  check();

  // And back: nothing is fetched again, nothing is lost.
  act(() => { agentsLink().click(); });
  await settle();
  expect(agentsLink().textContent).toBe("Fewer agents");
  expect(fetched).toHaveLength(2);
  check();
});

test("a menus read that fails says so and can be tried again", async () => {
  let fail = true;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    fetched.push(url);
    return fail ? new Response("", { status: 500 }) : new Response(JSON.stringify(SHORT), { status: 200 });
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(createElement(ModelsPageView, props)));
  act(() => { filter().dispatchEvent(new FocusEvent("focusin", { bubbles: true })); });
  await settle();
  expect(host.textContent).toContain("Models couldn't load.");
  fail = false;
  const retry = [...host.querySelectorAll("button")].find(one => one.textContent === "Try again")!;
  act(() => { retry.click(); });
  await settle();
  expect(host.textContent).not.toContain("Models couldn't load.");
  expect(options("build")).toContain("claude|opus");
});

test("the drawn page hydrates as drawn", async () => {
  host = document.createElement("div");
  host.innerHTML = renderToString(createElement(ModelsPageView, props));
  document.body.appendChild(host);
  const mismatch = vi.fn();
  act(() => { root = hydrateRoot(host, createElement(ModelsPageView, props), { onRecoverableError: mismatch }); });
  await settle();
  expect(mismatch).not.toHaveBeenCalled();
  expect(select("plan").value).toBe("claude|sonnet");
});

test("menuGroups rebuilds a role's menu from the shared list, and a dropped choice keeps its name", () => {
  expect(menuGroups(ALL, "plan").map(one => one.provider)).toEqual(["claude", "codex"]);
  expect(menuGroups(ALL, "unknown")).toEqual([]);
  const known = menuGroups(ALL, "plan");
  expect(choiceLabel("codex|gpt-5", known)).toBe("Codex · GPT-5");
  expect(choiceLabel("codex|__custom__", known)).toBe("Codex · Other model…");
  expect(choiceLabel("pi|some-model", known)).toBe("pi · some-model");
});
