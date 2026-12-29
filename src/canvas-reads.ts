/**
 * The Canvas, read on this Mac (docs/plans/companion-app: mobile Canvas, step 1): one read layer for the iPhone
 * companion's Canvas and, later, the agent MCP tools. Read only: nothing here writes a pin, a request or a capture.
 *
 * The Mac app and the native capture scripts share this cache layout.
 * - Web tiles: `~/.cache/toolroll/canvas/<repo hash>/<state key>/<slug>-<desktop|mobile>.png`, the repo hash the first
 *   12 hex of sha256(the project's path), the state key a content key over the project's files (`s-<12 hex>`, plus the
 *   Mac's origin tag `-o<n>`), and a baseline copy under the main branch's short commit. No index: the time is the file's.
 * - App screens (iPhone and Mac): `<repo hash>/app/<surface>/<state key>/<screen>-<light|dark>.png` beside an
 *   `index.json` (`toolroll.app-captures/v1`, written by scripts/canvas-capture-*.sh) naming each capture's commit and
 *   time. The screens themselves are the project's `.youi/screens/app.json` (`toolroll.app-screens/v1`).
 * - Pins: `<project>/.youi/requests/r-<10 hex>.json` (`youi.request/v1`, with Toolroll's own `canvas` block), and the
 *   task each one became: the store's `youiyoux_request` row first, else what the request (or `<id>.task.json`) names,
 *   shown only when that task is one the reader can see.
 *
 * Trust: images are read only from the capture cache in this user's home, never from the project (its mirror under
 * `.youi/screens/toolroll` is repo-writable). Every folder and file is opened through a DirScope (canvas-fs.ts): each
 * folder held open from its verified parent, never through a link, every held folder proved unchanged after each open
 * and read; every file a regular file with one link, under a size limit, and an image a real PNG or JPEG by its first
 * bytes. A capture index names files only as `<screen>-<appearance>.png` in its own folder. What the project holds
 * (app.json, screens.json, requests) is outside text: read under the same rules, held to limits, cleaned, only data.
 *
 * Work: no git on the caller's thread (freshness comes from canvas-freshness.ts, on a worker, and is "unknown" until
 * known); thumbnails are made by a bounded pool (ThumbnailPool) whose reservations last until each conversion ends,
 * whatever the caller does; a full capture is read in ranges, its digest kept by capture key.
 *
 * Account scope: every call takes a CanvasScope — the projects this reader may see (companion/canvas.ts builds it from
 * the account, as companion/reads.ts does). A project out of scope and one that doesn't exist get the same answer.
 * Projects are named to callers by an id keyed with a per-install secret (never their path, nor a hash of it).
 */

import { createHash, createHmac } from "node:crypto";
import { execFile } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { withDirScope, type DirScope, type HeldDir } from "./canvas-fs.js";
import { SCREEN_ID } from "./contracts/canvas.js";
import { CanvasFreshness, type Freshness, workerStateKey } from "./canvas-freshness.js";

// ------------------------------------------------------------ limits and shapes

const CANVAS_IMAGE_BYTES = 20 * 1024 * 1024;
const CANVAS_THUMB_BYTES = 256 * 1024;
const CANVAS_THUMB_PIXELS = 720;
/** The most a chunk of a full image carries (raw bytes; base64 adds a third, the envelope a little). */
export const CANVAS_CHUNK_BYTES = 256 * 1024;
/** How long a listing waits for an out-of-date check being worked out before it says "unknown". */
const CANVAS_FRESHNESS_WAIT_MS = 1_500;
const MANIFEST_BYTES = 256 * 1024;
const INDEX_BYTES = 128 * 1024;
const REQUEST_BYTES = 64 * 1024;
const MAX_SURFACES = 8;
const MAX_APP_SCREENS = 60;
const MAX_WEB_SCREENS = 200;
const MAX_STATE_FOLDERS = 64;
const MAX_FILES_PER_FOLDER = 2_000;
const MAX_PINS = 200;
/** Entries read from the requests folder, whatever it holds. */
export const MAX_REQUEST_ENTRIES = 1_000;
/** Capture sets read to find the newest when the current state's set isn't known (each at most INDEX_BYTES). */
const MAX_NEWEST_INDEXES = 16;
/** Listed captures (and digests) remembered by key. */
const MAX_REMEMBERED = 2_048;
/** What a pin listing may weigh as JSON before the rest is left for `more`. */
const PINS_JSON_BUDGET = 700 * 1024;
const HASH_CHUNK = 1024 * 1024;

export type CanvasVariant = "light" | "dark" | "desktop" | "mobile";
export type CanvasSectionKind = "web" | "app";
export type CanvasPinStatus = "open" | "filed" | "done";

export interface CanvasProject { id: string; name: string; hasCanvas: boolean }

export interface CanvasScreenVariant {
  variant: CanvasVariant;
  /** Changes whenever the capture does: what a caller caches an image under. */
  key: string;
  capturedAt: string;
  commit: string | null;
  bytes: number;
  width: number | null;
  height: number | null;
  mime: "image/png" | "image/jpeg";
}

export interface CanvasScreen {
  /** `web:<slug>` or `app:<surface>/<screen>` (the Mac Canvas's own app route). */
  id: string;
  title: string;
  /** The web route's path, or the app screen's view file. */
  path: string | null;
  sourceFile?: string;
  variants: CanvasScreenVariant[];
  /** null: not known (being worked out, or git couldn't be read). */
  stale: boolean | null;
  pins: number;
}

export interface CanvasSection {
  id: string;
  kind: CanvasSectionKind;
  title: string;
  /** App sections: the device the captures were taken on. */
  device: string | null;
  capturedAt: string | null;
  commit: string | null;
  stale: boolean | null;
  screens: CanvasScreen[];
}

export interface CanvasListing { project: CanvasProject; sections: CanvasSection[] }

export interface CanvasPinTask { id: string; title: string | null; status: string | null }

export interface CanvasPin {
  id: string;
  /** The screen it sits on (a CanvasScreen id), or null when no screen of the listing matches. */
  screen: string | null;
  variant: CanvasVariant | null;
  captureKey: string | null;
  kind: "comment" | "change" | "options";
  status: CanvasPinStatus;
  body: string;
  author: null;
  element: string | null;
  x: number;
  y: number;
  createdAt: string | null;
  task: CanvasPinTask | null;
}

export interface CanvasPins { project: CanvasProject; pins: CanvasPin[]; more: boolean }

export interface CanvasImagePiece { key: string; digest: string; mime: "image/png" | "image/jpeg"; offset: number; length: number; total: number; data: Buffer }
export interface CanvasThumbnail { key: string; digest: string; mime: "image/png" | "image/jpeg"; bytes: Buffer }

/** A refusal with a code a caller can show (the companion sends it as the RPC error code). */
export class CanvasReadError extends Error {
  constructor(readonly code: "not_found" | "invalid_params" | "unavailable" | "too_large" | "busy", message: string) {
    super(message);
    this.name = "CanvasReadError";
  }
}

/** The projects a reader may see, the check again by path (both asked at the moment of the read), and the
 * per-install key its project ids are made with. */
export interface CanvasScope {
  candidates: () => readonly string[];
  canSee: (repo: string) => boolean;
  idKey: Buffer;
}

/** A task as the reader may see it, or null (hidden and missing alike). */
type CanvasTaskLookup = (taskId: string, repo: string) => { id: string; title: string | null; status: string | null } | null;
/** The store's record of a request filed as a task (youiyoux-intake.ts), or null. */
type CanvasFiledLookup = (repo: string, requestId: string) => { taskId: string | null; status: string | null; kind?: string } | null;
type CanvasThumbnailMaker = (image: Buffer) => Promise<{ bytes: Buffer; mime: "image/png" | "image/jpeg" }>;

