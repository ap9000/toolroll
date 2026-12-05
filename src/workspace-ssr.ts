/**
 * A page's first render on the server: the console draws the same React workspace the browser bundle draws
 * (src/browser/ssr.tsx, bundled for Node as dist/ssr-workspace.js) into the document, so a first visit paints the page
 * before any script has arrived, and the browser hydrates that markup (src/browser/app.tsx) rather than drawing it
 * again.
 *
 * The bundle loads once, at the first page, from this installation's own dist (the source checkout's dist for tests and
 * development, after a build). Where it is missing or fails, a page is sent as before and the browser renders it
 * afresh. The render reads only the request's own workspace and the env pinned here (the time, the
 * viewer's zone from the browser's own cookie, the locale from Accept-Language), and the document goes out no-store:
 * nothing of one viewer's page reaches another's (src/browser/ssr.test.ts).
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { createElement, Fragment as ReactFragment, ReactElement } from 'react';
import type { BrowserFocusTask, BrowserStepUp, BrowserWorkspace } from './browser-workspace.js';
import { html, reactMarkup, type Html } from './html.js';

/** What the page's two renders read beyond the workspace (src/browser/render-env.ts RenderEnv). */
export type RenderEnv = { now: number; zone: string; locale: string; width: number };
/** The viewer, as the request tells it: what the render may know of the browser it draws for. */
export type Viewer = { zone: string; locale: string; width: number };
type Renderer = {
  renderWorkspace(workspace: BrowserWorkspace, env: RenderEnv): string;
  renderViewMarkup?: (view: NonNullable<BrowserWorkspace['view']>, csrf: string, env: RenderEnv, options?: { passwordless?: boolean; fastActs?: readonly string[]; stepUp?: BrowserStepUp; localStepUp?: string }) => string;
  renderFocusTaskMarkup?: (focus: BrowserFocusTask, csrf: string, env: RenderEnv, options?: { passwordless?: boolean; fastActs?: readonly string[]; stepUp?: BrowserStepUp; localStepUp?: string }) => string;
  createElement?: (...args: unknown[]) => ReactElement;
  renderToStaticMarkup?: (element: ReactElement) => string;
};

/** undefined: not looked for yet; null: missing or failed to load (pages go without a server render, as before). */
let renderer: Renderer | null | undefined;

/** The renderer, loaded at the first page that needs it: from beside the compiled server, else (a source checkout)
 * from its dist. Loaded synchronously (an ES module without top-level await), so whether a page is drawn here depends
 * only on the installation, never on timing. */
function loadRenderer(): Renderer | null {
  if (renderer !== undefined) return renderer;
  renderer = null;
  const here = dirname(fileURLToPath(import.meta.url));
  for (const path of [join(here, 'ssr-workspace.js'), join(here, '..', 'dist', 'ssr-workspace.js')]) {
    if (!existsSync(path)) continue;
    try {
      const loaded = createRequire(import.meta.url)(path) as Partial<Renderer>;
      if (typeof loaded.renderWorkspace === 'function') renderer = loaded as Renderer;
    } catch { /* Pages go without a server render, as before. */ }
    break;
  }
  return renderer;
}

/** Load the renderer ahead of the first page (the console's start calls this once it listens). */
export function warmWorkspaceRenderer(): void { loadRenderer(); }

const STRICT = process.env['VITEST'] !== undefined;

const ZONE = /^[A-Za-z0-9_+\-/]{1,64}$/;
/** The viewer's time zone, as their browser remembered it (render-env.ts rememberZone); UTC when absent or unknown. */
export function zoneOf(cookie: string | undefined): string {
  const raw = /(?:^|;\s*)so-tz=([^;]{1,200})/.exec(cookie ?? '')?.[1];
  if (raw === undefined) return 'UTC';
  let zone: string;
  try { zone = decodeURIComponent(raw); } catch { return 'UTC'; }
  if (!ZONE.test(zone)) return 'UTC';
  try { return new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone; } catch { return 'UTC'; }
}
/** The viewer's locale, as the browser's own (its first Accept-Language), for clock words; en-US when unreadable. */
export function localeOf(acceptLanguage: string | undefined): string {
  const first = (acceptLanguage ?? '').split(',')[0]?.split(';')[0]?.trim() ?? '';
  if (!/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8}){0,4}$/.test(first)) return 'en-US';
  try { return new Intl.DateTimeFormat(first).resolvedOptions().locale; } catch { return 'en-US'; }
}

/** The viewport width the browser last said (render-env.ts rememberViewport); without it, a phone's or a desk's by the
 * browser's name (the page lays itself out again once it has hydrated if the guess was wrong). */
