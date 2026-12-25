/**
 * Reading a page ahead (docs/plans/live-pages-and-home.md A2.1).
 *
 * A link the click handler would follow in place, to a page the server reads ahead (server/in-place.ts
 * PREFETCH_ROUTES), is read with `x-toolroll-read: prefetch` when the pointer rests on it for 65 ms, on `touchstart`
 * and on keyboard focus. The server never mints an approval nonce for such a read and never extends the session; it
 * answers 204 for anything it does not read ahead, which is simply no page here.
 *
 * What is read is data only, kept in memory: at most two reads at once, at most 20 pages, each good for 10 seconds,
 * and dropped on a change or nudge unless the workspace identifies only other task families.
 * Nothing here mounts a page: a page read ahead is shown only when the person follows its link, and then only `inert`
 * until the ordinary read confirms it (navigate.ts).
 */
import type { BrowserWorkspace } from "../browser-workspace.js";
import { isLiveDelta } from "../live-delta.js";
import { LIVE_EVENT } from "./live.js";
import { WORKSPACE_NUDGE } from "./live-task.js";
import { readPage } from "./workspace-client.js";

const PREFETCH_REST_MS = 65;
export const PREFETCH_TTL_MS = 10_000;
export const PREFETCH_MAX_PAGES = 20;
const PREFETCH_MAX_READS = 2;
/** What a page read ahead warms besides (installPrefetch): its view's chunks. */
let warm: ((page: BrowserWorkspace) => void) | null = null;

/** The addresses the server reads ahead (server/in-place.ts PREFETCH_ROUTES); the server still decides. Never an
 * opened agent (`/agents?run=`): opening one is an act (it is seen, or watched), so its page is never shown ahead. */
const READ_AHEAD = [/^\/$/, /^\/t\/[^/]+$/, /^\/projects$/, /^\/agents$/, /^\/search$/];
export function mayPrefetch(url: URL): boolean {
  // A direct Changes link includes lines for readers without JavaScript.
  if (url.pathname.startsWith("/t/") && url.searchParams.get("section") === "changes") return false;
  if (url.pathname === "/agents" && (url.searchParams.get("view") === "live" || url.searchParams.has("run"))) return false;
  return READ_AHEAD.some(pattern => pattern.test(url.pathname));
}

/** One page's key: its path and query, without the hash or the parts a page read ignores. */
function prefetchKey(url: URL): string {
  const query = new URLSearchParams(url.search);
  for (const name of ["format", "request", "draft"]) query.delete(name);
  const search = query.toString();
  return url.pathname + (search === "" ? "" : `?${search}`);
}

const pages = new Map<string, { page: BrowserWorkspace; at: number }>();
const reads = new Map<string, { stop: AbortController; done: Promise<BrowserWorkspace | null> }>();
let now: () => number = () => Date.now();

/** TESTS ONLY: a clock of the test's own. */
export function setPrefetchClock(next: () => number): () => void { const before = now; now = next; return () => { now = before; }; }

/** Whether reading ahead is on at all: not when the browser asks to save data, not in a hidden tab. */
function prefetchAllowed(): boolean {
  if (document.hidden) return false;
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  return connection?.saveData !== true;
}

/** Only /t/<root> is scoped to one family. The server redirects a version's own path
 * to that root, and readPage never follows redirects. Lists always expire. */
function dropPrefetched(delta?: unknown): void {
  if (pages.size === 0 && reads.size === 0) return;
  const tasks = !isLiveDelta(delta) ? [] : delta.kind === "task-state" ? delta.tasks : delta.kind === "task-now" ? [delta] : [];
  const affected = (key: string) => {
    if (!tasks.length || !key.startsWith("/t/")) return true;
    const url = new URL(key, window.location.origin);
    let root: string;
    try { root = decodeURIComponent(url.pathname.slice(3)); } catch { return true; }
    const version = url.searchParams.get("version");
    return tasks.some(({ rootId, taskId }) => rootId === root || taskId === root || taskId === version || rootId === version);
  };
  for (const key of pages.keys()) if (affected(key)) pages.delete(key);
  for (const [key, read] of reads) if (affected(key)) {
    reads.delete(key);
    read.stop.abort();
  }
}