export interface CanvasReadDeps {
  /** The user's home (the capture cache is `<home>/.cache/toolroll/canvas`). Asked at each read. */
  home?: () => string;
  /** Out-of-date checks (default: the shared one, on its worker). */
  freshness?: CanvasFreshness;
  freshnessWaitMs?: number;
  thumbnail?: CanvasThumbnailMaker;
  /** Thumbnail conversions (default: the shared pool). */
  thumbnails?: ThumbnailPool;
  /** Who asks (a paired device): thumbnail conversions are limited per owner too. */
  owner?: string;
  task?: CanvasTaskLookup;
  filed?: CanvasFiledLookup;
}

// ------------------------------------------------------------ small pieces

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;

export function imageMime(bytes: Buffer): "image/png" | "image/jpeg" | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_MAGIC)) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  return null;
}

/** A PNG's size from its header (the first 24 bytes), or nulls. */
function pngSize(prefix: Buffer): { width: number | null; height: number | null } {
  if (prefix.length < 24 || imageMime(prefix) !== "image/png" || prefix.toString("latin1", 12, 16) !== "IHDR") return { width: null, height: null };
  const width = prefix.readUInt32BE(16), height = prefix.readUInt32BE(20);
  return width > 0 && height > 0 && width < 100_000 && height < 100_000 ? { width, height } : { width: null, height: null };
}

function readJson(scope: DirScope, dir: HeldDir, name: string, cap: number): unknown {
  const file = scope.readFile(dir, name, cap);
  if (file === null) return undefined;
  try { return JSON.parse(file.bytes.toString("utf8")); } catch { return undefined; }
}

const record = (value: unknown): Record<string, unknown> | null => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
const str = (value: unknown, max: number): string | null => typeof value === "string" && value.length > 0 && value.length <= max ? value : null;

