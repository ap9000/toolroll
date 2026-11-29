/**
 * The Canvas, read on this Mac (docs/plans/companion-app: mobile Canvas, step 1): one read layer for the iPhone
 * companion's Canvas and, later, the agent MCP tools. Read only: nothing here writes a pin, a request or a capture.
 *
 * Where the Canvas lives (the Mac app writes all of it; mac/Sources/ToolrollCore/Canvas*.swift):
 * - Web tiles: `~/.cache/toolroll/canvas/<repo hash>/<state key>/<slug>-<desktop|mobile>.png`, the repo hash the first
 *   12 hex of sha256(the project's path), the state key a content key over the project's files (`s-<12 hex>`, plus the
 *   Mac's origin tag `-o<n>`), and a baseline copy under the main branch's short commit. No index: the time is the file's.
 * - App screens (App · iPhone): `<repo hash>/app/<surface>/<state key>/<screen>-<light|dark>.png` beside an
 *   `index.json` (`toolroll.app-captures/v1`, written by scripts/canvas-capture-ios.sh) naming each capture's commit and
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
import { lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { withDirScope, type DirScope, type HeldDir } from "./canvas-fs.js";
import { CanvasFreshness, type Freshness } from "./canvas-freshness.js";

// ------------------------------------------------------------ limits and shapes

export const CANVAS_IMAGE_BYTES = 20 * 1024 * 1024;
export const CANVAS_THUMB_BYTES = 256 * 1024;
export const CANVAS_THUMB_PIXELS = 720;
/** The most a chunk of a full image carries (raw bytes; base64 adds a third, the envelope a little). */
export const CANVAS_CHUNK_BYTES = 256 * 1024;
/** How long a listing waits for an out-of-date check being worked out before it says "unknown". */
export const CANVAS_FRESHNESS_WAIT_MS = 1_500;
const MANIFEST_BYTES = 256 * 1024;
const INDEX_BYTES = 512 * 1024;
const REQUEST_BYTES = 64 * 1024;
const MAX_SURFACES = 8;
const MAX_APP_SCREENS = 60;
const MAX_WEB_SCREENS = 200;
const MAX_STATE_FOLDERS = 64;
const MAX_FILES_PER_FOLDER = 2_000;
const MAX_PINS = 200;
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
  kind: "comment" | "change" | "options";
  status: CanvasPinStatus;
  body: string;
  author: string;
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
export type CanvasTaskLookup = (taskId: string) => { id: string; title: string | null; status: string | null } | null;
/** The store's record of a request filed as a task (youiyoux-intake.ts), or null. */
export type CanvasFiledLookup = (repo: string, requestId: string) => { taskId: string | null; status: string | null } | null;
export type CanvasThumbnailMaker = (image: Buffer) => Promise<{ bytes: Buffer; mime: "image/png" | "image/jpeg" }>;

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
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

/** Outside paragraphs: newlines kept, other control and hidden characters out, at most `max` characters. */
function paragraphs(text: string, max: number): string {
  const clean = text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f\p{Cf}\u2028\u2029]/gu, "").trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

/** A plain path inside the project (and never git pathspec magic: the surface's paths become pathspecs). */
function plainRelativePath(value: string): boolean {
  if (value === "" || value.length > 300 || value.startsWith("/") || value.startsWith("~") || value.startsWith(":") || /[\u0000-\u001f\u007f]/.test(value)) return false;
  return !value.split("/").some(part => part === "" || part === "..");
}

const commitOf = (value: unknown): string | null => typeof value === "string" && /^[0-9a-f]{7,40}$/.test(value) ? value : null;

// ------------------------------------------------------------ the project's own files (data)

interface AppSurface { id: string; label: string; device: string; paths: string[]; appearances: ("light" | "dark")[]; screens: { id: string; title: string; view: string; appearances: ("light" | "dark")[] }[] }

const appearanceList = (value: unknown): ("light" | "dark")[] | null => Array.isArray(value) && value.length > 0 && value.length <= 2 && value.every(one => one === "light" || one === "dark")
  ? [...new Set(value as ("light" | "dark")[])] : null;

/** A folder under the project (`.youi/<part>`), held; null when any step isn't a real folder. */
function youiFolder(scope: DirScope, repo: string, part: "screens" | "requests"): HeldDir | null {
  const root = scope.root(repo);
  const youi = root === null ? null : scope.child(root, ".youi");
  return youi === null ? null : scope.child(youi, part);
}