/** Read `url` ahead, unless it is kept already, being read, not read ahead at all, or two reads are under way. */
export function prefetch(url: URL): void {
  if (!prefetchAllowed() || !mayPrefetch(url) || url.origin !== window.location.origin) return;
  const key = prefetchKey(url);
  const kept = pages.get(key);
  if ((kept !== undefined && now() - kept.at < PREFETCH_TTL_MS) || reads.has(key) || reads.size >= PREFETCH_MAX_READS) return;
  const stop = new AbortController();
  const done = readPage(key, "prefetch", fetch, stop.signal).then(page => {
    if (reads.get(key)?.stop !== stop) return null;
    reads.delete(key);
    if (page === null) return null;
    // Its view's chunks too (the navigator's `warm`, lazy-views.tsx), so following the link waits on no fetch a Work
    // page left out.
    warm?.(page);
    pages.delete(key);
    pages.set(key, { page, at: now() });
    while (pages.size > PREFETCH_MAX_PAGES) pages.delete(pages.keys().next().value!);
    return page;
  });
  reads.set(key, { stop, done });
}

/** What is known ahead of a click on `url`: a page read ahead (taken: it is used once), a read still under way, or
 * nothing. */
export function takePrefetched(url: URL): { page: BrowserWorkspace } | { pending: Promise<BrowserWorkspace | null> } | null {
  const key = prefetchKey(url);
  const kept = pages.get(key);
  pages.delete(key);
  if (kept !== undefined && now() - kept.at < PREFETCH_TTL_MS) return { page: kept.page };
  const read = reads.get(key);
  if (read === undefined) return null;
  return { pending: read.done.then(page => {
    if (pages.get(key)?.page !== page) return null;
    pages.delete(key);
    return page;
  }) };
}

/** TESTS ONLY: what is kept. */
export function prefetchedKeys(): string[] { return [...pages.keys()]; }

/** The listeners: which link may be read ahead is the navigator's to say (the same rules as a click it takes over). */
export function installPrefetch(linkOf: (anchor: Element) => URL | null, warmParts?: (page: BrowserWorkspace) => void): () => void {
  const warming = warmParts ?? null;
  warm = warming;
  let resting: { anchor: Element; timer: ReturnType<typeof setTimeout> } | null = null;
  const anchorOf = (target: EventTarget | null): Element | null => target instanceof Element ? target.closest("a[href]") : null;
  const ahead = (anchor: Element | null) => {
    if (anchor === null) return;
    const url = linkOf(anchor);
    if (url !== null) prefetch(url);
  };
  const rest = () => { if (resting !== null) clearTimeout(resting.timer); resting = null; };
  const over = (event: PointerEvent) => {
    if (event.pointerType === "touch") return;
    const anchor = anchorOf(event.target);
    if (anchor === resting?.anchor) return;
    rest();
    if (anchor === null) return;
    resting = { anchor, timer: setTimeout(() => { resting = null; ahead(anchor); }, PREFETCH_REST_MS) };
  };
  const out = (event: PointerEvent) => {
    if (resting === null) return;
    const to = event.relatedTarget;
    if (to instanceof Node && resting.anchor.contains(to)) return;
    rest();
  };
  const touch = (event: TouchEvent) => { ahead(anchorOf(event.target)); };
  const focus = (event: FocusEvent) => {
    const anchor = anchorOf(event.target);
    // Keyboard focus only: a pointer press focuses the link on its way to a click the navigator takes anyway.
    let keyboard = true;
    try { keyboard = anchor?.matches(":focus-visible") ?? false; } catch { /* the selector is unknown: treat as keyboard */ }
    if (keyboard) ahead(anchor);
  };
  const changed = (event: Event) => {
    const detail = (event as CustomEvent<{ room?: unknown; event?: unknown; data?: { delta?: unknown } }>).detail;
    if (detail?.room !== "workspace") return;
    if (detail.event === "change") dropPrefetched(detail.data?.delta);
    // Signed out, access taken away, or a gap in what was heard: nothing read before it is shown.
    else if (detail.event === "gone" || detail.event === "lost" || detail.event === "reload") dropPrefetched();
  };
  document.addEventListener("pointerover", over, { passive: true });
  document.addEventListener("pointerout", out, { passive: true });
  document.addEventListener("touchstart", touch, { passive: true });
  document.addEventListener("focusin", focus);
  window.addEventListener(LIVE_EVENT, changed);
  const nudge = () => dropPrefetched();
  window.addEventListener(WORKSPACE_NUDGE, nudge);
  return () => {
    rest();
    dropPrefetched();
    if (warm === warming) warm = null;
    document.removeEventListener("pointerover", over);
    document.removeEventListener("pointerout", out);
    document.removeEventListener("touchstart", touch);
    document.removeEventListener("focusin", focus);
    window.removeEventListener(LIVE_EVENT, changed);
    window.removeEventListener(WORKSPACE_NUDGE, nudge);
  };
}