/** Outside text as one clean line: control and hidden characters out, at most `max` characters. */
function line(text: string, max: number): string {
  const clean = text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1).replace(/[\ud800-\udbff]$/u, "").trimEnd()}…` : clean;
}

/** Keep the full note, including indentation and emoji. Strip hidden controls in project text. */
function paragraphs(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]|(?![\u200c\u200d])\p{Cf}/gu, "");
}

/** A plain path inside the project (and never git pathspec magic: the surface's paths become pathspecs). */
function plainRelativePath(value: string): boolean {
  if (value === "" || value.length > 300 || value.startsWith("/") || value.startsWith("~") || value.startsWith(":") || /[\u0000-\u001f\u007f]/.test(value)) return false;
  return !value.split("/").some(part => part === "" || part === "..");
}

const commitOf = (value: unknown): string | null => typeof value === "string" && /^[0-9a-f]{7,40}$/.test(value) ? value : null;

// ------------------------------------------------------------ the project's own files (data)

interface AppSurface { id: string; kind: "ios" | "mac"; device: string; paths: string[]; appearances: ("light" | "dark")[]; screens: { id: string; title: string; view: string; appearances: ("light" | "dark")[] }[] }

const appearanceList = (value: unknown): ("light" | "dark")[] | null => Array.isArray(value) && value.length > 0 && value.length <= 2 && value.every(one => one === "light" || one === "dark")
  ? [...new Set(value as ("light" | "dark")[])] : null;

/** A folder under the project (`.youi/<part>`), held; null when any step isn't a real folder (or the project's folder
 * isn't under trusted folders: canvas-fs.ts). */
function youiFolder(scope: DirScope, repo: string, part: "screens" | "requests"): HeldDir | null {
  const root = scope.root(repo);
  const youi = root === null ? null : scope.child(root, ".youi");
  return youi === null ? null : scope.child(youi, part);
}

/** `.youi/screens/app.json` held to the Mac's own rules (CanvasAppSurface.swift parseManifest). */
function readAppManifest(repo: string): AppSurface[] {
  const raw = withDirScope(scope => { const folder = youiFolder(scope, repo, "screens"); return folder === null ? null : record(readJson(scope, folder, "app.json", MANIFEST_BYTES)); });
  if (raw === null || raw["schema"] !== "toolroll.app-screens/v1" || !Array.isArray(raw["surfaces"])) return [];
  const surfaces: AppSurface[] = [];
  for (const one of raw["surfaces"].slice(0, MAX_SURFACES)) {
    const surface = record(one);
    const build = record(surface?.["build"]);
    const id = str(surface?.["id"], 40), appearances = appearanceList(surface?.["appearances"]);
    const paths = Array.isArray(surface?.["paths"]) ? (surface["paths"] as unknown[]) : [];
    if (surface === null || id === null || !SLUG.test(id) || (surface["kind"] !== "ios" && surface["kind"] !== "mac") || appearances === null || build === null
      || typeof build["project"] !== "string" || !plainRelativePath(build["project"]) || paths.length === 0 || paths.length > 50
      || !paths.every(path => typeof path === "string" && plainRelativePath(path))) continue;
    const seen = new Set<string>();
    const screens: AppSurface["screens"] = [];
    for (const each of Array.isArray(surface["screens"]) ? surface["screens"].slice(0, MAX_APP_SCREENS) : []) {
      const screen = record(each);
      const sid = str(screen?.["id"], 40), title = str(screen?.["title"], 80), view = str(screen?.["view"], 300);
      const own = screen?.["appearances"] === undefined ? appearances : appearanceList(screen["appearances"]);
      if (screen === null || sid === null || !SLUG.test(sid) || seen.has(sid) || title === null || view === null || !plainRelativePath(view) || own === null) continue;
      seen.add(sid);
      screens.push({ id: sid, title: line(title, 80), view, appearances: own });
    }
    surfaces.push({ id, kind: surface["kind"], device: line(str(surface["device"], 80) ?? "", 80), paths: paths as string[], appearances, screens });
  }
  return surfaces;
}

type WebRoute = { route: string; path: string; sourceFile?: string };

/** `.youi/screens/screens.json`'s routes (route label and path), or null when there is none. */
function readWebRoutes(repo: string): WebRoute[] | null {
  const raw = withDirScope(scope => { const folder = youiFolder(scope, repo, "screens"); return folder === null ? null : record(readJson(scope, folder, "screens.json", MANIFEST_BYTES)); });
  if (raw === null || !Array.isArray(raw["screens"])) return null;
  const seen = new Set<string>();
  const routes: WebRoute[] = [];
  for (const one of raw["screens"].slice(0, MAX_WEB_SCREENS)) {
    const entry = record(one);
    const route = str(entry?.["route"], 300), path = str(entry?.["path"], 300);
    if (route === null || path === null || seen.has(route)) continue;
    seen.add(route);
    const source = str(entry?.["sourceFile"], 300);
    routes.push({ route: line(route, 300), path: line(path, 300), ...(source !== null && plainRelativePath(source) ? { sourceFile: line(source, 300) } : {}) });
  }
  return routes;
}

/** A web tile's file slug, as the Mac makes it from the route (CanvasArtboard.slug). */
export function webSlug(route: string): string {
  const collapsed = [...route].map(ch => /[\p{L}\p{N}]/u.test(ch) ? ch : "-").join("").replace(/-+/g, "-").replace(/^-+|-+$/g, "");
  return collapsed === "" ? "home" : collapsed.toLowerCase();
}

// ------------------------------------------------------------ the capture cache (trusted location)

export const canvasCacheRoot = (home: string): string => join(home, ".cache", "toolroll", "canvas");
export const repoHash = (repo: string): string => createHash("sha256").update(repo, "utf8").digest("hex").slice(0, 12);

function realOrNull(path: string): string | null {
  try { return realpathSync(path); } catch { return null; }
}

/** Where a capture sits: below the cache root, `<hash>/<segments...>/<file>`. Never a path a caller or index names. */
interface Location { hash: string; segments: readonly string[] }

interface Capture { loc: Location; dirPath: string; file: string; variant: CanvasVariant; capturedAt: string; commit: string | null; size: number; mtimeMs: number; ino: number; width: number | null; height: number | null; mime: "image/png" | "image/jpeg" }

function captureKey(capture: Pick<Capture, "dirPath" | "file" | "size" | "mtimeMs" | "ino">): string {
  return createHash("sha256").update(`${capture.dirPath}\0${capture.file}\0${capture.size}\0${capture.mtimeMs}\0${capture.ino}`).digest("hex").slice(0, 24);
}

/**
 * The capture cache of one project, walked inside one scope with few folders held: the cache root and the project's
 * hash folders stay open; below them, one folder chain at a time (opening another lets the last one go). So a listing
 * of a deep history holds a handful of descriptors at most, whatever the cache holds (canvas-fs.ts DIR_BUDGET).
 */
class CacheWalker {
  readonly rootPath: string | null;
  readonly hashes: string[] = [];
  private readonly hashDirs = new Map<string, HeldDir>();
  private current: { key: string; chain: HeldDir[] } | null = null;

  constructor(private readonly scope: DirScope, home: string, repo: string, canonicalOnly = false) {
    this.rootPath = realOrNull(canvasCacheRoot(home));
    const root = this.rootPath === null ? null : scope.root(this.rootPath);
    if (root === null) return;
    const real = canonicalOnly ? null : realOrNull(repo);
    for (const hash of new Set([repoHash(repo), ...(real === null ? [] : [repoHash(real)])])) {
      const dir = scope.child(root, hash);
      if (dir === null) continue;
      this.hashes.push(hash);
      this.hashDirs.set(hash, dir);
    }
  }

  /** `<hash>/<segments>`, held (the previous chain let go). */
  folder(loc: Location): HeldDir | null {
    const base = this.hashDirs.get(loc.hash);
    if (base === undefined) return null;
    if (loc.segments.length === 0) return base;
    const key = `${loc.hash}/${loc.segments.join("/")}`;
    if (this.current?.key === key) return this.current.chain.at(-1)!;
    this.letGo();
    const chain: HeldDir[] = [];
    let at: HeldDir | null = base;
    for (const name of loc.segments) {
      at = this.scope.child(at, name);
      if (at === null) { for (const one of chain.reverse()) this.scope.release(one); return null; }
      chain.push(at);
    }
    this.current = { key, chain };
    return at;
  }

  letGo(): void {
    if (this.current === null) return;
    for (const one of [...this.current.chain].reverse()) this.scope.release(one);
    this.current = null;
  }

  dirPath(loc: Location): string {
    return join(this.rootPath ?? "", loc.hash, ...loc.segments);
  }

  /** Entry names of a folder (at most `max`), newest first by modification time. */
  names(loc: Location, max: number): string[] {
    const dir = this.folder(loc);
    if (dir === null) return [];
    return this.scope.list(dir, max).map(name => ({ name, at: this.scope.peek(dir, name)?.mtimeMs ?? 0 }))
      .sort((a, b) => b.at - a.at).map(one => one.name);
  }

  /** A capture's header, proving it is an image. */
  probe(loc: Location, file: string): Pick<Capture, "size" | "mtimeMs" | "ino" | "width" | "height" | "mime"> | null {
    const dir = this.folder(loc);
    const read = dir === null ? null : this.scope.readFile(dir, file, CANVAS_IMAGE_BYTES, 24);
    const mime = read === null ? null : imageMime(read.bytes);
    if (read === null || mime === null) return null;
    return { size: read.stats.size, mtimeMs: read.stats.mtimeMs, ino: read.stats.ino, mime, ...pngSize(read.bytes) };
  }

  json(loc: Location, file: string, cap: number): unknown {
    const dir = this.folder(loc);
    return dir === null ? undefined : readJson(this.scope, dir, file, cap);
  }

  /** The capture's file, opened and proved the very file listed (same inode, size and time). */
  open(capture: Capture): NonNullable<ReturnType<DirScope["openFile"]>> | null {
    const dir = this.folder(capture.loc);
    const file = dir === null ? null : this.scope.openFile(dir, capture.file, CANVAS_IMAGE_BYTES);
    if (file === null) return null;
    if (file.stats.ino !== capture.ino || file.stats.size !== capture.size || file.stats.mtimeMs !== capture.mtimeMs) { this.scope.releaseFile(file.fd); return null; }
    return file;
  }

  capture(loc: Location, file: string, variant: CanvasVariant, capturedAt: string | null, commit: string | null): Capture | null {
    const head = this.probe(loc, file);
    if (head === null) return null;
    return { loc, dirPath: this.dirPath(loc), file, variant, capturedAt: capturedAt ?? new Date(head.mtimeMs).toISOString(), commit, ...head };
  }
}

interface AppIndex { loc: Location; stateKey: string; device: string | null; commit: string | null; capturedAt: string; captures: Map<string, { file: string; commit: string | null; capturedAt: string }> }

function readCaptureIndex(walker: CacheWalker, loc: Location, surface: string): AppIndex | null {
  const raw = record(walker.json(loc, "index.json", INDEX_BYTES));
  const stateKey = str(raw?.["state_key"], 80), capturedAt = str(raw?.["captured_at"], 40);
  if (raw === null || raw["schema"] !== "toolroll.app-captures/v1" || raw["surface"] !== surface || stateKey === null || capturedAt === null || !Array.isArray(raw["captures"])) return null;
  const captures = new Map<string, { file: string; commit: string | null; capturedAt: string }>();
  for (const one of raw["captures"].slice(0, MAX_APP_SCREENS * 2)) {
    const entry = record(one);
    const screen = str(entry?.["screen"], 40), appearance = entry?.["appearance"];
    if (entry === null || screen === null || !SLUG.test(screen) || (appearance !== "light" && appearance !== "dark")) continue;
    // Only the name the capture script writes, in this folder: an index never points anywhere else.
    if (entry["file"] !== `${screen}-${appearance}.png`) continue;
    captures.set(`${screen}#${appearance}`, { file: entry["file"], commit: commitOf(entry["commit"]), capturedAt: str(entry["captured_at"], 40) ?? capturedAt });
  }
  return { loc, stateKey: line(stateKey, 80), device: str(raw["device"], 80) === null ? null : line(raw["device"] as string, 80), commit: commitOf(raw["commit"]), capturedAt, captures };
}

/** A surface's capture sets, newest folder first (at most `max` read; each read and let go). */
function appIndexes(walker: CacheWalker, surface: string, max: number): AppIndex[] {
  const found: AppIndex[] = [];
  for (const hash of walker.hashes) {
    for (const name of walker.names({ hash, segments: ["app", surface] }, MAX_FILES_PER_FOLDER).slice(0, max)) {
      const index = readCaptureIndex(walker, { hash, segments: ["app", surface, name] }, surface);
      if (index !== null) found.push(index);
    }
  }
  return found;
}

