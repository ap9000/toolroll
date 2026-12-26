/** The browser bundle is a presentation client. Only the assets a build's manifest names are readable here (and the
 * fixed notices); authenticated data stays in the existing page handlers. No request supplies a file path. */
import { createHash } from 'node:crypto';
import { closeSync, constants, copyFileSync, fstatSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, type Stats } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { kitSprite } from './server/kit.js';
import { type BrowserWorkspace } from './browser-workspace.js';
import { html, jsonScript, replaceMarkup, scriptElement, type Html } from './html.js';
import { acceptedEncodings, identityAccepted } from './style-asset.js';
import { styleAsset } from './style-asset.js';
import { deferredPartsOf, LAZY_PARTS, lazyPartsOf, type LazyPart } from './browser-lazy-parts.js';

const SHELL_DIR = dirname(fileURLToPath(import.meta.url));
const STANDALONE_CSS =
  '.so-brand-mark{width:18px;height:22px;display:flex;align-items:center;gap:3px;transform:skewY(-10deg)}' +
  '.so-brand-mark i{display:block;width:4px;height:15px;background:var(--tr-tint-action);border-radius:1px}' +
  '.so-brand-mark i:nth-child(2){height:22px}' +
  '.sso-step-up{display:inline-flex;align-items:center;min-height:36px;font-size:.9rem}' +
  '.sso-step-up[data-sso-step-up="confirmed"]{color:var(--tr-success)}' +
  '.sso-step-up[data-sso-step-up="confirmed"]::before{content:"✓";margin-right:6px}' +
  '.focus-page{max-width:40rem;margin:0 auto;padding:2rem 1.25rem 3rem}' +
  '.focus-page .focus-brand{display:inline-flex;margin:0 0 2.5rem}' +
  '.focus-page h1{margin:0 0 1rem}';

/** The workspace's own stylesheet: design tokens + revamp kit + standalone
 * brand/step-up/focus styles. */
export const WORKSPACE_STYLE = styleAsset(
  readFileSync(join(SHELL_DIR, 'design', 'tokens.css'), 'utf8') +
  readFileSync(join(SHELL_DIR, 'design', 'kit.css'), 'utf8') +
  STANDALONE_CSS,
);

/** The bundles a build makes (scripts/browser-build.mjs): the workspace, and Live mode's own small one. */
export type BrowserAssetName = 'workspace.js' | 'workspace.css' | 'terminal.js' | 'terminal.css';
const ASSET_NAMES: readonly BrowserAssetName[] = ['workspace.js', 'workspace.css', 'terminal.js', 'terminal.css'];
const TYPES = { js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8' } as const;
/** A build's file for one bundle: its name, the full SHA-256 of its exact bytes, its kind. The name is the proof: a
 * file is served under it only when its bytes (decoded, for a compressed copy) hash to it. */
const HASHED = /^(workspace|terminal)\.([0-9a-f]{64})\.(js|css)$/;
/** A chunk of the split workspace (scripts/browser-build.mjs): a view's JS, lazy CSS or shared code, named by its digest the same way. */
const CHUNK = /^chunk-([a-z0-9-]{1,40})\.([0-9a-f]{64})\.(js|css)$/;
const NOTICES = 'THIRD_PARTY_NOTICES.txt';
/** Builds whose assets stay readable after an upgrade, this one included, so a tab opened before it still loads. */
export const RETAINED_BUILDS = 4;
const MAX_ASSET_BYTES = 32 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024;
const DAY_MS = 86_400_000;
/** This user, who alone may own the kept builds; null where there is no such owner to prove (Windows: nothing kept). */
const OWNER = typeof process.getuid === 'function' ? process.getuid() : null;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

type Encoding = 'br' | 'gzip';
/** One bundle of one build: where its file is, the digest its name carries, and the compressed copies beside it.
 * `kept`: a retained build's, whose folder and files must be plain and this user's own at every read. */
type Entry = { dir: string; file: string; digest: string; type: string; encodings: readonly Encoding[]; kept: boolean; bytes?: number };
/** `chunks`: the split workspace's chunks by file; `imports`: those the workspace bundle imports at once; `lazy`: each
 * split view's JS chunks; `lazyStyles`: each split view's page-only CSS chunks. A build from before the split has none. */
type Manifest = { raw: Buffer; entries: Map<BrowserAssetName, Entry>; chunks: Map<string, Entry>; imports: readonly string[]; lazy: ReadonlyMap<LazyPart, readonly string[]>; lazyStyles: ReadonlyMap<LazyPart, readonly string[]> };
/** The earlier builds one server still serves, by address (retainBrowserAssets). */
export type RetainedBrowserAssets = ReadonlyMap<string, Entry>;

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
/** A plain folder (never a link) this user owns that nobody else may open. */
function privateFolder(path: string): Stats | null {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && stat.uid === OWNER && (stat.mode & 0o077) === 0 ? stat : null;
  } catch { return null; }
}
/** A regular file's bytes, opened without following a link and bounded; `owned`: only when this user owns it. */
function readPlain(path: string, max: number, owned: boolean): Buffer | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, constants.O_RDONLY | NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > max || (owned && stat.uid !== OWNER)) return null;
    const body = readFileSync(fd);
    return body.length <= max ? body : null;
  } catch { return null; } finally { if (fd !== null) closeSync(fd); }
}

