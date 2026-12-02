// @vitest-environment happy-dom
/** A first visit's typefaces (src/late-fonts.ts): the head marks the document unless the browser says it has them; after
 * hydration they are fetched without going on screen, the cookie then says so, and they go on screen with the next page. */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { FONT_FACES_CSS, FONT_WAIT_ATTRIBUTE, FONT_WAIT_SCRIPT } from "../late-fonts.js";

const clearCookie = () => { document.cookie = "so-fonts=; Max-Age=0; Path=/"; };
let loads: string[];
let finish: () => void;

beforeEach(() => {
  vi.resetModules();
  clearCookie();
  document.documentElement.removeAttribute(FONT_WAIT_ATTRIBUTE);
  loads = [];
  const done = new Promise<void>(resolve => { finish = resolve; });
  Object.defineProperty(document, "fonts", { configurable: true, value: { load: (face: string) => { loads.push(face); return done.then(() => []); }, addEventListener() {} } });
});
afterEach(clearCookie);

test("the head marks the document only when the typefaces aren't known to be cached", () => {
  // The head script ships as a string the page runs inline; the test runs that same string.
  const runHead = new Function(FONT_WAIT_SCRIPT); // oxlint-disable-line typescript/no-implied-eval -- runs the inline head script exactly as shipped
  runHead();
  expect(document.documentElement.hasAttribute(FONT_WAIT_ATTRIBUTE)).toBe(true);
  document.documentElement.removeAttribute(FONT_WAIT_ATTRIBUTE);
  document.cookie = "so-fonts=1; Path=/";
  runHead();
  expect(document.documentElement.hasAttribute(FONT_WAIT_ATTRIBUTE)).toBe(false);
});

test("after hydration the typefaces are fetched off screen, remembered, and shown with the next page", async () => {
  const { fetchLateFonts, showLateFonts } = await import("./late-fonts.js");
  document.documentElement.setAttribute(FONT_WAIT_ATTRIBUTE, "");
  // Nothing fetched yet: the next page can't show them.
  showLateFonts();
  expect(document.documentElement.hasAttribute(FONT_WAIT_ATTRIBUTE)).toBe(true);
  fetchLateFonts();
  fetchLateFonts();
  expect(loads).toEqual(["400 1em Geist", "500 1em Geist", "600 1em Geist", '400 1em "Geist Mono"', '500 1em "Geist Mono"', '600 1em "Geist Mono"']);
  // Still off screen while they arrive, and once they have: a swap under the reader's eyes would move the text.
  finish();
  for (let i = 0; i < 5; i++) await Promise.resolve();
  expect(document.cookie).toContain("so-fonts=1");
  expect(document.documentElement.hasAttribute(FONT_WAIT_ATTRIBUTE)).toBe(true);
  showLateFonts();
  expect(document.documentElement.hasAttribute(FONT_WAIT_ATTRIBUTE)).toBe(false);
});

test("a page that painted in Geist fetches nothing", async () => {
  const { fetchLateFonts } = await import("./late-fonts.js");
  fetchLateFonts();
  expect(loads).toEqual([]);
});

test("the sheet's faces: every weight of both families, never blocking the paint, each with its metric-compatible fallback", () => {
  for (const family of ["Geist", "Geist Mono"]) for (const weight of [400, 500, 600]) {
    const file = `/fonts/${family === "Geist" ? "geist-sans" : "geist-mono"}-${weight}.woff2`;
    expect(FONT_FACES_CSS).toContain(`@font-face{font-family:"${family}";font-style:normal;font-weight:${weight};font-display:swap;src:url("${file}") format("woff2")}`);
  }
  expect(FONT_FACES_CSS).toMatch(/@font-face\{font-family:"Geist Fallback";src:local\("Arial"\)[^}]*size-adjust:[^}]*ascent-override:[^}]*descent-override:[^}]*line-gap-override:/);
  expect(FONT_FACES_CSS).toMatch(/@font-face\{font-family:"Geist Mono Fallback";src:local\("Menlo"\)[^}]*size-adjust:/);
  expect(FONT_FACES_CSS).toContain(`html[${FONT_WAIT_ATTRIBUTE}]{--so-font-sans:ui-sans-serif`);
});