/** The surface's capture set: the folder of the current state key when it is known and there (opened directly), else
 * the newest of the last few. */
function latestAppIndex(walker: CacheWalker, surface: string, stateKey: string | null): AppIndex | null {
  if (stateKey !== null && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(stateKey)) {
    for (const hash of walker.hashes) {
      const index = readCaptureIndex(walker, { hash, segments: ["app", surface, stateKey] }, surface);
      if (index !== null && index.stateKey === stateKey) return index;
    }
  }
  return appIndexes(walker, surface, MAX_NEWEST_INDEXES).reduce<AppIndex | null>((best, one) => best === null || one.capturedAt > best.capturedAt ? one : best, null);
}

type WebTile = Capture & { folder: string };
interface TileCandidate { loc: Location; file: string; folder: string; variant: "desktop" | "mobile" }

/** Every web tile in the cache (each slug and viewport, every state folder), newest first, not yet opened: a caller
 * proves only the ones it uses (webTile). */
function webTiles(walker: CacheWalker): Map<string, TileCandidate[]> {
  const tiles = new Map<string, TileCandidate[]>();
  for (const hash of walker.hashes) {
    for (const folder of walker.names({ hash, segments: [] }, MAX_FILES_PER_FOLDER).slice(0, MAX_STATE_FOLDERS)) {
      if (folder === "app" || folder === "checkpoints") continue;
      const loc: Location = { hash, segments: [folder] };
      for (const file of walker.names(loc, MAX_FILES_PER_FOLDER)) {
        const match = /^([a-z0-9][a-z0-9-]{0,199})-(desktop|mobile)\.png$/.exec(file);
        if (match === null) continue;
        const slot = `${match[1]}#${match[2]}`;
        const list = tiles.get(slot) ?? [];
        list.push({ loc, file, folder, variant: match[2] as "desktop" | "mobile" });
        tiles.set(slot, list);
      }
    }
  }
  return tiles;
}

/** A tile candidate opened and proved an image, or null. */
function webTile(walker: CacheWalker, candidate: TileCandidate): WebTile | null {
  // The baseline folder is the main branch's short commit; a state folder names no commit.
  const capture = walker.capture(candidate.loc, candidate.file, candidate.variant, null, commitOf(candidate.folder));
  return capture === null ? null : { ...capture, folder: candidate.folder };
}

/** The newest tile of a slot that proves an image (candidates come newest folder first). */
function newestTile(walker: CacheWalker, candidates: readonly TileCandidate[] | undefined): WebTile | null {
  for (const candidate of candidates ?? []) {
    const tile = webTile(walker, candidate);
    if (tile !== null) return tile;
  }
  return null;
}

// ------------------------------------------------------------ freshness (never on the caller's thread)

let sharedFreshness: CanvasFreshness | null = null;
const freshnessOf = (deps: CanvasReadDeps): CanvasFreshness => deps.freshness ?? (sharedFreshness ??= new CanvasFreshness());

const webPathspecs = (surfaces: readonly AppSurface[]): string[] => [".", ...surfaces.flatMap(one => one.paths).map(path => `:(exclude)${path}`)];

/** Match the state folder the readers use, even when a project also has app surfaces. */
export const canvasWebStateKey = (repo: string): Promise<string | null> => workerStateKey(repo, webPathspecs(readAppManifest(repo)));

// ------------------------------------------------------------ projects, in scope

/** A project's id for callers: an HMAC of its path under the install's own key — opaque, stable, not guessable. */
export const canvasProjectId = (repo: string, idKey: Buffer): string => `p${createHmac("sha256", idKey).update(repo, "utf8").digest("hex").slice(0, 16)}`;
const projectName = (repo: string): string => repo.split(/[\\/]/).filter(one => one !== "").pop() ?? repo;

function inScope(scope: CanvasScope): string[] {
  return [...new Set(scope.candidates())].filter(repo => scope.canSee(repo));
}

/** The project a caller named, if the reader may see it; hidden and missing answer alike. */
export function resolveCanvasProject(scope: CanvasScope, id: unknown): string {
  if (typeof id !== "string" || !/^p[0-9a-f]{16}$/.test(id)) throw new CanvasReadError("invalid_params", "project is required");
  const repo = inScope(scope).find(one => canvasProjectId(one, scope.idKey) === id);
  // Proved again by path: the list filter alone is never the check.
  if (repo === undefined || !scope.canSee(repo)) throw new CanvasReadError("not_found", "No such project.");
  return repo;
}

const homeOf = (deps: CanvasReadDeps): string => deps.home?.() ?? homedir();

export function canvasProjects(deps: CanvasReadDeps, scope: CanvasScope): CanvasProject[] {
  return inScope(scope).slice(0, 200).map(repo => ({
    id: canvasProjectId(repo, scope.idKey), name: line(projectName(repo), 200),
    hasCanvas: readAppManifest(repo).length > 0 || withDirScope(dirs => new CacheWalker(dirs, homeOf(deps), repo).hashes.length > 0),
  })).sort((a, b) => Number(b.hasCanvas) - Number(a.hasCanvas) || a.name.localeCompare(b.name));
}

// ------------------------------------------------------------ the listing

interface Keys { web: Freshness | null; surfaces: Map<string, Freshness> }
interface Located { listing: CanvasListing; captures: Map<string, Capture>; repo: string; surfaces: AppSurface[] }

/** Where each listed capture is, by its key: an image read of a listed capture opens just that file (no rescan of the
 * cache's history per piece). Bounded; a miss falls back to the bounded scan (captureByKey). */
const listed = new Map<string, { repo: string; capture: Capture }>();
function remember(repo: string, capture: Capture): void {
  const key = captureKey(capture);
  listed.delete(key);
  listed.set(key, { repo, capture });
  while (listed.size > MAX_REMEMBERED) listed.delete(listed.keys().next().value!);
}

