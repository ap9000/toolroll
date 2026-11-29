// @vitest-environment happy-dom
/**
 * The Settings pages' behaviour in both forms a page can get it (docs/plans/task-page-in-app.md §5): the models page's
 * search box as the page script string (`modelsScript`) and as the app's version (`modelFilterWork`), one table for
 * both; the overview's old anchors from the one table both read. The app's listeners end when the page is replaced.
 */
import { afterEach, describe, expect, test } from "vitest";
import { modelsScript } from "../../models-ui.js";
import { HUB_ANCHOR_SCRIPT, HUB_ANCHORS } from "../../settings-groups-ui.js";
import { hubAnchorTarget, modelFilterWork } from "./settings.js";

const PAGE = `<div class="models"><form class="role"><input data-model-filter hidden>` +
  `<select><optgroup label="Anthropic"><option value="opus">Opus</option><option value="sonnet" selected>Sonnet</option></optgroup>` +
  `<optgroup label="OpenAI"><option value="gpt-5">GPT-5</option><option value="o4">o4 mini</option></optgroup></select></form></div>`;
const shown = () => [...document.querySelectorAll("option")].map(option => option.value);
const type = (words: string) => {
  const search = document.querySelector<HTMLInputElement>("[data-model-filter]")!;
  search.value = words;
  search.dispatchEvent(new Event("input"));
};

let stop: (() => void) | null = null;
afterEach(() => { stop?.(); stop = null; document.body.innerHTML = ""; });

describe.each([
  ["the page script string", () => { new Function(modelsScript())(); return () => undefined; }],
  ["the app", () => { const page = new AbortController(); modelFilterWork(page.signal); return () => page.abort(); }],
] as const)("the models page's search box: %s", (_, start) => {
  test("shows the box and narrows each list to the matches, keeping the chosen model", () => {
    document.body.innerHTML = PAGE;
    stop = start();
    expect(document.querySelector<HTMLInputElement>("[data-model-filter]")!.hidden).toBe(false);
    type("gpt");
    expect(shown()).toEqual(["sonnet", "gpt-5"]);
    expect(document.querySelector("select")!.value).toBe("sonnet");
    type("mini");
    expect(shown()).toEqual(["sonnet", "o4"]);
    type("");
    expect(shown()).toEqual(["opus", "sonnet", "gpt-5", "o4"]);
  });
});

test("the app's box stops with its page, and a redrawn page gets its box again", () => {
  document.body.innerHTML = PAGE;
  const page = new AbortController();
  modelFilterWork(page.signal);
  document.body.innerHTML = PAGE;
  window.dispatchEvent(new Event("standing-orders:workspace-rendered"));
  type("gpt");
  expect(shown()).toEqual(["sonnet", "gpt-5"]);
  page.abort();
  type("opus");
  expect(shown()).toEqual(["sonnet", "gpt-5"]);
});

test("an old overview anchor leads where the page script sends it, from the same table", () => {
  expect(HUB_ANCHOR_SCRIPT).toContain(JSON.stringify(HUB_ANCHORS));
  for (const [anchor, page] of Object.entries(HUB_ANCHORS)) expect(hubAnchorTarget(`#${anchor}`)).toBe(page);
  for (const hash of ["", "#", "#models", "#constructor", "#__proto__", "#%E0%A4%A"]) expect(hubAnchorTarget(hash), hash).toBeNull();
});