/** A build's manifest, read strictly. It only says which files exist: a file's name, never the manifest, says what its
 * bytes must be, so a manifest someone else wrote can name nothing but files that prove themselves. */
function readManifest(dir: string, kept: boolean): Manifest | null {
  try {
    const raw = readPlain(join(dir, 'manifest.json'), MAX_MANIFEST_BYTES, kept);
    if (raw === null) return null;
    const parsed = JSON.parse(raw.toString('utf8')) as { schemaVersion?: unknown; assets?: unknown; chunks?: unknown; imports?: unknown; lazy?: unknown; lazyStyles?: unknown };
    if (parsed.schemaVersion !== 1 || parsed.assets === null || typeof parsed.assets !== 'object') return null;
    const entries = new Map<BrowserAssetName, Entry>();
    for (const name of ASSET_NAMES) {
      const one = (parsed.assets as Record<string, unknown>)[name];
      if (one === null || typeof one !== 'object') continue;
      const { file, br, gzip } = one as Record<string, unknown>;
      const match = typeof file === 'string' ? HASHED.exec(file) : null;
      if (match === null || `${match[1]}.${match[3]}` !== name) continue;
      const encodings = (['br', 'gzip'] as const).filter(encoding => ({ br, gzip })[encoding] !== null && typeof ({ br, gzip })[encoding] === 'object');
      entries.set(name, { dir, file: file as string, digest: match[2]!, type: TYPES[match[3] as keyof typeof TYPES], encodings, kept });
    }
    const chunks = new Map<string, Entry>();
    if (parsed.chunks !== null && typeof parsed.chunks === 'object') {
      for (const [file, one] of Object.entries(parsed.chunks as Record<string, unknown>)) {
        const match = CHUNK.exec(file);
        if (match === null || one === null || typeof one !== 'object') continue;
        const { br, gzip, bytes } = one as Record<string, unknown>;
        const encodings = (['br', 'gzip'] as const).filter(encoding => ({ br, gzip })[encoding] !== null && typeof ({ br, gzip })[encoding] === 'object');
        chunks.set(file, { dir, file, digest: match[2]!, type: TYPES[match[3] as keyof typeof TYPES], encodings, kept, ...(Number.isSafeInteger(bytes) ? { bytes: bytes as number } : {}) });
      }
    }
    // Only chunks this manifest lists: a name it doesn't list is nothing to preload.
    const listed = (value: unknown, ext: '.js' | '.css' = '.js'): string[] =>
      Array.isArray(value) ? value.filter((one): one is string => typeof one === 'string' && one.endsWith(ext) && chunks.has(one)) : [];
    const lazy = new Map<LazyPart, readonly string[]>();
    if (parsed.lazy !== null && typeof parsed.lazy === 'object') for (const part of LAZY_PARTS) lazy.set(part, listed((parsed.lazy as Record<string, unknown>)[part], '.js'));
    const lazyStyles = new Map<LazyPart, readonly string[]>();
    if (parsed.lazyStyles !== null && typeof parsed.lazyStyles === 'object') {
      for (const part of LAZY_PARTS) {
        const styles = listed((parsed.lazyStyles as Record<string, unknown>)[part], '.css');
        if (styles.length > 0) lazyStyles.set(part, styles);
      }
    }
    return { raw, entries, chunks, imports: listed(parsed.imports, '.js'), lazy, lazyStyles };
  } catch { return null; }
}