/** The project's Canvas as it is on disk now. `keys`: the out-of-date checks (null: not asked — pins and images). */
function locate(deps: CanvasReadDeps, scope: CanvasScope | null, repo: string, keys: Keys | null, withPins: boolean): Located {
  const captures = new Map<string, Capture>();
  const sections: CanvasSection[] = [];
  const surfaces = readAppManifest(repo);
  const routesListed = readWebRoutes(repo);
  const known = (answer: Freshness | null | undefined): string | null => answer?.known === true ? answer.key : null;

  withDirScope(dirs => {
    const walker = new CacheWalker(dirs, homeOf(deps), repo, scope === null);
    // Web: the routes the Canvas photographs, newest tile per viewport.
    const webKey = known(keys?.web);
    const tiles = webTiles(walker);
    // Pages selected by the person can be absent from screens.json. Their state folders
    // carry the 12-hex settings tag. Keep the existing manifest filter for other captures.
    const routes = routesListed ?? [];
    const listedSlugs = new Set(routes.map(one => webSlug(one.route)));
    const reserved = new Set<string>();
    const extra = new Set<string>();
    for (const [slot, candidates] of tiles) {
      const slug = slot.split("#")[0]!;
      const listed = listedSlugs.has(slug);
      if (listed || candidates.some(one => /-o[a-f0-9]{12}$/.test(one.folder))) reserved.add(slug);
      if (!listed && (routesListed === null || reserved.has(slug))) extra.add(slug);
    }
    for (const slug of [...extra].sort()) routes.push({ route: slug, path: "" });
    // Preserve manifest order. Only captures can exceed 200, with at most ten approved pages
    // per state folder (canvas-target.ts), even if the cache contains unexpected files.
    const limit = MAX_WEB_SCREENS + walker.hashes.length * MAX_STATE_FOLDERS * 10;
    let remaining = MAX_WEB_SCREENS - reserved.size;
    const webScreens: CanvasScreen[] = [];
    let webAt: string | null = null;
    for (const { route, path, sourceFile } of routes) {
      if (webScreens.length >= limit) break;
      const slug = webSlug(route);
      if (!reserved.has(slug)) {
        if (remaining <= 0) continue;
        remaining--;
      }
      const variants: CanvasScreenVariant[] = [];
      const current: (boolean | null)[] = [];
      for (const viewport of ["desktop", "mobile"] as const) {
        const tile = newestTile(walker, tiles.get(`${slug}#${viewport}`));
        if (tile === null) continue;
        captures.set(`web:${slug}#${viewport}`, tile);
        variants.push(variantOf(tile));
        current.push(webKey === null ? null : tile.folder === webKey || tile.folder.startsWith(`${webKey}-o`));
        if (webAt === null || tile.capturedAt > webAt) webAt = tile.capturedAt;
      }
      webScreens.push({ id: `web:${slug}`, title: route, path: path === "" ? null : path, ...(sourceFile ? { sourceFile } : {}), variants, stale: staleOf(current), pins: 0 });
    }
    if (webScreens.length > 0 && (routesListed !== null || tiles.size > 0)) {
      sections.push({ id: "web", kind: "web", title: "Web", device: null, capturedAt: webAt, commit: null, stale: anyStale(webScreens), screens: webScreens });
    }

    // For each native surface, prefer the current capture set. Show the newest older one as stale.
    for (const surface of surfaces) {
      const key = known(keys?.surfaces.get(surface.id));
      const index = latestAppIndex(walker, surface.id, key);
      const stale = index === null || key === null ? null : index.stateKey !== key;
      const screens: CanvasScreen[] = surface.screens.map(screen => {
        const id = `app:${surface.id}/${screen.id}`;
        const variants: CanvasScreenVariant[] = [];
        for (const appearance of screen.appearances) {
          const entry = index?.captures.get(`${screen.id}#${appearance}`);
          const capture = entry === undefined || index === null ? null : walker.capture(index.loc, entry.file, appearance, entry.capturedAt, entry.commit ?? index.commit);
          if (capture === null) continue;
          captures.set(`${id}#${appearance}`, capture);
          variants.push(variantOf(capture));
        }
        return { id, title: screen.title, path: screen.view, variants, stale: variants.length === 0 ? null : stale, pins: 0 };
      });
      sections.push({ id: surface.id, kind: "app", title: surface.kind === "mac" ? "App · Mac" : "App · iPhone", device: index?.device ?? (surface.device === "" ? null : surface.device),
        capturedAt: index?.capturedAt ?? null, commit: index?.commit ?? null, stale, screens });
    }
  });

  // Only the companion has a project key and can request image pieces.
  if (scope !== null) for (const capture of captures.values()) remember(repo, capture);
  const listing: CanvasListing = { project: { id: scope === null ? "" : canvasProjectId(repo, scope.idKey), name: line(projectName(repo), 200), hasCanvas: sections.length > 0 || surfaces.length > 0 }, sections };
  if (withPins) {
    const counts = new Map<string, number>();
    // Count before the response byte limit for full notes and task titles.
    const visible = scanPins(repo, listing, undefined, file => {
      if (file.pendingOptions) {
        const filed = deps.filed?.(repo, file.fields.id);
        if (!matchesOptionsFiling(file.pendingOptions, filed?.kind, filed?.taskId)
          || deps.task?.(filed.taskId, repo) == null) return null;
      }
      return file.fields.screen;
    });
    for (const id of visible.pins) counts.set(id, (counts.get(id) ?? 0) + 1);
    for (const section of sections) for (const screen of section.screens) screen.pins = counts.get(screen.id) ?? 0;
  }
  return { listing, captures, repo, surfaces };
}

function variantOf(capture: Capture): CanvasScreenVariant {
  return { variant: capture.variant, key: captureKey(capture), capturedAt: capture.capturedAt, commit: capture.commit, bytes: capture.size,
    width: capture.width, height: capture.height, mime: capture.mime };
}

const staleOf = (current: readonly (boolean | null)[]): boolean | null => current.length === 0 || current.some(one => one === null) ? null : !current.some(one => one === true);
const anyStale = (screens: readonly CanvasScreen[]): boolean | null => {
  const known = screens.filter(one => one.variants.length > 0).map(one => one.stale);
  return known.some(one => one === null) ? null : known.some(one => one === true);
};

/** A project's Canvas: its web and native sections, each screen's captures, whether they are out of date (null
 * while that isn't known) and pin counts. The out-of-date checks run on the freshness worker, never here. */
export async function canvasList(deps: CanvasReadDeps, scope: CanvasScope, projectId: unknown): Promise<CanvasListing> {
  const repo = resolveCanvasProject(scope, projectId);
  const surfaces = readAppManifest(repo);
  const hasCache = withDirScope(dirs => new CacheWalker(dirs, homeOf(deps), repo).hashes.length > 0);
  const freshness = freshnessOf(deps), wait = deps.freshnessWaitMs ?? CANVAS_FRESHNESS_WAIT_MS;
  const keys: Keys = { web: null, surfaces: new Map() };
  if (hasCache) {
    const [web, ...apps] = await Promise.all([freshness.get(repo, webPathspecs(surfaces), wait), ...surfaces.map(one => freshness.get(repo, one.paths, wait))]);
    keys.web = web ?? null;
    surfaces.forEach((one, index) => keys.surfaces.set(one.id, apps[index]!));
  }
  // Proved again after the wait: the account may have lost the project meanwhile.
  if (!scope.canSee(repo)) throw new CanvasReadError("not_found", "No such project.");
  return locate(deps, scope, repo, keys, true).listing;
}

// ------------------------------------------------------------ images

export interface CanvasImageParams { project: unknown; screen: unknown; variant: unknown; key?: unknown }

const VARIANTS = new Set<string>(["light", "dark", "desktop", "mobile"]);

function checkImageParams(params: CanvasImageParams): void {
  if (params.key !== undefined && (typeof params.key !== "string" || !/^[0-9a-f]{24}$/.test(params.key))) throw new CanvasReadError("invalid_params", "key must be a capture key");
  if (typeof params.screen !== "string" || !SCREEN_ID.test(params.screen)) throw new CanvasReadError("invalid_params", "screen is required");
  if (typeof params.variant !== "string" || !VARIANTS.has(params.variant)) throw new CanvasReadError("invalid_params", "variant must be light, dark, desktop or mobile");
}

/** Which screen and variant a capture is for (from where it sits and its name: never from a caller). */
function capturedAs(capture: Capture): string {
  return capture.loc.segments[0] === "app" ? `app:${capture.loc.segments[1]}/${capture.file.replace(/-(light|dark)\.png$/, "")}#${capture.variant}`
    : `web:${capture.file.replace(/-(desktop|mobile)\.png$/, "")}#${capture.variant}`;
}

/** The capture named: by its key when given (remembered from a listing, else found in the cache's history), else the
 * newest. No git. */