/** `.youi/screens/app.json` held to the Mac's own rules (CanvasAppSurface.swift parseManifest). */
function readAppManifest(scope: DirScope, repo: string): AppSurface[] {
  const folder = youiFolder(scope, repo, "screens");
  const raw = folder === null ? null : record(readJson(scope, folder, "app.json", MANIFEST_BYTES));
  if (raw === null || raw["schema"] !== "toolroll.app-screens/v1" || !Array.isArray(raw["surfaces"])) return [];
  const surfaces: AppSurface[] = [];
  for (const one of raw["surfaces"].slice(0, MAX_SURFACES)) {
    const surface = record(one);
    const build = record(surface?.["build"]);
    const id = str(surface?.["id"], 40), appearances = appearanceList(surface?.["appearances"]);
    const paths = Array.isArray(surface?.["paths"]) ? (surface["paths"] as unknown[]) : [];
    if (surface === null || id === null || !SLUG.test(id) || surface["kind"] !== "ios" || appearances === null || build === null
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
    surfaces.push({ id, label: line(str(surface["label"], 80) ?? id, 80), device: line(str(surface["device"], 80) ?? "", 80), paths: paths as string[], appearances, screens });
  }
  return surfaces;
}

/** `.youi/screens/screens.json`'s routes (route label and path), or null when there is none. */
function readWebRoutes(scope: DirScope, repo: string): { route: string; path: string }[] | null {
  const folder = youiFolder(scope, repo, "screens");
  const raw = folder === null ? null : record(readJson(scope, folder, "screens.json", MANIFEST_BYTES));
  if (raw === null || !Array.isArray(raw["screens"])) return null;
  const seen = new Set<string>();
  const routes: { route: string; path: string }[] = [];
  for (const one of raw["screens"].slice(0, MAX_WEB_SCREENS)) {
    const entry = record(one);
    const route = str(entry?.["route"], 300), path = str(entry?.["path"], 300);
    if (route === null || path === null || seen.has(route)) continue;
    seen.add(route);
    routes.push({ route: line(route, 300), path: line(path, 300) });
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

/** The project's folders in the capture cache (by its path as recorded, and by its real path), held. The cache's own
 * parents may be links the person made (a moved ~/.cache): its real path is the root; nothing below it may be a link. */
function repoCacheDirs(scope: DirScope, home: string, repo: string): HeldDir[] {
  const root = realOrNull(canvasCacheRoot(home));
  const cache = root === null ? null : scope.root(root);
  if (cache === null) return [];
  const real = realOrNull(repo);
  const hashes = [...new Set([repoHash(repo), ...(real === null ? [] : [repoHash(real)])])];
  return hashes.map(hash => scope.child(cache, hash)).filter((one): one is HeldDir => one !== null);
}

function realOrNull(path: string): string | null {
  try { return realpathSync(path); } catch { return null; }
}

interface Capture { dir: HeldDir; file: string; variant: CanvasVariant; capturedAt: string; commit: string | null; size: number; mtimeMs: number; ino: number; width: number | null; height: number | null; mime: "image/png" | "image/jpeg" }

function captureKey(capture: Pick<Capture, "dir" | "file" | "size" | "mtimeMs" | "ino">): string {
  return createHash("sha256").update(`${capture.dir.path}\0${capture.file}\0${capture.size}\0${capture.mtimeMs}\0${capture.ino}`).digest("hex").slice(0, 24);
}

/** The capture's header, proving it is an image (a file that isn't one is left out). */
function probe(scope: DirScope, dir: HeldDir, file: string): Pick<Capture, "size" | "mtimeMs" | "ino" | "width" | "height" | "mime"> | null {
  const read = scope.readFile(dir, file, CANVAS_IMAGE_BYTES, 24);
  const mime = read === null ? null : imageMime(read.bytes);
  if (read === null || mime === null) return null;
  return { size: read.stats.size, mtimeMs: read.stats.mtimeMs, ino: read.stats.ino, mime, ...pngSize(read.bytes) };
}

interface AppIndex { dir: HeldDir; stateKey: string; device: string | null; commit: string | null; capturedAt: string; captures: Map<string, { file: string; commit: string | null; capturedAt: string }> }

function readCaptureIndex(scope: DirScope, dir: HeldDir, surface: string): AppIndex | null {
  const raw = record(readJson(scope, dir, "index.json", INDEX_BYTES));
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
  return { dir, stateKey: line(stateKey, 80), device: str(raw["device"], 80) === null ? null : line(raw["device"] as string, 80), commit: commitOf(raw["commit"]), capturedAt, captures };
}

/** A folder's entry names, newest first by modification time, bounded. */
function listNames(scope: DirScope, dir: HeldDir): string[] {
  return scope.list(dir, MAX_FILES_PER_FOLDER)
    .map(name => ({ name, at: scope.peek(dir, name)?.mtimeMs ?? 0 }))
    .sort((a, b) => b.at - a.at).map(one => one.name);
}

/** Every capture index of a surface, newest folder first. */
function appIndexes(scope: DirScope, cacheDirs: readonly HeldDir[], surface: string): AppIndex[] {
  const found: AppIndex[] = [];
  for (const cacheDir of cacheDirs) {
    const app = scope.child(cacheDir, "app");
    const folder = app === null ? null : scope.child(app, surface);
    if (folder === null) continue;
    for (const name of listNames(scope, folder).slice(0, MAX_STATE_FOLDERS)) {
      const dir = scope.child(folder, name);
      const index = dir === null ? null : readCaptureIndex(scope, dir, surface);
      if (index !== null) found.push(index);
    }
  }
  return found;
}

/** The surface's capture set: the one of the current state key when it is known and there, else the newest. */
function latestAppIndex(indexes: readonly AppIndex[], stateKey: string | null): AppIndex | null {
  const current = stateKey === null ? undefined : indexes.find(one => one.stateKey === stateKey && one.dir.path.endsWith(`/${stateKey}`));
  if (current !== undefined) return current;
  return indexes.reduce<AppIndex | null>((best, one) => best === null || one.capturedAt > best.capturedAt ? one : best, null);
}

type WebTile = Capture & { folder: string };
interface TileCandidate { dir: HeldDir; file: string; folder: string; variant: "desktop" | "mobile"; at: number }

/** Every web tile in the cache (each slug and viewport, every state folder), newest first, not yet opened: a caller
 * proves only the ones it uses (webTile). */
function webTiles(scope: DirScope, cacheDirs: readonly HeldDir[]): Map<string, TileCandidate[]> {
  const tiles = new Map<string, TileCandidate[]>();
  for (const cacheDir of cacheDirs) {
    for (const folder of listNames(scope, cacheDir).slice(0, MAX_STATE_FOLDERS)) {
      if (folder === "app" || folder === "checkpoints") continue;
      const dir = scope.child(cacheDir, folder);
      if (dir === null) continue;
      for (const file of scope.list(dir, MAX_FILES_PER_FOLDER)) {
        const match = /^([a-z0-9][a-z0-9-]{0,199})-(desktop|mobile)\.png$/.exec(file);
        if (match === null) continue;
        const slot = `${match[1]}#${match[2]}`;
        const list = tiles.get(slot) ?? [];
        list.push({ dir, file, folder, variant: match[2] as "desktop" | "mobile", at: scope.peek(dir, file)?.mtimeMs ?? 0 });
        tiles.set(slot, list);
      }
    }
  }
  for (const list of tiles.values()) list.sort((a, b) => b.at - a.at);
  return tiles;
}

/** A tile candidate opened and proved an image, or null. */
function webTile(scope: DirScope, candidate: TileCandidate): WebTile | null {
  const head = probe(scope, candidate.dir, candidate.file);
  if (head === null) return null;
  // The baseline folder is the main branch's short commit; a state folder names no commit.
  return { dir: candidate.dir, file: candidate.file, folder: candidate.folder, variant: candidate.variant, capturedAt: new Date(head.mtimeMs).toISOString(),
    commit: commitOf(candidate.folder), ...head };
}

/** The newest tile of a slot that proves an image. */
function newestTile(scope: DirScope, candidates: readonly TileCandidate[] | undefined): WebTile | null {
  for (const candidate of candidates ?? []) {
    const tile = webTile(scope, candidate);
    if (tile !== null) return tile;
  }
  return null;
}

// ------------------------------------------------------------ freshness (never on the caller's thread)

let sharedFreshness: CanvasFreshness | null = null;
const freshnessOf = (deps: CanvasReadDeps): CanvasFreshness => deps.freshness ?? (sharedFreshness ??= new CanvasFreshness());

const webPathspecs = (surfaces: readonly AppSurface[]): string[] => [".", ...surfaces.flatMap(one => one.paths).map(path => `:(exclude)${path}`)];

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
  return inScope(scope).slice(0, 200).map(repo => withDirScope(dirs => ({
    id: canvasProjectId(repo, scope.idKey), name: line(projectName(repo), 200),
    hasCanvas: readAppManifest(dirs, repo).length > 0 || repoCacheDirs(dirs, homeOf(deps), repo).length > 0,
  }))).sort((a, b) => Number(b.hasCanvas) - Number(a.hasCanvas) || a.name.localeCompare(b.name));
}

// ------------------------------------------------------------ the listing

interface Keys { web: Freshness | null; surfaces: Map<string, Freshness> }
interface Located { listing: CanvasListing; captures: Map<string, Capture>; repo: string; cacheDirs: HeldDir[]; surfaces: AppSurface[] }

/** The project's Canvas as it is on disk now. `keys`: the out-of-date checks (null: not asked — pins and images). */
function locate(deps: CanvasReadDeps, dirs: DirScope, scope: CanvasScope, repo: string, keys: Keys | null, withPins: boolean): Located {
  const cacheDirs = repoCacheDirs(dirs, homeOf(deps), repo);
  const captures = new Map<string, Capture>();
  const sections: CanvasSection[] = [];
  const surfaces = readAppManifest(dirs, repo);
  const known = (answer: Freshness | null | undefined): string | null => answer?.known === true ? answer.key : null;

  // Web: the routes the Canvas photographs, newest tile per viewport.
  const webKey = known(keys?.web);
  const tiles = webTiles(dirs, cacheDirs);
  // The routes screens.json lists (shown even before their first capture), else every route the cache holds.
  const listed = readWebRoutes(dirs, repo);
  const routes = listed ?? [...new Set([...tiles.keys()].map(slot => slot.split("#")[0]!))].sort().map(slug => ({ route: slug, path: "" }));
  const webScreens: CanvasScreen[] = [];
  let webAt: string | null = null;
  for (const { route, path } of routes) {
    const slug = webSlug(route);
    const variants: CanvasScreenVariant[] = [];
    const current: (boolean | null)[] = [];
    for (const viewport of ["desktop", "mobile"] as const) {
      const tile = newestTile(dirs, tiles.get(`${slug}#${viewport}`));
      if (tile === null) continue;
      captures.set(`web:${slug}#${viewport}`, tile);
      variants.push(variantOf(tile));
      current.push(webKey === null ? null : tile.folder === webKey || tile.folder.startsWith(`${webKey}-o`));
      if (webAt === null || tile.capturedAt > webAt) webAt = tile.capturedAt;
    }
    webScreens.push({ id: `web:${slug}`, title: route, path: path === "" ? null : path, variants, stale: staleOf(current), pins: 0 });
  }
  if (webScreens.length > 0 && (listed !== null || tiles.size > 0)) {
    sections.push({ id: "web", kind: "web", title: "Web", device: null, capturedAt: webAt, commit: null, stale: anyStale(webScreens), screens: webScreens.slice(0, MAX_WEB_SCREENS) });
  }

  // App · iPhone: the manifest's screens, from the capture set of the current state key (else the newest, stale).
  for (const surface of surfaces) {
    const key = known(keys?.surfaces.get(surface.id));
    const index = latestAppIndex(appIndexes(dirs, cacheDirs, surface.id), key);
    const stale = index === null || key === null ? null : index.stateKey !== key;
    const screens: CanvasScreen[] = surface.screens.map(screen => {
      const id = `app:${surface.id}/${screen.id}`;
      const variants: CanvasScreenVariant[] = [];
      for (const appearance of screen.appearances) {
        const entry = index?.captures.get(`${screen.id}#${appearance}`);
        const head = entry === undefined || index === null ? null : probe(dirs, index.dir, entry.file);
        if (entry === undefined || index === null || head === null) continue;
        const capture: Capture = { dir: index.dir, file: entry.file, variant: appearance, capturedAt: entry.capturedAt, commit: entry.commit ?? index.commit, ...head };
        captures.set(`${id}#${appearance}`, capture);
        variants.push(variantOf(capture));
      }
      return { id, title: screen.title, path: screen.view, variants, stale: variants.length === 0 ? null : stale, pins: 0 };
    });
    sections.push({ id: surface.id, kind: "app", title: "App · iPhone", device: index?.device ?? (surface.device === "" ? null : surface.device),
      capturedAt: index?.capturedAt ?? null, commit: index?.commit ?? null, stale, screens });
  }

  const listing: CanvasListing = { project: { id: canvasProjectId(repo, scope.idKey), name: line(projectName(repo), 200), hasCanvas: sections.length > 0 || surfaces.length > 0 }, sections };
  if (withPins) {
    const counts = new Map<string, number>();
    for (const pin of readPins(deps, dirs, repo, listing).pins) if (pin.screen !== null) counts.set(pin.screen, (counts.get(pin.screen) ?? 0) + 1);
    for (const section of sections) for (const screen of section.screens) screen.pins = counts.get(screen.id) ?? 0;
  }
  return { listing, captures, repo, cacheDirs, surfaces };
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

/** A project's Canvas: its sections (Web, App · iPhone), each screen's captures, whether they are out of date (null
 * while that isn't known) and pin counts. The out-of-date checks run on the freshness worker, never here. */
export async function canvasList(deps: CanvasReadDeps, scope: CanvasScope, projectId: unknown): Promise<CanvasListing> {
  const repo = resolveCanvasProject(scope, projectId);
  const surfaces = withDirScope(dirs => readAppManifest(dirs, repo));
  const hasCache = withDirScope(dirs => repoCacheDirs(dirs, homeOf(deps), repo).length > 0);
  const freshness = freshnessOf(deps), wait = deps.freshnessWaitMs ?? CANVAS_FRESHNESS_WAIT_MS;
  const keys: Keys = { web: null, surfaces: new Map() };
  if (hasCache) {
    const [web, ...apps] = await Promise.all([freshness.get(repo, webPathspecs(surfaces), wait), ...surfaces.map(one => freshness.get(repo, one.paths, wait))]);
    keys.web = web ?? null;
    surfaces.forEach((one, index) => keys.surfaces.set(one.id, apps[index]!));
  }
  // Proved again after the wait: the account may have lost the project meanwhile.
  if (!scope.canSee(repo)) throw new CanvasReadError("not_found", "No such project.");
  return withDirScope(dirs => locate(deps, dirs, scope, repo, keys, true).listing);
}

// ------------------------------------------------------------ images

export interface CanvasImageParams { project: unknown; screen: unknown; variant: unknown; key?: unknown }

const SCREEN_ID = /^(web:[a-z0-9][a-z0-9-]{0,199}|app:[a-z0-9][a-z0-9-]{0,39}\/[a-z0-9][a-z0-9-]{0,39})$/;
const VARIANTS = new Set<string>(["light", "dark", "desktop", "mobile"]);

function checkImageParams(params: CanvasImageParams): void {
  if (params.key !== undefined && (typeof params.key !== "string" || !/^[0-9a-f]{24}$/.test(params.key))) throw new CanvasReadError("invalid_params", "key must be a capture key");
  if (typeof params.screen !== "string" || !SCREEN_ID.test(params.screen)) throw new CanvasReadError("invalid_params", "screen is required");
  if (typeof params.variant !== "string" || !VARIANTS.has(params.variant)) throw new CanvasReadError("invalid_params", "variant must be light, dark, desktop or mobile");
}

/** The capture named: by its key when given (wherever it sits in the cache), else the newest. No git. */
function findCapture(deps: CanvasReadDeps, dirs: DirScope, scope: CanvasScope, params: CanvasImageParams): Capture {
  checkImageParams(params);
  const repo = resolveCanvasProject(scope, params.project);
  const located = locate(deps, dirs, scope, repo, null, false);
  const screen = params.screen as string, variant = params.variant as CanvasVariant;
  let capture = located.captures.get(`${screen}#${variant}`);
  if (typeof params.key === "string" && (capture === undefined || captureKey(capture) !== params.key)) {
    const found = captureByKey(dirs, located, screen, variant, params.key);
    if (found === undefined) throw new CanvasReadError("not_found", capture === undefined ? "That screen hasn't been captured." : "That capture changed. Open it again.");
    capture = found;
  }
  if (capture === undefined) throw new CanvasReadError("not_found", "That screen hasn't been captured.");
  return capture;
}

/** The capture of one screen and variant whose key is `key`, looked for in every state folder of the cache. */
function captureByKey(dirs: DirScope, located: Located, screen: string, variant: CanvasVariant, key: string): Capture | undefined {
  const app = /^app:([a-z0-9-]+)\/([a-z0-9-]+)$/.exec(screen);
  if (app !== null) {
    if ((variant !== "light" && variant !== "dark") || !located.surfaces.some(one => one.id === app[1] && one.screens.some(s => s.id === app[2] && s.appearances.includes(variant)))) return undefined;
    for (const index of appIndexes(dirs, located.cacheDirs, app[1]!)) {
      const entry = index.captures.get(`${app[2]}#${variant}`);
      const head = entry === undefined ? null : probe(dirs, index.dir, entry.file);
      if (entry === undefined || head === null) continue;
      const capture: Capture = { dir: index.dir, file: entry.file, variant, capturedAt: entry.capturedAt, commit: entry.commit ?? index.commit, ...head };
      if (captureKey(capture) === key) return capture;
    }
    return undefined;
  }
  if (variant !== "desktop" && variant !== "mobile") return undefined;
  for (const candidate of webTiles(dirs, located.cacheDirs).get(`${screen.slice(4)}#${variant}`) ?? []) {
    const tile = webTile(dirs, candidate);
    if (tile !== null && captureKey(tile) === key) return tile;
  }
  return undefined;
}

/** Digests by capture key (a key names one file at one size, time and inode), so a piece never re-hashes the image. */
const digests = new Map<string, string>();

/** The capture opened and proved the same file the listing named, with its digest; the caller reads ranges. */
function openCapture(dirs: DirScope, capture: Capture): { file: NonNullable<ReturnType<DirScope["openFile"]>>; key: string; digest: string; mime: "image/png" | "image/jpeg" } {
  const gone = () => new CanvasReadError("not_found", "That capture changed. Open it again.");
  const file = dirs.openFile(capture.dir, capture.file, CANVAS_IMAGE_BYTES);
  if (file === null || file.stats.ino !== capture.ino || file.stats.size !== capture.size || file.stats.mtimeMs !== capture.mtimeMs) throw gone();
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
    if (digests.size > 512) digests.delete(digests.keys().next().value!);
  }
  return { file, key, digest, mime };
}

/** One piece of a capture: `offset` and `length` within its bytes (length at most CANVAS_CHUNK_BYTES), with the whole
 * capture's sha256. Only the piece is read (the digest is kept by capture key). */
export function canvasImagePiece(deps: CanvasReadDeps, scope: CanvasScope, params: CanvasImageParams & { offset?: unknown; length?: unknown }): CanvasImagePiece {
  const start = params.offset === undefined ? 0 : params.offset;
  const want = params.length === undefined ? CANVAS_CHUNK_BYTES : params.length;
  if (typeof start !== "number" || !Number.isInteger(start) || start < 0) throw new CanvasReadError("invalid_params", "offset must be a byte offset");
  if (typeof want !== "number" || !Number.isInteger(want) || want < 1 || want > CANVAS_CHUNK_BYTES) throw new CanvasReadError("invalid_params", `length must be 1 to ${CANVAS_CHUNK_BYTES}`);
  return withDirScope(dirs => {
    const capture = findCapture(deps, dirs, scope, params);
    const opened = openCapture(dirs, capture);
    const total = opened.file.stats.size;
    if (start > total) throw new CanvasReadError("invalid_params", "offset is past the end");
    const length = Math.min(want, total - start);
    const data = length === 0 ? Buffer.alloc(0) : dirs.readAt(opened.file, start, length);
    if (data === null) throw new CanvasReadError("not_found", "That capture changed. Open it again.");
    return { key: opened.key, digest: opened.digest, mime: opened.mime, offset: start, length, total, data };
  });
}

/** Bounded thumbnail work (Codex review of 2de983fd, F3): at most `maxRunning` conversions at once and `maxPending`
 * running or waiting (each holding at most one capture's bytes), at most `perOwner` for one owner; the same capture
 * asked again joins the conversion already under way. A reservation lasts until its conversion ends — a caller that
 * goes away (a cancelled stream) doesn't free it — so asking and cancelling in a loop can't pile work up. */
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
        make().then(resolve, reject).finally(() => {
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

/** A small JPEG of a capture (kept by its digest), at most CANVAS_THUMB_BYTES, made through the bounded pool. */
export async function canvasScreenThumb(deps: CanvasReadDeps, scope: CanvasScope, params: CanvasImageParams): Promise<CanvasThumbnail> {
  // The capture is read (bounded at 20 MiB) only when no thumbnail of it is kept and the pool takes it.
  const found = withDirScope(dirs => {
    const capture = findCapture(deps, dirs, scope, params);
    const opened = openCapture(dirs, capture);
    const cached = thumbCache.get(opened.digest);
    if (cached !== undefined) return { key: opened.key, digest: opened.digest, cached, bytes: null };
    const bytes = dirs.readAt(opened.file, 0, opened.file.stats.size);
    if (bytes === null) throw new CanvasReadError("not_found", "That capture changed. Open it again.");
    return { key: opened.key, digest: opened.digest, cached: null, bytes };
  });
  if (found.cached !== null) return { key: found.key, digest: found.digest, ...found.cached };
  const pool = deps.thumbnails ?? (sharedThumbnails ??= new ThumbnailPool());
  const source = found.bytes!;
  const made = await pool.run(deps.owner ?? "", found.digest, async () => {
    const out = await (deps.thumbnail ?? sipsThumbnail)(source);
    if (out.bytes.length > CANVAS_THUMB_BYTES || imageMime(out.bytes) !== out.mime) throw new CanvasReadError("unavailable", "The thumbnail couldn't be made.");
    thumbCache.set(found.digest, out);
    if (thumbCache.size > 64) thumbCache.delete(thumbCache.keys().next().value!);
    return out;
  });
  return { key: found.key, digest: found.digest, ...made };
}

/**
 * The thumbnail maker on macOS: `/usr/bin/sips` on a private copy of bytes already proved an image (never the capture's
 * own path), with a fixed environment and a deadline (killed past it). Elsewhere, an image already small enough is sent
 * as it is.
 */
export async function sipsThumbnail(image: Buffer): Promise<{ bytes: Buffer; mime: "image/png" | "image/jpeg" }> {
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
    for (const [pixels, quality] of [[CANVAS_THUMB_PIXELS, 70], [Math.round(CANVAS_THUMB_PIXELS * 0.7), 55]] as const) {
      const output = `out-${pixels}.jpg`;
      await new Promise<void>((resolve, reject) => {
        execFile("/usr/bin/sips", ["-s", "format", "jpeg", "-s", "formatOptions", String(quality), "-Z", String(pixels), input, "--out", join(dir, output)],
          { timeout: 15_000, killSignal: "SIGKILL", env: { PATH: "/usr/bin:/bin", LANG: "C" }, maxBuffer: 64 * 1024 },
          error => error === null ? resolve() : reject(new CanvasReadError("unavailable", "The thumbnail couldn't be made.")));
      });
      const made = withDirScope(dirs => { const held = dirs.root(realOrNull(dir) ?? dir); return held === null ? null : dirs.readFile(held, output, 4 * CANVAS_THUMB_BYTES); });
      if (made !== null && imageMime(made.bytes) === "image/jpeg" && made.bytes.length <= CANVAS_THUMB_BYTES) return { bytes: made.bytes, mime: "image/jpeg" };
    }
    throw new CanvasReadError("unavailable", "The thumbnail couldn't be made small enough.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------ pins

const REQUEST_FILE = /^r-[0-9a-f]{10}\.json$/;
const fraction = (value: unknown, fallback: number): number => typeof value === "number" && Number.isFinite(value) ? Math.min(0.98, Math.max(0.02, value)) : fallback;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

function readPins(deps: CanvasReadDeps, dirs: DirScope, repo: string, listing: CanvasListing, screen?: string): { pins: CanvasPin[]; more: boolean } {
  const folder = youiFolder(dirs, repo, "requests");
  if (folder === null) return { pins: [], more: false };
  const names = dirs.list(folder, MAX_FILES_PER_FOLDER * 5).filter(name => REQUEST_FILE.test(name)).sort();
  const webByPath = new Map<string, string>();
  const appScreens = new Set<string>();
  for (const section of listing.sections) for (const one of section.screens) {
    if (section.kind === "web" && one.path !== null) webByPath.set(one.path, one.id);
    if (section.kind === "web") webByPath.set(one.title, one.id);
    if (section.kind === "app") appScreens.add(one.id);
  }
  const pins: CanvasPin[] = [];
  let more = names.length > MAX_PINS, weight = 0;
  for (const name of names.slice(0, MAX_PINS)) {
    const id = name.slice(0, 12);
    const raw = record(readJson(dirs, folder, name, REQUEST_BYTES));
    const body = str(raw?.["body"], 8_000);
    if (raw === null || raw["id"] !== id || body === null) continue;
    const kind = raw["kind"] === "comment" || raw["kind"] === "options" ? raw["kind"] : "change";
    const target = record(raw["target"]), canvas = record(raw["canvas"]), author = record(raw["author"]);
    const surface = str(canvas?.["surface"], 40);
    const appearance = canvas?.["state"] === "light" || canvas?.["state"] === "dark" ? canvas["state"] : null;
    const route = str(canvas?.["route"], 300) ?? str(target?.["route"], 300);
    let on: string | null = null;
    if (surface !== null && SLUG.test(surface) && route !== null && appScreens.has(route) && route.startsWith(`app:${surface}/`)) on = route;
    else if (surface === null) on = webByPath.get(str(target?.["route"], 300) ?? "") ?? webByPath.get(route ?? "") ?? null;
    if (screen !== undefined && on !== screen) continue;
    const pin: CanvasPin = {
      id, screen: on, variant: appearance, kind, status: "open", body: paragraphs(body, 2_000),
      author: line(str(author?.["name"], 100) ?? "you", 100) || "you",
      element: target?.["scope"] === "element" && str(target["name"], 200) !== null ? line(target["name"] as string, 200) : null,
      x: fraction(canvas?.["xFrac"], 0.5), y: fraction(canvas?.["yFrac"], 0.35),
      createdAt: str(raw["createdAt"], 40), task: null,
    };
    const filed = deps.filed?.(repo, id) ?? null;
    // The store's record wins; a task the request names is shown only when the reader can see it.
    const named = filed?.taskId ?? str(canvas?.["linkedTaskId"], 200) ?? taskFileTask(dirs, folder, id);
    const task = named !== null && TASK_ID.test(named) ? deps.task?.(named) ?? null : null;
    if (task !== null) pin.task = { id: task.id, title: task.title === null ? null : line(task.title, 200), status: filed?.status ?? task.status };
    const requestDone = raw["status"] === "addressed" || raw["status"] === "closed";
    pin.status = requestDone || pin.task?.status === "done" ? "done" : pin.task !== null ? "filed" : "open";
    weight += Buffer.byteLength(JSON.stringify(pin));
    if (weight > PINS_JSON_BUDGET) { more = true; break; }
    pins.push(pin);
  }
  return { pins, more };
}

/** The task `<id>.task.json` names (Toolroll writes it; the folder is repo-writable, so it is a claim to check). */
function taskFileTask(dirs: DirScope, folder: HeldDir, id: string): string | null {
  const raw = record(readJson(dirs, folder, `${id}.task.json`, REQUEST_BYTES));
  const task = raw?.["task"];
  return str(record(task)?.["id"], 200) ?? str(task, 200);
}

/** A project's pins (on one screen, when named) with their status and the task each became. No git. */
export function canvasPins(deps: CanvasReadDeps, scope: CanvasScope, params: { project: unknown; screen?: unknown }): CanvasPins {
  if (params.screen !== undefined && params.screen !== null && (typeof params.screen !== "string" || !SCREEN_ID.test(params.screen))) {
    throw new CanvasReadError("invalid_params", "screen must be a screen id");
  }
  const repo = resolveCanvasProject(scope, params.project);
  const result = withDirScope(dirs => {
    const { listing } = locate(deps, dirs, scope, repo, null, false);
    return { project: listing.project, ...readPins(deps, dirs, repo, listing, typeof params.screen === "string" ? params.screen : undefined) };
  });
  // Proved again after the read.
  if (!scope.canSee(repo)) throw new CanvasReadError("not_found", "No such project.");
  return result;
}

/** Test seam: forget the kept digests, thumbnails and the shared freshness and pool. */
export function resetCanvasCachesForTest(): void {
  digests.clear();
  thumbCache.clear();
  sharedFreshness = null;
  sharedThumbnails = null;
}