/** One encoding of one bundle, only when it proves itself: its bytes (decoded, with a bound, for brotli or gzip) hash to
 * the digest the name carries. Its validator is the digest of the bytes actually sent. Held by folder, file, digest
 * and encoding, so a held copy is only ever one that proved this name. */
const bodies = new Map<string, { bytes: Buffer; etag: string }>();
function proven(entry: Entry, encoding: Encoding | 'identity'): { bytes: Buffer; etag: string } | null {
  // A kept build's folder must still be a plain folder of this user's at the moment of use.
  if (entry.kept && privateFolder(entry.dir) === null) return null;
  const file = encoding === 'identity' ? entry.file : `${entry.file}.${encoding === 'br' ? 'br' : 'gz'}`;
  const key = [entry.dir, file, entry.digest, encoding].join('\u0000');
  const held = bodies.get(key);
  if (held !== undefined) return held;
  const bytes = readPlain(join(entry.dir, file), MAX_ASSET_BYTES, entry.kept);
  if (bytes === null) return null;
  let decoded: Buffer;
  try {
    decoded = encoding === 'identity' ? bytes : encoding === 'br' ? brotliDecompressSync(bytes, { maxOutputLength: MAX_ASSET_BYTES }) : gunzipSync(bytes, { maxOutputLength: MAX_ASSET_BYTES });
  } catch { return null; }
  if (sha256(decoded) !== entry.digest) return null;
  const sent = { bytes, etag: `"${(encoding === 'identity' ? entry.digest : sha256(bytes)).slice(0, 32)}"` };
  bodies.set(key, sent);
  return sent;
}

/** This build: the compiled installation first; the second location supports source-based development and tests
 * after the browser build. Every bundle must be there, whole, for the workspace to be offered. */
