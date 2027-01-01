// @vitest-environment happy-dom
/** Parts that keep something in this tab (a steering note's draft) hydrate the server's markup exactly, and show what
 * the tab kept only once the page has hydrated (render-env.ts). The server has no tab storage, so its markup is drawn
 * before the storage is seeded, as on a real first load. */
import { act, createElement, type ReactElement } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { BrowserAgentControls, BrowserView } from "../browser-workspace.js";
import { hydrated, PagePath, pinForHydration, renderPinned, withRenderEnv } from "./render-env.js";
import { KIT_ICONS } from "../design/kit-icons.js";
import { VOCABULARY } from "../design/vocabulary.js";
import { htmlString, reactMarkup } from "../html.js";
import { kitSprite } from "../server/kit.js";
import { completeKitSprite } from "./complete-sprite.js";
import { KIcon } from "./ui/kit/k-icon.js";
import { gallery } from "../appearance.js";
import { lazyPartsReady } from "./lazy-views.js";
import { ViewHost } from "./views/index.js";
import { SteerNote, UnsentNote } from "./views/steer-composer.js";

const env = { now: Date.parse("2026-11-29T12:00:00Z"), zone: "UTC", locale: "en-US", width: 390 };
const controls: BrowserAgentControls = { send: "mailbox", words: "Takes notes between steps.", pause: null, stop: null };
let errors: string[] = [];
let roots: Root[] = [];
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  sessionStorage.clear();
  errors = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(" ")); });
});
// A root left mounted can still have work scheduled when the file's window is gone.
afterEach(async () => {
  await act(async () => { for (const root of roots) root.unmount(); });
  roots = [];
  vi.restoreAllMocks(); document.body.innerHTML = "";
});

/** The server's markup of `element`, then the tab's storage, then the browser's hydration of that markup. */
async function hydrate(element: ReactElement, saved: Record<string, string>): Promise<{ host: HTMLElement; mismatches: unknown[] }> {
  const markup = withRenderEnv(env, () => renderToString(element));
  for (const [key, value] of Object.entries(saved)) sessionStorage.setItem(key, value);
  const host = document.createElement("div");
  host.innerHTML = markup;
  document.body.append(host);
  const mismatches: unknown[] = [];
  pinForHydration(env, host, () => undefined);
  await act(async () => { roots.push(hydrateRoot(host, element, { onRecoverableError: error => { mismatches.push(error); } })); });
  // The root here is the part itself: it has committed (the app's root says so in useRenderEnvReleased).
  await act(async () => { hydrated(); });
  return { host, mismatches };
}

test.each([
  ["a saved draft", { text: "Use the staging database", key: "k-saved", submitted: false }],
  ["a submitted draft", { text: "Already sent this", key: "k-sent", submitted: true }],
])("%s hydrates the server's empty box, then shows the draft", async (_, draft) => {
  const note = createElement(SteerNote, { steer: { action: "/t/x/steer", run: 7 }, controls, back: "task" });
  const { host, mismatches } = await hydrate(note, { "toolroll:steer-draft:7": JSON.stringify(draft) });
  expect(mismatches).toEqual([]);
  expect(errors.filter(one => /hydrat|didn't match/i.test(one))).toEqual([]);
  expect(host.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe(draft.text);
  expect(host.querySelector<HTMLInputElement>('input[name="key"]')!.value).toBe(draft.key);
});

test("a note whose attempt ended hydrates as nothing, then appears with Send to the next attempt", async () => {
  const unsent = createElement(UnsentNote, { runs: [5, 6], action: "/t/x/steer-next", back: "task" });
  const { host, mismatches } = await hydrate(unsent, { "toolroll:steer-draft:6": JSON.stringify({ text: "Check the retry path", key: "k-old", submitted: false }) });
  expect(mismatches).toEqual([]);
  expect(errors.filter(one => /hydrat|didn't match/i.test(one))).toEqual([]);
  expect(host.querySelector("[data-steer-unsent]")?.getAttribute("data-steer-unsent")).toBe("6");
  expect(host.querySelector("[data-steer-unsent-text]")?.textContent).toBe("Check the retry path");
});

test("the document shares symbols across both renders and later navigation without replacing the hydrated icons", async () => {
  const icon = createElement(KIcon, { mark: VOCABULARY.status.complete });
  const markup = reactMarkup(renderToString(icon));
  const symbolId = `ki-${VOCABULARY.status.complete.web}`;
  document.body.innerHTML = htmlString(kitSprite(markup, markup));
  const first = document.getElementById(symbolId);
  expect(first).not.toBeNull();
  expect(document.querySelectorAll("symbol")).toHaveLength(1);
  completeKitSprite();
  const { host, mismatches } = await hydrate(icon, {});
  expect(mismatches).toEqual([]);
  expect(errors).toEqual([]);
  expect(document.getElementById(symbolId)).toBe(first);
  expect(document.querySelectorAll("symbol")).toHaveLength(Object.keys(KIT_ICONS).length);
  for (const name of Object.keys(KIT_ICONS)) expect(document.getElementById("ki-" + name)).not.toBeNull();
  expect(document.querySelector(host.querySelector("use")!.getAttribute("href")!)).toBe(first);
});

test.each(["settings-area", "welcome"] as const)("%s hydrates the preloaded picker with the server choice", async kind => {
  const settings = gallery({ theme: "night-ferry", scheme: "auto", interface: "classic", accent: "theme" });
  const view: BrowserView = kind === "welcome" ? { kind, gallery: settings } as BrowserView : {
    kind, group: "general", title: "General", said: null, problem: null, jump: [], askedSection: null,
    sections: [{ id: "appearance", title: "Appearance", items: [], gallery: settings }],
  };
  await lazyPartsReady({ view });
  const { host, mismatches } = await hydrate(createElement(ViewHost, { view, csrf: "csrf" }), {});
  expect(host.querySelectorAll('[role="radio"][aria-checked="true"]')).toHaveLength(1);
  expect(mismatches).toEqual([]);
  expect(errors.filter(one => /hydrat|didn't match/i.test(one))).toEqual([]);
});


test("Keyboard Shortcuts releases the pinned render so shared sheet controls can install", async () => {
  const { SettingsHomeView } = await import("./views/settings-home-view.js");
  const facts = { name: "alex", operator: true, approver: true } as import("../settings-data.js").SettingsFacts;
  const { mismatches } = await hydrate(createElement(PagePath.Provider, { value: "/settings?section=shortcuts" },
    createElement(SettingsHomeView, { group: "hub", facts })), {});
  expect(mismatches).toEqual([]);
  expect(renderPinned()).toBe(false);
});