function findCapture(deps: CanvasReadDeps, scope: CanvasScope, params: CanvasImageParams): { repo: string; capture: Capture } {
  checkImageParams(params);
  const repo = resolveCanvasProject(scope, params.project);
  const screen = params.screen as string, variant = params.variant as CanvasVariant;
  if (typeof params.key === "string") {
    const hit = listed.get(params.key);
    // Remembered for this project, this screen and variant: open just that file (proved again when opened).
    if (hit !== undefined && hit.repo === repo && capturedAs(hit.capture) === `${screen}#${variant}`) return { repo, capture: hit.capture };
  }
  const located = locate(deps, scope, repo, null, false);
  let capture = located.captures.get(`${screen}#${variant}`);
  if (typeof params.key === "string" && (capture === undefined || captureKey(capture) !== params.key)) {
    const found = captureByKey(deps, located, screen, variant, params.key);
    if (found === undefined) throw new CanvasReadError("not_found", capture === undefined ? "That screen hasn't been captured." : "That capture changed. Open it again.");
    capture = found;
    remember(repo, found);
  }
  if (capture === undefined) throw new CanvasReadError("not_found", "That screen hasn't been captured.");
  return { repo, capture };
}

/** The capture of one screen and variant whose key is `key`, looked for in the cache's history (bounded). */
function captureByKey(deps: CanvasReadDeps, located: Located, screen: string, variant: CanvasVariant, key: string): Capture | undefined {
  return withDirScope(dirs => {
    const walker = new CacheWalker(dirs, homeOf(deps), located.repo);
    const app = /^app:([a-z0-9-]+)\/([a-z0-9-]+)$/.exec(screen);
    if (app !== null) {
      if ((variant !== "light" && variant !== "dark") || !located.surfaces.some(one => one.id === app[1] && one.screens.some(s => s.id === app[2] && s.appearances.includes(variant)))) return undefined;
      for (const index of appIndexes(walker, app[1]!, MAX_STATE_FOLDERS)) {
        const entry = index.captures.get(`${app[2]}#${variant}`);
        const capture = entry === undefined ? null : walker.capture(index.loc, entry.file, variant, entry.capturedAt, entry.commit ?? index.commit);
        if (capture !== null && captureKey(capture) === key) return capture;
      }
      return undefined;
    }
    if (variant !== "desktop" && variant !== "mobile") return undefined;
    for (const candidate of webTiles(walker).get(`${screen.slice(4)}#${variant}`) ?? []) {
      const tile = webTile(walker, candidate);
      if (tile !== null && captureKey(tile) === key) return tile;
    }
    return undefined;
  });
}

/** Digests by capture key (a key names one file at one size, time and inode), so a piece never re-hashes the image. */
const digests = new Map<string, string>();

/** Runs `read` on the capture's file, opened and proved the very file listed, with its digest (hashed once, a piece at a
 * time, never held whole). */
function withCapture<T>(deps: CanvasReadDeps, repo: string, capture: Capture, read: (dirs: DirScope, file: NonNullable<ReturnType<DirScope["openFile"]>>, digest: string, mime: "image/png" | "image/jpeg") => T): T {
  const gone = () => new CanvasReadError("not_found", "That capture changed. Open it again.");
  return withDirScope(dirs => {
    const walker = new CacheWalker(dirs, homeOf(deps), repo);
    const file = walker.open(capture);
    if (file === null) throw gone();
    const head = dirs.readAt(file, 0, Math.min(8, file.stats.size));
    const mime = head === null ? null : imageMime(head);
    if (mime === null) throw gone();
    const key = captureKey(capture);
    let digest = digests.get(key);
    if (digest === undefined) {
      const hasher = createHash("sha256");
      for (let at = 0; at < file.stats.size; at += HASH_CHUNK) {
        const part = dirs.readAt(file, at, Math.min(HASH_CHUNK, file.stats.size - at));
        if (part === null) throw gone();
        hasher.update(part);
      }
      digest = hasher.digest("hex");
      digests.set(key, digest);
      if (digests.size > MAX_REMEMBERED) digests.delete(digests.keys().next().value!);
    }
    return read(dirs, file, digest, mime);
  });
}

/** One piece of a capture: `offset` and `length` within its bytes (length at most CANVAS_CHUNK_BYTES), with the whole
 * capture's sha256. Only the piece is read (the digest is kept by capture key; a listed capture is found by its key). */
export function canvasImagePiece(deps: CanvasReadDeps, scope: CanvasScope, params: CanvasImageParams & { offset?: unknown; length?: unknown }): CanvasImagePiece {
  const start = params.offset === undefined ? 0 : params.offset;
  const want = params.length === undefined ? CANVAS_CHUNK_BYTES : params.length;
  if (typeof start !== "number" || !Number.isInteger(start) || start < 0) throw new CanvasReadError("invalid_params", "offset must be a byte offset");
  if (typeof want !== "number" || !Number.isInteger(want) || want < 1 || want > CANVAS_CHUNK_BYTES) throw new CanvasReadError("invalid_params", `length must be 1 to ${CANVAS_CHUNK_BYTES}`);
  const { repo, capture } = findCapture(deps, scope, params);
  return withCapture(deps, repo, capture, (dirs, file, digest, mime) => {
    const total = file.stats.size;
    if (start > total) throw new CanvasReadError("invalid_params", "offset is past the end");
    const length = Math.min(want, total - start);
    const data = length === 0 ? Buffer.alloc(0) : dirs.readAt(file, start, length);
    if (data === null) throw new CanvasReadError("not_found", "That capture changed. Open it again.");
    return { key: captureKey(capture), digest, mime, offset: start, length, total, data };
  });
}

/** Bounded thumbnail work (Codex reviews of 2de983fd, F3): at most `maxRunning` conversions at once and `maxPending`
 * running or waiting, at most `perOwner` for one owner; the same capture asked again joins the conversion already under
 * way. A conversion reads its capture only once admitted and running, so the pool bounds the bytes held too. A
 * reservation lasts until its conversion ends — a caller that goes away (a cancelled stream) doesn't free it — so asking
 * and cancelling in a loop can't pile work up. */
export class ThumbnailPool {
  private readonly maxRunning: number;
  private readonly maxPending: number;
  private readonly perOwner: number;
  private readonly underway = new Map<string, Promise<{ bytes: Buffer; mime: "image/png" | "image/jpeg" }>>();
  private readonly owners = new Map<string, number>();
  private readonly queue: (() => void)[] = [];
  private running = 0;

  constructor(limits: { maxRunning?: number; maxPending?: number; perOwner?: number } = {}) {
    this.maxRunning = limits.maxRunning ?? 2;
    this.maxPending = limits.maxPending ?? 4;
    this.perOwner = limits.perOwner ?? 2;
  }

  get pending(): number { return this.underway.size; }
  get active(): number { return this.running; }

  run(owner: string, digest: string, make: () => Promise<{ bytes: Buffer; mime: "image/png" | "image/jpeg" }>): Promise<{ bytes: Buffer; mime: "image/png" | "image/jpeg" }> {
    const joined = this.underway.get(digest);
    if (joined !== undefined) return joined;
    if (this.underway.size >= this.maxPending || (this.owners.get(owner) ?? 0) >= this.perOwner) {
      return Promise.reject(new CanvasReadError("busy", "Your Mac is still making thumbnails. Try again in a moment."));
    }
    this.owners.set(owner, (this.owners.get(owner) ?? 0) + 1);
    const work = new Promise<{ bytes: Buffer; mime: "image/png" | "image/jpeg" }>((resolve, reject) => {
      this.queue.push(() => {
        this.running += 1;
        Promise.resolve().then(make).then(resolve, reject).finally(() => {
          this.running -= 1;
          this.underway.delete(digest);
          const left = (this.owners.get(owner) ?? 1) - 1;
          if (left <= 0) this.owners.delete(owner); else this.owners.set(owner, left);
          this.pump();
        });
      });
    });
    this.underway.set(digest, work);
    this.pump();
    return work;
  }

