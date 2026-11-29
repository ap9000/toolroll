/** The browser bundle is a presentation client. Only the assets a build's manifest names are readable here (and the
 * fixed notices); authenticated data stays in the existing page handlers. No request supplies a file path. */
import { createHash } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type BrowserWorkspace } from './browser-workspace.js';
import { html, jsonScript, replaceMarkup, scriptElement, type Html } from './html.js';
import { acceptedEncodings } from './style-asset.js';

/** The bundles a build makes (scripts/browser-build.mjs): the workspace, and Live mode's own small one. */
export type BrowserAssetName = 'workspace.js' | 'workspace.css' | 'terminal.js' | 'terminal.css';
const ASSET_NAMES: readonly BrowserAssetName[] = ['workspace.js', 'workspace.css', 'terminal.js', 'terminal.css'];
const TYPES = { js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8' } as const;
/** A build's file for one bundle: its name, the first 16 hex of its SHA-256, its kind. */
const HASHED = /^(workspace|terminal)\.([0-9a-f]{16})\.(js|css)$/;
const NOTICES = 'THIRD_PARTY_NOTICES.txt';
/** Builds whose assets stay readable after an upgrade, this one included, so a tab opened before it still loads. */
export const RETAINED_BUILDS = 4;
const MAX_ASSET_BYTES = 32 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024;
const DAY_MS = 86_400_000;

type Variant = { sha256: string; bytes: number };
type Encoding = 'br' | 'gzip';
/** One bundle of one build: where its files are, and the exact bytes each must have. */
type Entry = { dir: string; file: string; type: string; identity: Variant; br: Variant | null; gzip: Variant | null };
type Manifest = { raw: Buffer; entries: Map<BrowserAssetName, Entry> };
/** The earlier builds one server still serves, by address (retainBrowserAssets). */
export type RetainedBrowserAssets = ReadonlyMap<string, Entry>;

const variantOf = (value: unknown): Variant | null => {
  if (value === null || typeof value !== 'object') return null;
  const { sha256, bytes } = value as Record<string, unknown>;
  return typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256) && typeof bytes === 'number' && Number.isInteger(bytes) && bytes > 0 && bytes <= MAX_ASSET_BYTES
    ? { sha256, bytes } : null;
};
/** A build's manifest, read strictly: a file name must be its bundle's own name and the hash of its exact bytes. */
function readManifest(dir: string): Manifest | null {
  try {
    const path = join(dir, 'manifest.json');
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) return null;
    const raw = readFileSync(path);
    const parsed = JSON.parse(raw.toString('utf8')) as { schemaVersion?: unknown; assets?: unknown };
    if (parsed.schemaVersion !== 1 || parsed.assets === null || typeof parsed.assets !== 'object') return null;
    const entries = new Map<BrowserAssetName, Entry>();
    for (const name of ASSET_NAMES) {
      const one = (parsed.assets as Record<string, unknown>)[name];
      if (one === null || typeof one !== 'object') continue;
      const { file, sha256, bytes, br, gzip } = one as Record<string, unknown>;
      const identity = variantOf({ sha256, bytes });
      const match = typeof file === 'string' ? HASHED.exec(file) : null;
      if (identity === null || match === null || `${match[1]}.${match[3]}` !== name || match[2] !== identity.sha256.slice(0, 16)) continue;
      entries.set(name, { dir, file: file as string, type: TYPES[match[3] as keyof typeof TYPES], identity, br: variantOf(br), gzip: variantOf(gzip) });
    }
    return { raw, entries };
  } catch { return null; }
}

/** One file's bytes, only when they are exactly what the manifest says (a regular file, never a link). */
const bodies = new Map<string, Buffer>();
function verified(dir: string, file: string, variant: Variant): Buffer | null {
  const path = join(dir, file);
  const held = bodies.get(path);
  if (held !== undefined) return held;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size !== variant.bytes) return null;
    const body = readFileSync(path);
    if (body.length !== variant.bytes || createHash('sha256').update(body).digest('hex') !== variant.sha256) return null;
    bodies.set(path, body);
    return body;
  } catch { return null; }
}
const fileOf = (entry: Entry, encoding: Encoding | 'identity') => encoding === 'identity' ? entry.file : `${entry.file}.${encoding === 'br' ? 'br' : 'gz'}`;
const variantFor = (entry: Entry, encoding: Encoding | 'identity') => encoding === 'identity' ? entry.identity : entry[encoding];

/** This build: the compiled installation first; the second location supports source-based development and tests
 * after the browser build. Every bundle must be there, whole, for the workspace to be offered. */