export function widthOf(cookie: string | undefined, userAgent: string | undefined): number {
  const said = Number(/(?:^|;\s*)so-vw=(\d{3,4})(?:;|$)/.exec(cookie ?? '')?.[1]);
  if (Number.isInteger(said) && said >= 200 && said <= 8000) return said;
  return /Mobi|iPhone|iPod|Android/.test(userAgent ?? '') ? 390 : 1280;
}
/** Everything the server render reads of the viewer, from the request's own headers. */
export function viewerOf(headers: { cookie?: string | undefined; 'accept-language'?: string | undefined; 'user-agent'?: string | undefined }): Viewer {
  return { zone: zoneOf(headers.cookie), locale: localeOf(headers['accept-language']), width: widthOf(headers.cookie, headers['user-agent']) };
}

/**
 * The largest workspace (its JSON, in characters) drawn on the server. Measured on the phone budget's world: the
 * biggest page's workspace is about 190 KB at owner size and the same at ten times it (every list is paged), drawn in
 * about 2 ms; a synthetic chat of 2,000 messages (about 800 KB) draws in about 44 ms. 512 KiB bounds a draw near 30 ms.
 */
export const MAX_DRAWN_WORKSPACE = 512 * 1024;

/**
 * The workspace's markup and the env it was drawn with, or null to send the page without a server render (the
 * renderer missing, failing on this page, or the page too big to draw on the request's thread). A password page is drawn too: its markup is what the browser's own first
 * render places (the same fields, no script), and its answer stays uncompressed as before (serve.ts).
 */
export function drawWorkspace(workspace: BrowserWorkspace, viewer: Viewer, now: number = Date.now()): { markup: Html; env: RenderEnv } | null {
  const draw = loadRenderer();
  if (draw === null) return null;
  // The render runs on the request's thread, at about 0.06 ms per KB of workspace: a page past the bound goes without
  // one (the browser draws it, as before) rather than hold every other request.
  if (JSON.stringify(workspace).length > MAX_DRAWN_WORKSPACE) return null;
  const env = { now, zone: viewer.zone, locale: viewer.locale, width: viewer.width };
  try {
    return { markup: reactMarkup(draw.renderWorkspace(workspace, env)), env };
  } catch (error) {
    // Under test a page that can't be drawn here is a bug to fix (a render reading the browser, html.ts's STRICT
    // likewise); a running console sends the page without a server render, as before.
    if (STRICT) throw error;
    return null;
  }
}

/** Draw a standalone typed view into static HTML for non-workspace callers (e.g. Bearer HTML reads). */
export function drawView(
  view: NonNullable<BrowserWorkspace['view']>,
  csrf: string,
  viewer: Viewer,
  now: number = Date.now(),
  options?: { passwordless?: boolean; fastActs?: readonly string[]; stepUp?: BrowserStepUp; localStepUp?: string },
): Html | null {
  const draw = loadRenderer();
  if (draw === null || typeof draw.renderViewMarkup !== 'function') return null;
  const env = { now, zone: viewer.zone, locale: viewer.locale, width: viewer.width };
  try {
    return reactMarkup(draw.renderViewMarkup(view, csrf, env, options));
  } catch (error) {
    if (STRICT) throw error;
    return null;
  }
}

/** Draw a focused-task live region (`#task-chat-live`) via React SSR for `/chat/task-status`. */
export function drawFocusTask(
  focus: BrowserFocusTask,
  csrf: string,
  viewer: Viewer,
  now: number = Date.now(),
  options?: { passwordless?: boolean; fastActs?: readonly string[]; stepUp?: BrowserStepUp; localStepUp?: string },
): Html | null {
  const draw = loadRenderer();
  if (draw === null || typeof draw.renderFocusTaskMarkup !== 'function') return null;
  const env = { now, zone: viewer.zone, locale: viewer.locale, width: viewer.width };
  try {
    return reactMarkup(draw.renderFocusTaskMarkup(focus, csrf, env, options));
  } catch (error) {
    if (STRICT) throw error;
    return html``;
  }
}

/** The bundle's React, for the server's own static pages (server/one-time-secret.ts): the package has no React of its
 * own (react is a devDependency). Those pages have no other render, so a missing bundle is a broken installation. */
function bundledReact(): Required<Pick<Renderer, 'createElement' | 'renderToStaticMarkup'>> {
  const draw = loadRenderer();
  if (draw === null || typeof draw.createElement !== 'function' || typeof draw.renderToStaticMarkup !== 'function') throw new Error('The server render (dist/ssr-workspace.js) is missing: run npm run build.');
  return draw as Required<Renderer>;
}
/** React's createElement, from the bundle. */
export const h = ((...args: unknown[]) => bundledReact().createElement(...args)) as unknown as typeof createElement;
/** React's Fragment: react exports it as this registered symbol, the same in every copy of React. */
export const Fragment = Symbol.for('react.fragment') as unknown as typeof ReactFragment;
/** React's renderToStaticMarkup, from the bundle. */
export const renderToStaticMarkup = (element: ReactElement): string => bundledReact().renderToStaticMarkup(element);