  private pump(): void {
    while (this.running < this.maxRunning && this.queue.length > 0) this.queue.shift()!();
  }
}

let sharedThumbnails: ThumbnailPool | null = null;
const thumbCache = new Map<string, { bytes: Buffer; mime: "image/png" | "image/jpeg" }>();

/** A small JPEG of a capture (kept by its digest), at most CANVAS_THUMB_BYTES, made through the bounded pool: the
 * capture's bytes are read only once the pool has taken the work and it runs. */
export async function canvasScreenThumb(deps: CanvasReadDeps, scope: CanvasScope, params: CanvasImageParams): Promise<CanvasThumbnail> {
  const { repo, capture } = findCapture(deps, scope, params);
  const key = captureKey(capture);
  const digest = withCapture(deps, repo, capture, (_dirs, _file, hashed) => hashed);
  const cached = thumbCache.get(digest);
  if (cached !== undefined) return { key, digest, ...cached };
  const pool = deps.thumbnails ?? (sharedThumbnails ??= new ThumbnailPool());
  const made = await pool.run(deps.owner ?? "", digest, async () => {
    const source = withCapture(deps, repo, capture, (dirs, file, hashed) => {
      const bytes = dirs.readAt(file, 0, file.stats.size);
      if (bytes === null || hashed !== digest) throw new CanvasReadError("not_found", "That capture changed. Open it again.");
      return bytes;
    });
    const out = await (deps.thumbnail ?? sipsThumbnail)(source);
    if (out.bytes.length > CANVAS_THUMB_BYTES || imageMime(out.bytes) !== out.mime) throw new CanvasReadError("unavailable", "The thumbnail couldn't be made.");
    thumbCache.set(digest, out);
    if (thumbCache.size > 64) thumbCache.delete(thumbCache.keys().next().value!);
    return out;
  });
  return { key, digest, ...made };
}

/**
 * The thumbnail maker on macOS: `/usr/bin/sips` on a private copy of bytes already proved an image (never the capture's
 * own path), with a fixed environment and a deadline (killed past it). Elsewhere, an image already small enough is sent
 * as it is.
 */