let current: Manifest | null = null;
let notices: Buffer | null = null;
function currentBuild(): Manifest | null {
  if (current !== null) return current;
  // From the module's own path (a string: a page environment's URL class is not node's).
  const here = dirname(fileURLToPath(import.meta.url));
  for (const dir of [join(here, 'browser'), join(here, '..', 'dist', 'browser')]) {
    const manifest = readManifest(dir);
    if (manifest === null || manifest.entries.size !== ASSET_NAMES.length) continue;
    if (![...manifest.entries.values()].every(entry => verified(dir, entry.file, entry.identity) !== null)) continue;
    try { notices = readFileSync(join(dir, NOTICES)); } catch { continue; }
    current = manifest;
    return current;
  }
  // An unbuilt checkout retains the HTML surface.
  return null;
}
export function browserAssetsAvailable(): boolean {
  return currentBuild() !== null;
}
/** The address a page names for one bundle: this build's own file, so the page always runs the bundle that matches
 * this server, and a browser may keep it for good. */
export function browserAssetPath(name: BrowserAssetName): string {
  const entry = currentBuild()?.entries.get(name);
  return entry === undefined ? `/assets/${name}` : `/assets/${entry.file}`;
}

/**
 * Keep this build's assets beside the database, and serve the earlier builds kept there (the newest RETAINED_BUILDS,
 * this one included): a tab opened before an upgrade or a restart still loads the bundle it names. Each staged
 * runtime has its own dist, so the files have to outlive it somewhere the next one can read. Only files a kept
 * manifest names are served, and only while their bytes hash to what it says. Best effort: this build is served
 * whatever happens here.
 */
export function retainBrowserAssets(cacheDir: string): RetainedBrowserAssets {
  const retained = new Map<string, Entry>();
  const build = currentBuild();
  if (build === null) return retained;
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    // Only a real folder (never a link to one): nothing outside it is ever written or removed.
    if (!isFolder(cacheDir)) return retained;
    const id = createHash('sha256').update(build.raw).digest('hex').slice(0, 16);
    const home = join(cacheDir, id);
    if (!isFolder(home)) {
      const incoming = mkdtempSync(join(cacheDir, '.incoming-'));
      try {
        for (const entry of build.entries.values())
          for (const encoding of ['identity', 'br', 'gzip'] as const) if (variantFor(entry, encoding) !== null) copyFileSync(join(entry.dir, fileOf(entry, encoding)), join(incoming, fileOf(entry, encoding)));
        writeFileSync(join(incoming, 'manifest.json'), build.raw);
        renameSync(incoming, home);
      } catch { rmSync(incoming, { recursive: true, force: true }); }
    }
    const now = new Date();
    utimesSync(home, now, now);
    const builds = readdirSync(cacheDir).flatMap(name => {
      if (!/^[0-9a-f]{16}$/.test(name)) return [];
      try { const stat = lstatSync(join(cacheDir, name)); return stat.isDirectory() ? [{ name, at: stat.mtimeMs }] : []; } catch { return []; }
    }).sort((a, b) => b.at - a.at || a.name.localeCompare(b.name));
    const keep = [id, ...builds.map(one => one.name).filter(name => name !== id)].slice(0, RETAINED_BUILDS);
    for (const one of builds) if (!keep.includes(one.name)) rmSync(join(cacheDir, one.name), { recursive: true, force: true });
    // A start that stopped while copying leaves its folder; it goes a day later (another start may be copying now).
    for (const name of readdirSync(cacheDir)) {
      if (!name.startsWith('.incoming-')) continue;
      try { if (lstatSync(join(cacheDir, name)).mtimeMs < now.getTime() - DAY_MS) rmSync(join(cacheDir, name), { recursive: true, force: true }); } catch { /* gone already */ }
    }
    for (const name of keep.slice(1)) {
      const kept = readManifest(join(cacheDir, name));
      // A kept build's folder is named by its manifest's hash: one that no longer matches is not that build.
      if (kept === null || createHash('sha256').update(kept.raw).digest('hex').slice(0, 16) !== name) continue;
      for (const entry of kept.entries.values()) {
        const path = `/assets/${entry.file}`;
        if (!retained.has(path)) retained.set(path, entry);
      }
    }
  } catch { /* the earlier builds stay unavailable; this one is served as ever */ }
  return retained;
}
/** A real folder: lstat never follows a link, so a link to a folder is not one. */
const isFolder = (path: string): boolean => { try { return lstatSync(path).isDirectory(); } catch { return false; } };

/** A hashed bundle: kept by the browser for good, sent in the best encoding it accepts. Each encoding has its own
 * validator (its bytes differ), and the same address always means the same content. */
