/**
 * What a render may read of the world beyond its workspace: the time, the viewer's time zone, locale and viewport width.
 *
 * The console draws a page twice from one workspace: on the server (browser/ssr.tsx, so the first visit paints before
 * any script arrives) and in the browser, which hydrates that markup. Both renders must produce the same markup, so
 * while either runs, these read the values the server pinned and wrote into the page (the mount's `data-render`), never
 * the clock or the browser's own settings. Once the page has hydrated (app.tsx), they read the live values again, and
 * the app renders once more with them.
 *
 * Only a synchronous render pins: the server's renderToString runs to completion without yielding, so one request's
 * values never reach another's render.
 */
import { createContext, useContext, useLayoutEffect, useState, type Dispatch, type SetStateAction } from "react";
import { viewerZone } from "../when.js";

/** `width`: the viewport width (CSS px) the render lays out for, as the browser last said (rememberViewport). */
export type RenderEnv = { now: number; zone: string; locale: string; width: number };

/** Rendering on the server (ssr.tsx): no page, no browser storage, and nothing kept between renders. */
export const ON_SERVER = typeof window === "undefined";

let pinned: RenderEnv | null = null;

/** Run `render` with the time, zone, locale and width fixed to `env`. Nested pins are refused (one render at a time). */
export function withRenderEnv<T>(env: RenderEnv, render: () => T): T {
  if (pinned !== null) throw new Error("withRenderEnv: a render is already pinned");
  pinned = env;
  try { return render(); } finally { pinned = null; }
}
/**
 * Pin for the browser's hydration of `mount`, until all of it has hydrated: React hydrates the root first and each
 * Suspense boundary the server drew in a later pass, so the env is let go only once the root and every boundary (one
 * `<!--$-->` mark each in the server's markup, a `HydrationMark` inside each) have committed. Then `released` runs.
 */
export function pinForHydration(env: RenderEnv, mount: Node, released: () => void): void {
  pinned = env;
  let boundaries = 0;
  const walker = mount.ownerDocument!.createTreeWalker(mount, 128 /* NodeFilter.SHOW_COMMENT */);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) if ((node as Comment).data === "$" || (node as Comment).data === "$!") boundaries++;
  hydration = { waiting: boundaries + 1, released, then: [] };
}
let hydration: { waiting: number; released: () => void; then: (() => void)[] } | null = null;
/** The root, or one Suspense boundary, has hydrated (app.tsx, HydrationMark). */
export function hydrated(): void {
  if (hydration === null || --hydration.waiting > 0) return;
  const { released, then } = hydration;
  hydration = null;
  pinned = null;
  released();
  for (const one of then) one();
}
/** Let go now: React reported a mismatch and draws that part afresh, so a boundary may never say it hydrated. */
export function releaseHydration(): void {
  if (hydration === null) return;
  hydration.waiting = 1;
  hydrated();
}
/** Run `after` once the page has hydrated in full (at once when nothing is hydrating): what touches the server's markup
 * from outside React (localizing times, a page's own script) waits until React has adopted all of it. */
export function whenHydrated(after: () => void): void {
  if (hydration === null) after(); else hydration.then.push(after);
}
/** Inside every Suspense boundary the server may draw: says when that boundary has hydrated. Renders nothing. */
export function HydrationMark(): null {
  useLayoutEffect(hydrated, []);
  return null;
}
export const renderPinned = (): boolean => pinned !== null;

/** The time a render shows ("4m ago", "Yesterday 16:39"). */
export function renderNow(): Date { return new Date(pinned?.now ?? Date.now()); }
export function renderNowMs(): number { return pinned?.now ?? Date.now(); }
/** The viewer's time zone. */
export function renderZone(): string { return pinned?.zone ?? viewerZone(); }
/** The viewer's locale for clock words (toLocaleTimeString); undefined is the browser's own. */
export function renderLocale(): string | undefined { return pinned?.locale; }

/** A clock time ("16:39" or "4:39 PM", as the viewer's locale writes it) in the viewer's zone. */
export function clockWords(at: number | Date): string {
  return new Date(at).toLocaleTimeString(renderLocale(), { hour: "2-digit", minute: "2-digit", timeZone: renderZone() });
}
/** "Tue 16:39": a weekday and a clock time in the viewer's zone. */
export function weekdayClockWords(at: number | Date): string {
  return new Date(at).toLocaleString(renderLocale(), { weekday: "short", hour: "2-digit", minute: "2-digit", timeZone: renderZone() });
}
/** Whether two moments fall on the same calendar day in the viewer's zone. */
export function sameDay(a: number | Date, b: number | Date): boolean {
  const day = (at: number | Date) => new Date(at).toLocaleDateString("en-US", { year: "numeric", month: "numeric", day: "numeric", timeZone: renderZone() });
  return day(a) === day(b);
}