export async function sipsThumbnail(image: Buffer, edge: 400 | 720 = CANVAS_THUMB_PIXELS): Promise<{ bytes: Buffer; mime: "image/png" | "image/jpeg" }> {
  const mime = imageMime(image);
  if (mime === null) throw new CanvasReadError("unavailable", "That capture isn't an image.");
  let sips = false;
  try { sips = process.platform === "darwin" && lstatSync("/usr/bin/sips").isFile(); } catch { sips = false; }
  if (!sips) {
    if (image.length <= CANVAS_THUMB_BYTES) return { bytes: image, mime };
    throw new CanvasReadError("unavailable", "Thumbnails are made on macOS.");
  }
  const dir = mkdtempSync(join(tmpdir(), "toolroll-canvas-thumb-"));
  try {
    const input = join(dir, mime === "image/png" ? "in.png" : "in.jpg");
    writeFileSync(input, image, { mode: 0o600, flag: "wx" });
    for (const [pixels, quality] of [[edge, 70], [Math.round(edge * 0.7), 55]] as const) {
      const output = join(dir, `out-${pixels}.jpg`);
      await new Promise<void>((resolve, reject) => {
        execFile("/usr/bin/sips", ["-s", "format", "jpeg", "-s", "formatOptions", String(quality), "-Z", String(pixels), input, "--out", output],
          { timeout: 15_000, killSignal: "SIGKILL", env: { PATH: "/usr/bin:/bin", LANG: "C" }, maxBuffer: 64 * 1024 },
          error => error === null ? resolve() : reject(new CanvasReadError("unavailable", "The thumbnail couldn't be made.")));
      });
      // Our own private folder, made just now (mode 0700): read with the plain checks of a regular, single-link file.
      const made = readOwnFile(output, 4 * CANVAS_THUMB_BYTES);
      if (made !== null && imageMime(made) === "image/jpeg" && made.length <= CANVAS_THUMB_BYTES) return { bytes: made, mime: "image/jpeg" };
    }
    throw new CanvasReadError("unavailable", "The thumbnail couldn't be made small enough.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function readOwnFile(path: string, cap: number): Buffer | null {
  try {
    const stats = lstatSync(path);
    if (!stats.isFile() || stats.nlink !== 1 || stats.size > cap) return null;
    return readFileSync(path);
  } catch { return null; }
}

// ------------------------------------------------------------ pins

const REQUEST_FILE = /^r-[0-9a-f]{10}\.json$/;
const fraction = (value: unknown, fallback: number): number => typeof value === "number" && Number.isFinite(value) ? Math.min(0.98, Math.max(0.02, value)) : fallback;
export const CANVAS_TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

/** Coordinates and hints in the saved review item. A hint is display text, never a file to open. */
export function canvasReviewItem(raw: Record<string, unknown>) {
  const target = record(raw["target"]), canvas = record(raw["canvas"]);
  const hint = (value: unknown, max = 500) => typeof value === "string" ? line(value, max) || null : null;
  const surface = str(canvas?.["surface"], 40);
  const appearance = canvas?.["state"], viewport = canvas?.["viewport"] ?? appearance;
  const variant: CanvasVariant | null = surface === null
    ? viewport === "mobile" || viewport === "desktop" ? viewport : null
    : appearance === "dark" || appearance === "light" ? appearance : null;
  const key = canvas?.["captureKey"], sourceLine = target?.["line"];
  const route = str(canvas?.["route"], 300), path = str(target?.["route"], 300) ?? route;
  return {
    surface, route, path, variant,
    captureKey: typeof key === "string" && /^[0-9a-f]{24}$/.test(key) ? key : null,
    x: fraction(canvas?.["xFrac"], 0.5), y: fraction(canvas?.["yFrac"], 0.35),
    device: hint(canvas?.["device"], 80),
    element: target?.["scope"] === "element" ? hint(target["name"], 200) : null,
    selector: hint(canvas?.["selector"]), file: hint(target?.["file"]),
    line: typeof sourceLine === "number" && Number.isSafeInteger(sourceLine) && sourceLine > 0 ? sourceLine : null,
    screenshot: hint(target?.["screenshot"]) ?? hint(canvas?.["screenshot"]),
  };
}

type PinFile = {
  fields: Omit<CanvasPin, "task" | "status"> & { screen: string };
  item: ReturnType<typeof canvasReviewItem>;
  bytes: Buffer;
  done: boolean;
  named: string | null;
  pendingOptions: { linkedChange: string | null } | null;
};

/** Only submitted options can pass the draft filter, pending confirmation in the project ledger.
 * Neither a request nor its task file proves acceptance or authorship. */
function scanPins<T>(repo: string, listing: CanvasListing, screen: string | undefined, project: (file: PinFile) => T | null): { pins: T[]; more: boolean } {
  return withDirScope(dirs => {
    const folder = youiFolder(dirs, repo, "requests");
    if (folder === null) return { pins: [], more: false };
    const listedNames = dirs.listUpTo(folder, MAX_REQUEST_ENTRIES);
    const names = listedNames.names.filter(name => REQUEST_FILE.test(name)).sort();
    const webByPath = new Map<string, string>();
    const appScreens = new Set<string>();
    for (const section of listing.sections) for (const one of section.screens) {
      if (section.kind === "web" && one.path !== null) webByPath.set(one.path, one.id);
      if (section.kind === "web") webByPath.set(one.title, one.id);
      if (section.kind === "app") appScreens.add(one.id);
    }
    const pins: T[] = [];
    let more = listedNames.more || names.length > MAX_PINS, weight = 0;
    for (const name of names.slice(0, MAX_PINS)) {
      const id = name.slice(0, 12);
      const file = dirs.readFile(folder, name, REQUEST_BYTES);
      if (file === null) continue;
      let raw: Record<string, unknown> | null;
      try { raw = record(JSON.parse(file.bytes.toString("utf8"))); } catch { continue; }
      const body = str(raw?.["body"], REQUEST_BYTES);
      if (raw === null || raw["id"] !== id || body === null || raw["schema"] !== "youi.request/v1") continue;
      const kind = raw["kind"], done = raw["status"] === "addressed" || raw["status"] === "closed";
      const canvas = record(raw["canvas"]), draft = canvas?.["isDraft"];
      const linked = str(canvas?.["linkedTaskId"], 200);
      // Older Mac clients cleared the draft flag when writing the offer, before intake accepted it.
      const oldOffer = draft === false && raw["task"] !== undefined;
      const submitted = draft === true && canvas?.["optionsRequested"] === true;
      const pendingOptions = kind === "options" && (submitted || oldOffer)
        ? { linkedChange: oldOffer ? linked : null } : null;
      if ((kind !== "change" && kind !== "comment" && kind !== "options") || (raw["status"] !== "open" && !done)
        || (raw["canvas"] !== undefined && canvas === null) || (draft !== undefined && draft !== false && !pendingOptions)) continue;
      const item = canvasReviewItem(raw);
      const { surface, route, path, variant, captureKey, element, x, y } = item;
      const on = surface === null ? webByPath.get(path ?? "") ?? webByPath.get(route ?? "")
        : SLUG.test(surface) && path?.startsWith(`app:${surface}/`) && appScreens.has(path) ? path : undefined;
      if (on === undefined || !SCREEN_ID.test(on) || (screen !== undefined && on !== screen)) continue;
      // Legacy requests without a flag are drafts unless the request or its task file names a task.
      const named = linked ?? taskFileTask(dirs, folder, id);
      if (draft === undefined && named === null) continue;
      const fields = { id, screen: on, variant, captureKey, kind, body: paragraphs(body), author: null,
        element, x, y, createdAt: str(raw["createdAt"], 40) } as const;
      const pin = project({ fields, item, bytes: file.bytes, done, named, pendingOptions });
      if (pin === null) continue;
      weight += Buffer.byteLength(JSON.stringify(pin));
      if (weight > PINS_JSON_BUDGET) { more = true; break; }
      pins.push(pin);
    }
    return { pins, more };
  });
}

/** Older phones filed an offer as a change and wrote the task ID directly on the published pin. */
export function matchesOptionsFiling(offer: NonNullable<PinFile["pendingOptions"]>, kind: unknown, taskId: unknown): taskId is string {
  return typeof taskId === "string" && CANVAS_TASK_ID.test(taskId)
    && (kind === "options" || (kind === "change" && offer.linkedChange === taskId));
}

function readPins(deps: CanvasReadDeps, repo: string, listing: CanvasListing, screen?: string): { pins: CanvasPin[]; more: boolean } {
  return scanPins<CanvasPin>(repo, listing, screen, ({ fields, done, named: claimed, pendingOptions }) => {
    const filed = deps.filed?.(repo, fields.id) ?? null;
    const named = filed?.taskId ?? claimed;
    const found = named !== null && CANVAS_TASK_ID.test(named) ? deps.task?.(named, repo) ?? null : null;
    if (pendingOptions && (!matchesOptionsFiling(pendingOptions, filed?.kind, filed?.taskId) || found === null)) return null;
    const task = found === null ? null : { id: found.id, title: found.title === null ? null : line(found.title, 200), status: filed?.status ?? found.status };
    return { ...fields, task, status: done || task?.status === "done" ? "done" : task !== null ? "filed" : "open" };
  });
}

/** Filesystem phase only. The caller must reauthorize before resolving task claims or returning any text. */
export function canvasCandidates(repo: string, screen?: string, home?: () => string) {
  if (!withDirScope(dirs => dirs.root(repo) !== null)) throw new CanvasReadError("not_found", "No such project.");
  const { listing } = locate(home === undefined ? {} : { home }, null, repo, null, false);
  const screens = listing.sections.flatMap(section => section.screens).filter(one => SCREEN_ID.test(one.id));
  if (screen !== undefined && !screens.some(one => one.id === screen)) throw new CanvasReadError("not_found", "No such screen on this Canvas.");
  const result = scanPins(repo, listing, screen, ({ fields, item, bytes, done, named, pendingOptions }) => ({
    ...fields, done, named, pendingOptions, body: screen === undefined ? "" : fields.body,
    version: createHash("sha256").update(bytes).digest("base64url"),
    selector: item.selector, file: item.file, line: item.line,
  }));
  return { screens, ...result };
}

/** The task `<id>.task.json` names (Toolroll writes it; the folder is repo-writable, so it is a claim to check). */
function taskFileTask(dirs: DirScope, folder: HeldDir, id: string): string | null {
  const raw = record(readJson(dirs, folder, `${id}.task.json`, REQUEST_BYTES));
  const task = raw?.["task"];
  return str(record(task)?.["id"], 200) ?? str(task, 200);
}

/** A web read uses the same bounded cache and pin readers. Only saved captures, no checkout commands. */
export function savedCanvas(deps: CanvasReadDeps, scope: CanvasScope, project: string) {
  const repo = resolveCanvasProject(scope, project);
  const { listing } = locate(deps, scope, repo, null, true);
  const notes = { project: listing.project, ...readPins(deps, repo, listing) };
  if (!scope.canSee(repo)) throw new CanvasReadError("not_found", "No such project.");
  return { listing, notes };
}

/** A full size web image, held open for both the digest and the read. */
export function savedCanvasImage(deps: CanvasReadDeps, scope: CanvasScope, params: CanvasImageParams) {
  const { repo, capture } = findCapture(deps, scope, params);
  return withCapture(deps, repo, capture, (dirs, file, digest, mime) => {
    const data = dirs.readAt(file, 0, file.stats.size);
    if (!data || !scope.canSee(repo) || createHash("sha256").update(data).digest("hex") !== digest) {
      throw new CanvasReadError("not_found", "That capture changed. Open it again.");
    }
    return { digest, mime, data };
  });
}

/** A project's pins (on one screen, when named) with their status and the task each became. No git. */
export function canvasPins(deps: CanvasReadDeps, scope: CanvasScope, params: { project: unknown; screen?: unknown }): CanvasPins {
  if (params.screen !== undefined && params.screen !== null && (typeof params.screen !== "string" || !SCREEN_ID.test(params.screen))) {
    throw new CanvasReadError("invalid_params", "screen must be a screen id");
  }
  const repo = resolveCanvasProject(scope, params.project);
  const { listing } = locate(deps, scope, repo, null, false);
  const result = { project: listing.project, ...readPins(deps, repo, listing, typeof params.screen === "string" ? params.screen : undefined) };
  // Proved again after the read.
  if (!scope.canSee(repo)) throw new CanvasReadError("not_found", "No such project.");
  return result;
}

/** Test seam: forget the remembered captures, digests, thumbnails and the shared freshness and pool. */
export function resetCanvasCachesForTest(): void {
  listed.clear();
  digests.clear();
  thumbCache.clear();
  sharedFreshness = null;
  sharedThumbnails = null;
}