let current: Manifest | null = null;
let notices: Buffer | null = null;
function currentBuild(): Manifest | null {
  if (current !== null) return current;
  // From the module's own path (a string: a page environment's URL class is not node's).
  const here = dirname(fileURLToPath(import.meta.url));
  for (const dir of [join(here, 'browser'), join(here, '..', 'dist', 'browser')]) {
    const manifest = readManifest(dir, false);
    if (manifest === null || manifest.entries.size !== ASSET_NAMES.length) continue;
    if (![...manifest.entries.values(), ...manifest.chunks.values()].every(entry => proven(entry, 'identity') !== null)) continue;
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
/** The chunks a page fetches beside the workspace bundle: those it imports at once, and the chunks of the split views the
 * page shows (browser-lazy-parts.ts), each once, largest first (over HTTP/1.1's six connections the big ones then start
 * in the first round trip and the line stays full while the small ones follow). */
export function browserPreloadPaths(parts: readonly LazyPart[]): string[] {
  const build = currentBuild();
  if (build === null) return [];
  const size = (file: string) => build.chunks.get(file)?.bytes ?? 0;
  return [...new Set([...build.imports, ...parts.flatMap(part => build.lazy.get(part) ?? [])])].sort((a, b) => size(b) - size(a)).map(file => `/assets/${file}`);
}
/** Page-only stylesheets belonging to the split views this page shows (e.g. Roadmap), each once. */
export function browserStylePaths(parts: readonly LazyPart[]): string[] {
  const build = currentBuild();
  if (build === null) return [];
  return [...new Set(parts.flatMap(part => build.lazyStyles.get(part) ?? []))].map(file => `/assets/${file}`);
}

/**
 * Keep this build's assets beside the database, and serve the earlier builds kept there (the newest RETAINED_BUILDS,
 * this one included): a tab opened before an upgrade or a restart still loads the bundle it names. Each staged
 * runtime has its own dist, so the files have to outlive it somewhere the next one can read.
 *
 * Confined: the folder must be a plain folder of this user's that nobody else may open, and before every step it is
 * proven to still be the very folder opened at the start (its device and inode), so a link or a swapped folder is never
 * written, touched or emptied through. Each kept build's folder must be the same kind of folder, named by its manifest's
 * hash. Anything else stops the whole pass: nothing earlier is served, and this build is served from its own dist as
 * ever. What a kept build serves proves itself by its name at every read (`proven`).
 */
export function retainBrowserAssets(cacheDir: string): RetainedBrowserAssets {
  const build = currentBuild();
  if (build === null || OWNER === null) return new Map();
  let fd: number | null = null;
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    fd = openSync(cacheDir, constants.O_RDONLY | constants.O_DIRECTORY | NOFOLLOW);
    const root = fstatSync(fd);
    if (!root.isDirectory() || root.uid !== OWNER || (root.mode & 0o077) !== 0) return new Map();
    /** The folder is still the one opened above, a plain private folder, right before each step; anything else stops. */
    const steady = (): void => {
      const now = privateFolder(cacheDir);
      if (now === null || now.dev !== root.dev || now.ino !== root.ino) throw new Error('The kept-assets folder moved.');
    };
    const id = sha256(build.raw).slice(0, 16);
    const home = join(cacheDir, id);
    steady();
    if (lstatSync(home, { throwIfNoEntry: false }) === undefined) {
      steady();
      const incoming = mkdtempSync(join(cacheDir, '.incoming-'));
      if (privateFolder(incoming) === null) throw new Error('The incoming folder is not private.');
      try {
        for (const entry of [...build.entries.values(), ...build.chunks.values()]) {
          for (const file of [entry.file, ...entry.encodings.map(encoding => `${entry.file}.${encoding === 'br' ? 'br' : 'gz'}`)]) {
            steady();
            copyFileSync(join(entry.dir, file), join(incoming, file), constants.COPYFILE_EXCL);
          }
        }
        steady();
        writeFileSync(join(incoming, 'manifest.json'), build.raw, { flag: 'wx', mode: 0o600 });
        steady();
        renameSync(incoming, home);
      } catch (error) {
        // Another start may have published the same build first; only that, proven below, lets the pass go on.
        try { steady(); if (privateFolder(incoming) !== null) rmSync(incoming, { recursive: true, force: true }); } catch { /* left for a later pass */ }
        if (privateFolder(home) === null) throw error;
      }
    }
    // A link or anything but a private folder where this build belongs: stop before touching it.
    steady();
    if (privateFolder(home) === null) return new Map();
    const now = new Date();
    lutimesSync(home, now, now);
    steady();
    const builds = readdirSync(cacheDir).flatMap(name => {
      if (!/^[0-9a-f]{16}$/.test(name)) return [];
      const stat = privateFolder(join(cacheDir, name));
      return stat === null ? [] : [{ name, at: stat.mtimeMs }];
    }).sort((a, b) => b.at - a.at || a.name.localeCompare(b.name));
    const keep = [id, ...builds.map(one => one.name).filter(name => name !== id)].slice(0, RETAINED_BUILDS);
    for (const one of builds) {
      if (keep.includes(one.name)) continue;
      steady();
      if (privateFolder(join(cacheDir, one.name)) !== null) rmSync(join(cacheDir, one.name), { recursive: true, force: true });
    }
    // A start that stopped while copying leaves its folder; it goes a day later (another start may be copying now).
    steady();
    for (const name of readdirSync(cacheDir)) {
      if (!name.startsWith('.incoming-')) continue;
      steady();
      const stat = privateFolder(join(cacheDir, name));
      if (stat !== null && stat.mtimeMs < now.getTime() - DAY_MS) rmSync(join(cacheDir, name), { recursive: true, force: true });
    }
    const retained = new Map<string, Entry>();
    for (const name of keep.slice(1)) {
      steady();
      const kept = privateFolder(join(cacheDir, name)) === null ? null : readManifest(join(cacheDir, name), true);
      // A kept build's folder is named by its manifest's hash: one that no longer matches is not that build.
      if (kept === null || sha256(kept.raw).slice(0, 16) !== name) continue;
      for (const entry of [...kept.entries.values(), ...kept.chunks.values()]) {
        const path = `/assets/${entry.file}`;
        if (!retained.has(path)) retained.set(path, entry);
      }
    }
    return retained;
  } catch {
    // The earlier builds stay unavailable; this one is served as ever.
    return new Map();
  } finally { if (fd !== null) closeSync(fd); }
}

/** A hashed bundle: kept by the browser for good, sent in the best encoding it accepts that proves itself. Each
 * encoding has its own validator (its own bytes' digest), and the same address always means the same content. With no
 * acceptable encoding left (identity refused, the rest refused or missing), the answer is 406. */
function sendHashed(request: IncomingMessage, response: ServerResponse, entry: Entry): 'sent' | 'unacceptable' | 'missing' {
  const header = request.headers['accept-encoding'];
  const identity = identityAccepted(header);
  for (const encoding of [...acceptedEncodings(header, entry.encodings), ...(identity ? ['identity' as const] : [])]) {
    const body = proven(entry, encoding);
    if (body === null) continue;
    const headers = {
      'Content-Type': entry.type,
      'Cache-Control': 'public, max-age=31536000, immutable',
      'Content-Security-Policy': "default-src 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Vary': 'Accept-Encoding',
      'ETag': body.etag,
      ...(encoding === 'identity' ? {} : { 'Content-Encoding': encoding }),
    };
    const ifNoneMatch = request.headers['if-none-match'] ?? '';
    if (ifNoneMatch.split(',').some(value => value.trim() === '*' || value.trim().replace(/^W\//, '') === body.etag)) {
      response.writeHead(304, headers); response.end(); return 'sent';
    }
    response.writeHead(200, { ...headers, 'Content-Length': body.bytes.length });
    response.end(request.method === 'HEAD' ? undefined : body.bytes);
    return 'sent';
  }
  return identity ? 'missing' : 'unacceptable';
}

/** `/assets/<a build's file>`, the fixed notices, and the fixed names pages from before hashed names asked for (no-store,
 * this build's bytes). Anything else under /assets/ is not this function's. */
export function serveBrowserAsset(request: IncomingMessage, response: ServerResponse, path: string, retained: RetainedBrowserAssets | null = null): boolean {
  const name = path.startsWith('/assets/') ? path.slice('/assets/'.length) : '';
  const fixed = name === NOTICES || (ASSET_NAMES as readonly string[]).includes(name);
  if (!fixed && !HASHED.test(name) && !CHUNK.test(name)) return false;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { allow: 'GET, HEAD', 'cache-control': 'no-store' }); response.end(); return true;
  }
  const build = currentBuild();
  const refusal = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'" };
  if (!fixed) {
    const entry = [...build?.entries.values() ?? []].find(one => one.file === name) ?? build?.chunks.get(name) ?? retained?.get(path);
    const outcome = entry === undefined ? 'missing' : sendHashed(request, response, entry);
    if (outcome === 'sent') return true;
    if (outcome === 'unacceptable') {
      response.writeHead(406, { ...refusal, vary: 'Accept-Encoding' });
      response.end(request.method === 'HEAD' ? undefined : 'No acceptable encoding.');
      return true;
    }
    response.writeHead(404, refusal);
    response.end(request.method === 'HEAD' ? undefined : 'No such address.');
    return true;
  }
  const entry = build?.entries.get(name as BrowserAssetName);
  const body = name === NOTICES ? notices : entry === undefined ? null : proven(entry, 'identity')?.bytes ?? null;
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

/** The workspace document. With `drawn` (workspace-ssr.ts), its body leads with the server's render of the workspace,
 * which the bundle hydrates: the page paints before any script arrives (and stays usable if the bundle never does), and
 * the complete native document follows inside a <noscript> for a browser without script. Without it, the native
 * document is the no-JavaScript/unloaded-bundle fallback, and React replaces its root once the local module has loaded.
 * The data script is escaped for HTML parsing, not merely valid JSON. */
export function browserWorkspaceDocument(document: Html, workspace: BrowserWorkspace, nonce: string, functionalScript: string, beside: Html = html``,
  drawn: { markup: Html; env: { now: number; zone: string; locale: string; width: number } } | null = null): Html {
  // The kit's script runs here (html.k-js, kit.css): said before the first paint, so a page the server drew is laid out
  // as the app will keep it (a gated form's idle save bar hidden), never re-laid out once the bundle arrives.
  // The browser's date formatting (ICU, some 30 ms on a phone the first time anything formats a date or reads the time
  // zone) is warmed right after the first paint, while the scripts are still on the way, rather than inside the app's
  // own start, where it would hold up the hydration.
  const scripted = drawn === null ? "" : `document.documentElement.classList.add('k-js');${WARM_DATES}`;
  const initialize = `${scripted}window.addEventListener('standing-orders:workspace-rendered',function initializeWorkspace(){window.removeEventListener('standing-orders:workspace-rendered',initializeWorkspace);${functionalScript}});`;
  // A cross-page fade the browser gives up on rejects its promises; settle them from the head, before the
  // first frame (the app's own listener arrives too late when a page is revealed before the bundle runs).
  const settleFades = `(function(){function s(e){var f=e.viewTransition;if(f)[f.finished,f.ready,f.updateCallbackDone].forEach(function(p){if(p)p.catch(function(){})})}addEventListener('pageswap',s);addEventListener('pagereveal',s)})();`;
  // Each insertion is markup built here; the page's own markup (and its data) is never re-read as a pattern.
  // A page showing a password keeps to its one script (the sensitivity contract), so it goes without. Ahead of the
  // stylesheets: an inline script after one waits for it, and the document's parsing with it.
  // The chunks the bundle imports, and those of a split view this page shows, fetched beside it rather than after it. A
  // password page too: its Settings view is a chunk the bundle would import the moment it ran, a round trip later; the
  // asking rides in its one script, so it gains no script of its own.
  // A drawn page goes without its deferred parts until it is interactive (deferredPartsOf): never asked for ahead.
  const later = drawn !== null ? deferredPartsOf(workspace) : [];
  const parts = lazyPartsOf(workspace).filter(part => !later.includes(part));
  const preloads = browserPreloadPaths(parts);
  const extraStyles = browserStylePaths(parts);
  const entry = browserAssetPath('workspace.js');
  // A page the server drew paints from its markup and stylesheets alone, so its scripts never share the line with what
  // the first paint waits on, over HTTP/1.1 or HTTP/2 (where a front interleaves every stream alike). They are asked for
  // (modulepreload: fetched, not run) as soon as the first stylesheet has arrived: a request takes a round trip to
  // answer, by which time the last stylesheet has arrived too, so the line never stands idle between them. An inline
  // script right after the stylesheets asks too, should no stylesheet say it loaded (it waits for them all). The body's
  // own script runs the bundle, so a cached bundle never runs ahead of the first paint. A password page keeps to its one
  // script: its asking rides in that script, at the body's end.
  const ahead = drawn !== null && !workspace.sensitive;
  const head = workspace.sensitive ? null : scriptElement(scripted + settleFades + (ahead ? scriptFetcher([entry, ...preloads]) : ''), { nonce });
  const fetchAhead = ahead ? scriptElement(FETCH_NOW, { nonce }) : null;
  const scrollChat = drawn !== null && workspace.conversation != null ? SCROLL_CHAT : '';
  // The pin runs right after the drawn conversation, just outside the React root. The parser can yield mid-conversation,
  // so the first paint waits for the empty element after the pin: WebKit counts a script as there before it has run.
  const pinned = scrollChat !== '' && head !== null;
  const expectPin = pinned ? html`<link rel="expect" href="#so-chat-pinned" blocking="render">` : null;
  const pin = pinned ? html`${scriptElement(scrollChat, { nonce })}<template id="so-chat-pinned"></template>` : null;
  let early = false;
  let out = head === null ? document : replaceMarkup(document, /<meta charset="utf-8">/, () => { early = true; return html`<meta charset="utf-8">${head}`; });
  out = replaceMarkup(out, /<\/head>/, () => html`${expectPin}<link rel="stylesheet" href="${browserAssetPath('workspace.css')}">${extraStyles.map(path => html`<link rel="stylesheet" href="${path}">`)}${head === null || early ? "" : head}${fetchAhead ?? ""}</head>`);
  // A sensitive page keeps its one body script, which shows the page and then pins it.
  const own = drawn === null ? initialize : initialize + (head === null ? scrollChat : '') + scriptLoader(entry, fetchAhead === null ? [entry, ...preloads] : []);
  const data = html`${beside}${jsonScript(workspace, { id: "standing-orders-workspace-data", nonce })}${scriptElement(own, { nonce })}`;
  const scripts = drawn !== null ? data : html`${data}<script type="module" src="${browserAssetPath('workspace.js')}" nonce="${nonce}"></script>`;
  if (drawn === null) out = replaceMarkup(out, /<\/head>/, () => html`${preloads.map(path => html`<link rel="modulepreload" href="${path}" nonce="${nonce}">`)}</head>`);
  // The workspace reads its live stream with fetch (browser/live-supervisor.ts): this server sends the frames it needs
  // (`hello`, named `tick`). Without the mark the page keeps its EventSource.
  const sprite = kitSprite(document, drawn?.markup ?? html``);
  if (drawn !== null) {
    // The server's render is the page, as React's own first render would draw it; `data-render` is the env it was drawn
    // with, which the hydrating render reads (browser/render-env.ts). The native document stays whole for a browser
    // without script: inside one <noscript> (raw text, never parsed, wherever script runs); the stylesheet hides the drawn
    // page there (workspace.css, html:not(.k-js)). The native page's own <noscript> parts are what that browser shows anyway, so they become plain spans
    // (a nested one would end the outer early).
    out = replaceMarkup(out, /<noscript>(?<=<body>[\s\S]*<noscript>)/g, () => html`<span class="so-noscript">`);
    out = replaceMarkup(out, /<\/noscript>(?<=<body>[\s\S]*<\/noscript>)/g, () => html`</span>`);
    out = replaceMarkup(out, /<body>/, () => html`<body>${sprite}<div id="standing-orders-workspace" data-live-reader="stream" data-render="${JSON.stringify(drawn.env)}">${drawn.markup}</div>${pin}<noscript data-so-native>`);
    return replaceMarkup(out, /<\/body>/, () => html`</noscript>${scripts}</body>`);
  }
  out = replaceMarkup(out, /<body>/, () => html`<body>${sprite}<div id="standing-orders-workspace" data-live-reader="stream">`);
  return replaceMarkup(out, /<\/body>/, () => html`</div>${scripts}</body>`);
}

/** Reads the time zone once after the first frame (requestAnimationFrame runs just before it; the timeout, after it). */
const WARM_DATES = "requestAnimationFrame(function(){setTimeout(function(){try{Intl.DateTimeFormat().resolvedOptions()}catch(e){}})});";
/** Before the first paint of a drawn conversation: land at the latest message instead of snapping there at hydration. */
const SCROLL_CHAT = "(function(){var c=document.querySelector('.ui-conversation>div');if(c){c.scrollTop=c.scrollHeight;c.scrollTop=c.scrollHeight;}})();";
const quoted = (path: string) => JSON.stringify(path).replace(/</g, '\\u003c');
/** The inline script that asks for the workspace bundle and the chunks it needs (with this script's own nonce, which the
 * page's policy admits them by). The addresses are this build's hashed asset paths, JSON-quoted, never able to close
 * the element. */
function scriptLoader(entry: string, preloads: readonly string[]): string {
  return `(function(){var n=document.currentScript.nonce,h=document.head;[${preloads.map(quoted).join(',')}].forEach(function(p){var l=document.createElement('link');l.rel='modulepreload';l.href=p;l.nonce=n;h.appendChild(l)});`
    + `var s=document.createElement('script');s.type='module';s.src=${quoted(entry)};s.nonce=n;document.body.appendChild(s)})();`;
}
/** The head script's part, ahead of the stylesheets: fetch the bundle and its chunks (modulepreload, with this script's
 * nonce), without running them, once, when the first stylesheet has loaded (a load event, caught on its way down; not
 * when this build's scripts are known to be cached, SCRIPTS_CACHED_KEY) or when FETCH_NOW asks. Addresses quoted as in
 * scriptLoader. */
function scriptFetcher(paths: readonly string[]): string {
  return `(function(){var n=document.currentScript.nonce,h=document.head,done=false;function f(){if(done)return;done=true;document.removeEventListener('load',o,true);[${paths.map(quoted).join(',')}].forEach(function(p){var l=document.createElement('link');l.rel='modulepreload';l.href=p;l.nonce=n;h.appendChild(l)})}`
    + `function o(e){var t=e.target;if(t&&t.tagName==='LINK'&&t.rel==='stylesheet')f()}var c=false;try{c=localStorage.getItem('${SCRIPTS_CACHED_KEY}')===${quoted(paths[0] ?? '')}}catch(e){}if(!c)document.addEventListener('load',o,true);window.__soFetchScripts=f})();`;
}
/** Set by the app once this build's bundle has run (app.tsx): its scripts are in this browser's cache, so a page asks for
 * them only after the stylesheets (FETCH_NOW), where compiling them from the cache can't hold up the first frame; the
 * early ask on the first stylesheet's load is for a first visit, whose scripts have a round trip to make. */
const SCRIPTS_CACHED_KEY = 'so-scripts';
/** After the stylesheets (an inline script waits for them all): ask now, if no stylesheet's load asked already. */
const FETCH_NOW = 'if(window.__soFetchScripts)window.__soFetchScripts();';