/** Whether a width media query matches: against the pinned width while a render is pinned (the server's, the hydrating
 * one), else the browser's own. A pinned render reads only `(max-width: Npx)` and `(min-width: Npx)`, joined by "and". */
export function renderMatches(query: string): boolean {
  if (pinned !== null) return widthMatches(query, pinned.width);
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(query).matches;
}
export function widthMatches(query: string, width: number): boolean {
  return query.split(/\s+and\s+/).every(part => {
    const match = /^\(\s*(max|min)-width:\s*(\d+(?:\.\d+)?)px\s*\)$/.exec(part.trim());
    if (match === null) return false;
    return match[1] === "max" ? width <= Number(match[2]) : width >= Number(match[2]);
  });
}

/** The pathname of a workspace path ("/t/x?tab=result" -> "/t/x"), without reading the page's own address. */
export function pathnameOf(path: string): string {
  try { return new URL(path, "http://console.invalid").pathname; } catch { return path.split(/[?#]/)[0] ?? path; }
}
/** The page's own address (pathname and query) as its workspace says it (WorkspaceApp provides it): what a render reads
 * instead of `window.location`, so the server's render and the browser's draw the same. */
export const PagePath = createContext<string | null>(null);
export function usePagePath(): string {
  const path = useContext(PagePath);
  return path ?? (typeof window === "undefined" ? "/" : window.location.pathname + window.location.search);
}
/** The query of a workspace path, without reading the page's own address. */
export function searchOf(path: string): URLSearchParams {
  try { return new URL(path, "http://console.invalid").searchParams; } catch { return new URLSearchParams(); }
}

/** The cookie the browser keeps its time zone in, so the server draws the next page's times in it (workspace-ssr.ts). */
export const ZONE_COOKIE = "so-tz";
/** Remember this browser's time zone for the server's next render of a page. */
export function rememberZone(): void {
  try {
    const value = encodeURIComponent(viewerZone());
    if (document.cookie.split(/;\s*/).includes(`${ZONE_COOKIE}=${value}`)) return;
    document.cookie = `${ZONE_COOKIE}=${value}; Path=/; Max-Age=31536000; SameSite=Strict${window.location.protocol === "https:" ? "; Secure" : ""}`;
  } catch { /* Cookies off: the server draws times in UTC and the page redraws them in this zone. */ }
}
/** The cookie the browser keeps its viewport width in, so the server lays out the next page for it (workspace-ssr.ts). */
export const WIDTH_COOKIE = "so-vw";
/** Remember this browser's viewport width (now, and whenever it changes) for the server's next render of a page. */
export function rememberViewport(): void {
  const save = () => {
    try {
      const value = String(Math.round(window.innerWidth));
      if (document.cookie.split(/;\s*/).includes(`${WIDTH_COOKIE}=${value}`)) return;
      document.cookie = `${WIDTH_COOKIE}=${value}; Path=/; Max-Age=31536000; SameSite=Strict${window.location.protocol === "https:" ? "; Secure" : ""}`;
    } catch { /* Cookies off: the server guesses the width from the browser's name. */ }
  };
  save();
  let queued = false;
  window.addEventListener("resize", () => { if (queued) return; queued = true; setTimeout(() => { queued = false; save(); }, 500); }, { passive: true });
}
/** Whether a pinned env reads differently from this browser's own (its zone, or its locale's clock words). */
export function differsFromBrowser(env: RenderEnv, width?: number): boolean {
  try { return env.zone !== viewerZone() || env.locale !== Intl.DateTimeFormat().resolvedOptions().locale || env.width !== (width ?? Math.round(window.innerWidth)); } catch { return true; }
}

/** State a render pinned to the server's env can't know (browser storage, a fresh random key): it starts as `pinned()`
 * there, so the hydrating render matches the server's markup, and becomes `browser()` as soon as the page has hydrated;
 * a render in a page that was not drawn by the server starts with `browser()` at once. */
export function useBrowserState<T>(pinned: () => T, browser: () => T): [T, Dispatch<SetStateAction<T>>] {
  const [hydrating] = useState(renderPinned);
  const [value, setValue] = useState(() => hydrating ? pinned() : browser());
  useLayoutEffect(() => { if (hydrating) setValue(browser()); }, []);
  return [value, setValue];
}