function sendHashed(request: IncomingMessage, response: ServerResponse, entry: Entry): boolean {
  const offered = (['br', 'gzip'] as const).filter(encoding => entry[encoding] !== null);
  for (const encoding of [...acceptedEncodings(request.headers['accept-encoding'], offered), 'identity'] as const) {
    const variant = variantFor(entry, encoding);
    const body = variant === null ? null : verified(entry.dir, fileOf(entry, encoding), variant);
    if (body === null) continue;
    const etag = `"${entry.identity.sha256.slice(0, 32)}${encoding === 'identity' ? '' : `-${encoding}`}"`;
    const headers = {
      'Content-Type': entry.type,
      'Cache-Control': 'public, max-age=31536000, immutable',
      'Content-Security-Policy': "default-src 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Vary': 'Accept-Encoding',
      'ETag': etag,
      ...(encoding === 'identity' ? {} : { 'Content-Encoding': encoding }),
    };
    const ifNoneMatch = request.headers['if-none-match'] ?? '';
    if (ifNoneMatch.split(',').some(value => value.trim() === '*' || value.trim().replace(/^W\//, '') === etag)) {
      response.writeHead(304, headers); response.end(); return true;
    }
    response.writeHead(200, { ...headers, 'Content-Length': body.length });
    response.end(request.method === 'HEAD' ? undefined : body);
    return true;
  }
  return false;
}

/** `/assets/<a build's file>`, the fixed notices, and the fixed names pages from before hashed names asked for (no-store,
 * this build's bytes). Anything else under /assets/ is not this function's. */
export function serveBrowserAsset(request: IncomingMessage, response: ServerResponse, path: string, retained: RetainedBrowserAssets | null = null): boolean {
  const name = path.startsWith('/assets/') ? path.slice('/assets/'.length) : '';
  const fixed = name === NOTICES || (ASSET_NAMES as readonly string[]).includes(name);
  if (!fixed && !HASHED.test(name)) return false;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { allow: 'GET, HEAD', 'cache-control': 'no-store' }); response.end(); return true;
  }
  const build = currentBuild();
  if (!fixed) {
    const entry = [...build?.entries.values() ?? []].find(one => one.file === name) ?? retained?.get(path);
    if (entry !== undefined && sendHashed(request, response, entry)) return true;
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'" });
    response.end(request.method === 'HEAD' ? undefined : 'No such address.');
    return true;
  }
  const entry = build?.entries.get(name as BrowserAssetName);
  const body = name === NOTICES ? notices : entry === undefined ? null : verified(entry.dir, entry.file, entry.identity);
  const type = name === NOTICES ? 'text/plain; charset=utf-8' : entry?.type ?? 'text/plain; charset=utf-8';
  response.writeHead(body !== null ? 200 : 404, {
    'content-type': body !== null ? type : 'text/plain; charset=utf-8',
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'",
    ...(body !== null ? { 'content-length': body.length } : {}),
  });
  response.end(request.method === 'HEAD' ? undefined : body ?? 'Browser assets are not built.');
  return true;
}

/** Retain the complete native document as the no-JavaScript/unloaded-bundle
 * fallback. React replaces its root only once the local module has loaded.
 * The data script is escaped for HTML parsing, not merely valid JSON. */
export function browserWorkspaceDocument(document: Html, workspace: BrowserWorkspace, nonce: string, functionalScript: string, beside: Html = html``): Html {
  const initialize = `window.addEventListener('standing-orders:workspace-rendered',function initializeWorkspace(){window.removeEventListener('standing-orders:workspace-rendered',initializeWorkspace);${functionalScript}});`;
  // A cross-page fade the browser gives up on rejects its promises; settle them from the head, before the
  // first frame (the app's own listener arrives too late when a page is revealed before the bundle runs).
  const settleFades = `(function(){function s(e){var f=e.viewTransition;if(f)[f.finished,f.ready,f.updateCallbackDone].forEach(function(p){if(p)p.catch(function(){})})}addEventListener('pageswap',s);addEventListener('pagereveal',s)})();`;
  // Each insertion is markup built here; the page's own markup (and its data) is never re-read as a pattern.
  let out = replaceMarkup(document, /<\/head>/, () =>
    // A page showing a password keeps to its one script (the sensitivity contract), so it goes without.
    html`<link rel="stylesheet" href="${browserAssetPath('workspace.css')}">${workspace.sensitive ? "" : scriptElement(settleFades, { nonce })}</head>`);
  // The workspace reads its live stream with fetch (browser/live-supervisor.ts): this server sends the frames it needs
  // (`hello`, named `tick`). Without the mark the page keeps its EventSource.
  out = replaceMarkup(out, /<body>/, () => html`<body><div id="standing-orders-workspace" data-live-reader="stream">`);
  return replaceMarkup(out, /<\/body>/, () => html`</div>${beside}${jsonScript(workspace, { id: "standing-orders-workspace-data", nonce })}${scriptElement(initialize, { nonce })}<script type="module" src="${browserAssetPath('workspace.js')}" nonce="${nonce}"></script></body>`);
}
