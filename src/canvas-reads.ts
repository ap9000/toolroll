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
 * `.youi/screens/toolroll` is repo-writable). Every folder on the way is a real folder (never a link) whose real path is
 * where it should be; every file is a regular file with one link, opened without following a link or waiting on a pipe,
 * under a size limit, and an image must be a real PNG or JPEG by its first bytes. A capture index names files only as
 * `<screen>-<appearance>.png` in its own folder: any other name is ignored. What the project holds (app.json,
 * screens.json, requests) is outside text: read under the same file rules, held to limits, cleaned, and only ever data.
 *
 * Account scope: every call takes a CanvasScope — the projects this reader may see (companion/canvas.ts builds it from
 * the account, as companion/reads.ts does). A project out of scope and one that doesn't exist get the same answer.
 * Projects are named to callers by an opaque id (never their path).
 */

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readdirSync, readSync, realpathSync, rmSync, writeFileSync, type Stats } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { viewedGitSync } from "./teardown-git.js";

// ------------------------------------------------------------ limits and shapes

export const CANVAS_IMAGE_BYTES = 20 * 1024 * 1024;
export const CANVAS_THUMB_BYTES = 256 * 1024;
export const CANVAS_THUMB_PIXELS = 720;
/** The most a chunk of a full image carries (raw bytes; base64 adds a third, the envelope a little). */
export const CANVAS_CHUNK_BYTES = 256 * 1024;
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
const STATE_KEY_TTL_MS = 20_000;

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
  /** null: freshness unknown (git couldn't be read). */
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

export interface CanvasImage { bytes: Buffer; mime: "image/png" | "image/jpeg"; digest: string; key: string }

/** A refusal with a code a caller can show (the companion sends it as the RPC error code). */
export class CanvasReadError extends Error {
  constructor(readonly code: "not_found" | "invalid_params" | "unavailable" | "too_large", message: string) {
    super(message);
    this.name = "CanvasReadError";
  }
}

/** The projects a reader may see, and the check again by path (both asked at the moment of the read). */
export interface CanvasScope {
  candidates: () => readonly string[];
  canSee: (repo: string) => boolean;
}

/** A task as the reader may see it, or null (hidden and missing alike). */
export type CanvasTaskLookup = (taskId: string) => { id: string; title: string | null; status: string | null } | null;
/** The store's record of a request filed as a task (youiyoux-intake.ts), or null. */
export type CanvasFiledLookup = (repo: string, requestId: string) => { taskId: string | null; status: string | null } | null;

export interface CanvasReadDeps {
  /** The user's home (the capture cache is `<home>/.cache/toolroll/canvas`). Asked at each read. */
  home?: () => string;
  /** The content key the Mac computes for a set of pathspecs, or null when git can't be read. */
  stateKey?: (repo: string, pathspecs: readonly string[]) => string | null;
  thumbnail?: (image: Buffer) => Promise<{ bytes: Buffer; mime: "image/png" | "image/jpeg" }>;
  task?: CanvasTaskLookup;
  filed?: CanvasFiledLookup;
}

// ------------------------------------------------------------ files, read safely

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const NONBLOCK = constants.O_NONBLOCK ?? 0;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;

const lstatOrNull = (path: string): Stats | null => { try { return lstatSync(path); } catch { return null; } };
const realOrNull = (path: string): string | null => { try { return realpathSync(path); } catch { return null; } };
const plainName = (name: string): boolean => PLAIN_NAME.test(name) && !name.includes("..");

/** `parent/name` when it is a real folder (not a link) whose real path is exactly that; else null. */
function realChild(parent: string, name: string): string | null {
  if (!plainName(name) && name !== ".youi") return null;
  const path = join(parent, name);
  const stats = lstatOrNull(path);
  if (stats === null || stats.isSymbolicLink() || !stats.isDirectory()) return null;
  return realOrNull(path) === path ? path : null;
}

/** A regular file with one link in `dir` (a real folder), read without following a link or blocking, at most `cap`
 * bytes (`prefix`: only that many from the start). null for anything else. */
export function readPlainFile(dir: string, name: string, cap: number, prefix?: number): { bytes: Buffer; stats: Stats } | null {
  if (!plainName(name)) return null;
  const path = join(dir, name);
  const before = lstatOrNull(path);
  if (before === null || before.isSymbolicLink() || !before.isFile()) return null;
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | NOFOLLOW | NONBLOCK); } catch { return null; }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== before.ino || opened.dev !== before.dev || opened.size > cap) return null;
    const want = Math.min(opened.size, prefix ?? opened.size);
    const bytes = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      const read = readSync(fd, bytes, got, want - got, null);
      if (read <= 0) return null;
      got += read;
    }
    return { bytes, stats: opened };
  } catch { return null; } finally { closeSync(fd); }
}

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

function readJson(dir: string, name: string, cap: number): unknown {
  const file = readPlainFile(dir, name, cap);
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

// ------------------------------------------------------------ the project's own files (data)

interface AppSurface { id: string; label: string; device: string; paths: string[]; appearances: ("light" | "dark")[]; screens: { id: string; title: string; view: string; appearances: ("light" | "dark")[] }[] }

const appearanceList = (value: unknown): ("light" | "dark")[] | null => Array.isArray(value) && value.length > 0 && value.length <= 2 && value.every(one => one === "light" || one === "dark")
  ? [...new Set(value as ("light" | "dark")[])] : null;

/** `.youi/screens` of a project: a real folder on a real `.youi`, inside the project; null otherwise. */
function screensFolder(repo: string): string | null {
  const root = realOrNull(repo);
  if (root === null) return null;
  const youi = realChild(root, ".youi");
  return youi === null ? null : realChild(youi, "screens");
}

/** `.youi/screens/app.json` held to the Mac's own rules (CanvasAppSurface.swift parseManifest). */
export function readAppManifest(repo: string): AppSurface[] {
  const folder = screensFolder(repo);
  const raw = folder === null ? null : record(readJson(folder, "app.json", MANIFEST_BYTES));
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
export function readWebRoutes(repo: string): { route: string; path: string }[] | null {
  const folder = screensFolder(repo);
  const raw = folder === null ? null : record(readJson(folder, "screens.json", MANIFEST_BYTES));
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

/** The project's folders in the capture cache (by its path as recorded, and by its real path), each a real folder
 * inside the cache's real path. */
function repoCacheDirs(home: string, repo: string): string[] {
  let dir = realOrNull(home);
  if (dir === null) return [];
  for (const part of [".cache", "toolroll", "canvas"]) {
    // The cache's own parents may be links the person made (a moved ~/.cache); from here down nothing may be.
    const next = realOrNull(join(dir, part));
    if (next === null || !lstatOrNull(next)?.isDirectory()) return [];
    dir = next;
  }
  const real = realOrNull(repo);
  const hashes = [...new Set([repoHash(repo), ...(real === null ? [] : [repoHash(real)])])];
  return hashes.map(hash => realChild(dir!, hash)).filter((one): one is string => one !== null);
}

interface Capture { dir: string; file: string; variant: CanvasVariant; capturedAt: string; commit: string | null; stats: Stats; width: number | null; height: number | null; mime: "image/png" | "image/jpeg" }

function captureKey(capture: Capture): string {
  return createHash("sha256").update(`${capture.dir}\0${capture.file}\0${capture.stats.size}\0${capture.stats.mtimeMs}\0${capture.stats.ino}`).digest("hex").slice(0, 24);
}

/** The capture's header, proving it is an image (a file that isn't one is left out). */
function probe(dir: string, file: string): { stats: Stats; width: number | null; height: number | null; mime: "image/png" | "image/jpeg" } | null {
  const read = readPlainFile(dir, file, CANVAS_IMAGE_BYTES, 24);
  const mime = read === null ? null : imageMime(read.bytes);
  if (read === null || mime === null) return null;
  return { stats: read.stats, mime, ...pngSize(read.bytes) };
}

interface AppIndex { dir: string; stateKey: string; device: string | null; commit: string | null; capturedAt: string; captures: Map<string, { file: string; commit: string | null; capturedAt: string }> }

function readCaptureIndex(dir: string, surface: string): AppIndex | null {
  const raw = record(readJson(dir, "index.json", INDEX_BYTES));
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

const commitOf = (value: unknown): string | null => typeof value === "string" && /^[0-9a-f]{7,40}$/.test(value) ? value : null;

/** The surface's capture set: the folder of the current state key when it has one, else the newest. */
function latestAppIndex(cacheDirs: readonly string[], surface: string, stateKey: string | null): AppIndex | null {
  let best: AppIndex | null = null;
  for (const cacheDir of cacheDirs) {
    const app = realChild(cacheDir, "app");
    const folder = app === null ? null : realChild(app, surface);
    if (folder === null) continue;
    if (stateKey !== null && plainName(stateKey)) {
      const current = realChild(folder, stateKey);
      const index = current === null ? null : readCaptureIndex(current, surface);
      if (index !== null) return index;
    }
    for (const name of listNames(folder).slice(0, MAX_STATE_FOLDERS)) {
      const dir = realChild(folder, name);
      const index = dir === null ? null : readCaptureIndex(dir, surface);
      if (index !== null && (best === null || index.capturedAt > best.capturedAt)) best = index;
    }
  }
  return best;
}

/** A folder's entry names, newest first by modification time, bounded. */
function listNames(dir: string): string[] {
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  return names.filter(plainName).slice(0, MAX_FILES_PER_FOLDER)
    .map(name => ({ name, at: lstatOrNull(join(dir, name))?.mtimeMs ?? 0 }))
    .sort((a, b) => b.at - a.at).map(one => one.name);
}

/** Every web tile in the cache, newest per slug and viewport, and whether it is of the current state key. */
function webTiles(cacheDirs: readonly string[], webKey: string | null): Map<string, Capture & { current: boolean | null }> {
  const tiles = new Map<string, Capture & { current: boolean | null }>();
  for (const cacheDir of cacheDirs) {
    for (const folder of listNames(cacheDir).slice(0, MAX_STATE_FOLDERS)) {
      if (folder === "app" || folder === "checkpoints") continue;
      const dir = realChild(cacheDir, folder);
      if (dir === null) continue;
      let names: string[];
      try { names = readdirSync(dir).slice(0, MAX_FILES_PER_FOLDER); } catch { continue; }
      for (const file of names) {
        const match = /^([\p{Ll}\p{Lo}\p{N}][\p{Ll}\p{Lo}\p{N}-]{0,199})-(desktop|mobile)\.png$/u.exec(file);
        if (match === null) continue;
        const slot = `${match[1]}#${match[2]}`;
        const seen = tiles.get(slot);
        const at = lstatOrNull(join(dir, file));
        if (at === null || (seen !== undefined && seen.stats.mtimeMs >= at.mtimeMs)) continue;
        const head = probe(dir, file);
        if (head === null) continue;
        tiles.set(slot, {
          dir, file, variant: match[2] as "desktop" | "mobile", capturedAt: new Date(head.stats.mtimeMs).toISOString(),
          // The baseline folder is the main branch's short commit; a state folder names no commit.
          commit: commitOf(folder), stats: head.stats, width: head.width, height: head.height, mime: head.mime,
          current: webKey === null ? null : folder === webKey || folder.startsWith(`${webKey}-o`),
        });
      }
    }
  }
  return tiles;
}

// ------------------------------------------------------------ the state key (what makes a capture stale)

const stateKeyMemo = new Map<string, { at: number; key: string | null }>();

/**
 * The content key the Mac computes over a project's files (CanvasAppSurface.swift surfaceStateKey; the capture script's
 * compute_state_key): sha256 over `git ls-files -s`, then each modified or untracked name with its blob hash. Read with
 * the hardened, viewed git (teardown-git.ts viewedGitSync). null when git refuses or can't be read.
 */
export function gitStateKey(repo: string, pathspecs: readonly string[]): string | null {
  const memoKey = `${repo}\0${pathspecs.join("\0")}`;
  const memo = stateKeyMemo.get(memoKey);
  if (memo !== undefined && Date.now() - memo.at < STATE_KEY_TTL_MS) return memo.key;
  let key: string | null = null;
  try {
    const deadline = Date.now() + 15_000;
    const staged = viewedGitSync(repo, ["ls-files", "-s", "-z", "--", ...pathspecs], { buffer: true, deadline, maxBuffer: 64 * 1024 * 1024 });
    if (staged.status === 0) {
      const changed = viewedGitSync(repo, ["ls-files", "-z", "-m", "-o", "--exclude-standard", "--", ...pathspecs], { buffer: true, deadline, maxBuffer: 64 * 1024 * 1024 });
      const names = [...new Set((changed.status === 0 ? changed.stdout : Buffer.alloc(0)).toString("latin1").split("\0").filter(one => one !== ""))]
        .sort((a, b) => Buffer.compare(Buffer.from(a, "latin1"), Buffer.from(b, "latin1"))).slice(0, 20_000);
      const present = names.filter(name => { const st = lstatOrNull(join(repo, Buffer.from(name, "latin1").toString("utf8"))); return st !== null && st.isFile() && !st.isSymbolicLink(); });
      const hashes = new Map<string, string>();
      for (let at = 0; at < present.length; at += 400) {
        const chunk = present.slice(at, at + 400);
        const out = viewedGitSync(repo, ["hash-object", "--no-filters", "--", ...chunk.map(one => Buffer.from(one, "latin1").toString("utf8"))], { buffer: true, deadline });
        if (out.status !== 0) continue;
        out.stdout.toString("utf8").split("\n").filter(one => one !== "").forEach((hash, index) => { if (chunk[index] !== undefined) hashes.set(chunk[index]!, hash); });
      }
      const hasher = createHash("sha256");
      hasher.update(staged.stdout);
      hasher.update("\n--\n");
      for (const name of names) {
        hasher.update(Buffer.from(name, "latin1"));
        hasher.update(`\0${hashes.get(name) ?? "missing"}\n`);
      }
      key = `s-${hasher.digest("hex").slice(0, 12)}`;
    }
  } catch { key = null; }
  stateKeyMemo.set(memoKey, { at: Date.now(), key });
  if (stateKeyMemo.size > 64) stateKeyMemo.delete(stateKeyMemo.keys().next().value!);
  return key;
}

// ------------------------------------------------------------ projects, in scope

/** A project's id for callers: opaque, stable, never its path. */
export const canvasProjectId = (repo: string): string => `p${createHash("sha256").update(repo, "utf8").digest("hex").slice(0, 16)}`;
const projectName = (repo: string): string => repo.split(/[\\/]/).filter(one => one !== "").pop() ?? repo;

function inScope(scope: CanvasScope): string[] {
  return [...new Set(scope.candidates())].filter(repo => scope.canSee(repo));
}

/** The project a caller named, if the reader may see it; hidden and missing answer alike. */
export function resolveCanvasProject(scope: CanvasScope, id: unknown): string {
  if (typeof id !== "string" || !/^p[0-9a-f]{16}$/.test(id)) throw new CanvasReadError("invalid_params", "project is required");
  const repo = inScope(scope).find(one => canvasProjectId(one) === id);
  // Proved again by path: the list filter alone is never the check.
  if (repo === undefined || !scope.canSee(repo)) throw new CanvasReadError("not_found", "No such project.");
  return repo;
}

const homeOf = (deps: CanvasReadDeps): string => deps.home?.() ?? homedir();

function projectOf(deps: CanvasReadDeps, repo: string): CanvasProject {
  const hasCanvas = readAppManifest(repo).length > 0 || repoCacheDirs(homeOf(deps), repo).length > 0;
  return { id: canvasProjectId(repo), name: line(projectName(repo), 200), hasCanvas };
}

export function canvasProjects(deps: CanvasReadDeps, scope: CanvasScope): CanvasProject[] {
  return inScope(scope).slice(0, 200).map(repo => projectOf(deps, repo))
    .sort((a, b) => Number(b.hasCanvas) - Number(a.hasCanvas) || a.name.localeCompare(b.name));
}

// ------------------------------------------------------------ the listing

interface Located { listing: CanvasListing; captures: Map<string, Capture>; repo: string; cacheDirs: string[]; surfaces: AppSurface[] }

/** `list`: with pin counts; `pins`: without; `image`: without git (which captures are current doesn't matter to a read
 * by key, and an image read never runs git on the console's thread). */
function locate(deps: CanvasReadDeps, scope: CanvasScope, projectId: unknown, mode: "list" | "pins" | "image"): Located {
  const repo = resolveCanvasProject(scope, projectId);
  const stateKey = mode === "image" ? () => null : deps.stateKey ?? gitStateKey;
  const cacheDirs = repoCacheDirs(homeOf(deps), repo);
  const captures = new Map<string, Capture>();
  const sections: CanvasSection[] = [];
  const surfaces = readAppManifest(repo);

  // Web: the routes the Canvas photographs, newest tile per viewport.
  const webKey = cacheDirs.length === 0 ? null : stateKey(repo, [".", ...surfaces.flatMap(one => one.paths).map(path => `:(exclude)${path}`)]);
  const tiles = webTiles(cacheDirs, webKey);
  // The routes screens.json lists (shown even before their first capture), else every route the cache holds.
  const listed = readWebRoutes(repo);
  const routes = listed ?? [...new Set([...tiles.keys()].map(slot => slot.split("#")[0]!))].sort().map(slug => ({ route: slug, path: "" }));
  const webScreens: CanvasScreen[] = [];
  let webAt: string | null = null;
  for (const { route, path } of routes) {
    const slug = webSlug(route);
    const variants: CanvasScreenVariant[] = [];
    const current: (boolean | null)[] = [];
    for (const viewport of ["desktop", "mobile"] as const) {
      const tile = tiles.get(`${slug}#${viewport}`);
      if (tile === undefined) continue;
      const id = `web:${slug}`;
      captures.set(`${id}#${viewport}`, tile);
      variants.push(variantOf(tile));
      current.push(tile.current);
      if (webAt === null || tile.capturedAt > webAt) webAt = tile.capturedAt;
    }
    webScreens.push({ id: `web:${slug}`, title: route, path: path === "" ? null : path, variants, stale: staleOf(current), pins: 0 });
  }
  if (webScreens.length > 0 && (listed !== null || tiles.size > 0)) {
    sections.push({ id: "web", kind: "web", title: "Web", device: null, capturedAt: webAt, commit: null, stale: anyStale(webScreens), screens: webScreens.slice(0, MAX_WEB_SCREENS) });
  }

  // App · iPhone: the manifest's screens, from the capture set of the current state key (else the newest, stale).
  for (const surface of surfaces) {
    const key = stateKey(repo, surface.paths);
    const index = latestAppIndex(cacheDirs, surface.id, key);
    const stale = index === null ? null : key === null ? null : index.stateKey !== key;
    const screens: CanvasScreen[] = surface.screens.map(screen => {
      const id = `app:${surface.id}/${screen.id}`;
      const variants: CanvasScreenVariant[] = [];
      for (const appearance of screen.appearances) {
        const entry = index?.captures.get(`${screen.id}#${appearance}`);
        const head = entry === undefined || index === null ? null : probe(index.dir, entry.file);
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

  const listing: CanvasListing = { project: { id: canvasProjectId(repo), name: line(projectName(repo), 200), hasCanvas: sections.length > 0 || surfaces.length > 0 }, sections };
  if (mode === "list") {
    const counts = new Map<string, number>();
    for (const pin of readPins(deps, repo, listing).pins) if (pin.screen !== null) counts.set(pin.screen, (counts.get(pin.screen) ?? 0) + 1);
    for (const section of sections) for (const screen of section.screens) screen.pins = counts.get(screen.id) ?? 0;
  }
  return { listing, captures, repo, cacheDirs, surfaces };
}

function variantOf(capture: Capture): CanvasScreenVariant {
  return { variant: capture.variant, key: captureKey(capture), capturedAt: capture.capturedAt, commit: capture.commit, bytes: capture.stats.size,
    width: capture.width, height: capture.height, mime: capture.mime };
}

const staleOf = (current: readonly (boolean | null)[]): boolean | null => current.length === 0 || current.some(one => one === null) ? null : !current.some(one => one === true);
const anyStale = (screens: readonly CanvasScreen[]): boolean | null => {
  const known = screens.filter(one => one.variants.length > 0).map(one => one.stale);
  return known.some(one => one === null) ? null : known.some(one => one === true);
};

/** A project's Canvas: its sections (Web, App · iPhone), each screen's captures, freshness and pin count. */
export function canvasList(deps: CanvasReadDeps, scope: CanvasScope, projectId: unknown): CanvasListing {
  return locate(deps, scope, projectId, "list").listing;
}

// ------------------------------------------------------------ images

export interface CanvasImageParams { project: unknown; screen: unknown; variant: unknown; key?: unknown }

const SCREEN_ID = /^(web:[\p{Ll}\p{Lo}\p{N}][\p{Ll}\p{Lo}\p{N}-]{0,199}|app:[a-z0-9][a-z0-9-]{0,39}\/[a-z0-9][a-z0-9-]{0,39})$/u;
const VARIANTS = new Set<string>(["light", "dark", "desktop", "mobile"]);

/** The verified bytes of one capture: found through the listing (never a path a caller or an index names). */
export function canvasScreenImage(deps: CanvasReadDeps, scope: CanvasScope, params: CanvasImageParams): CanvasImage {
  if (params.key !== undefined && (typeof params.key !== "string" || !/^[0-9a-f]{24}$/.test(params.key))) throw new CanvasReadError("invalid_params", "key must be a capture key");
  if (typeof params.screen !== "string" || !SCREEN_ID.test(params.screen)) throw new CanvasReadError("invalid_params", "screen is required");
  if (typeof params.variant !== "string" || !VARIANTS.has(params.variant)) throw new CanvasReadError("invalid_params", "variant must be light, dark, desktop or mobile");
  const located = locate(deps, scope, params.project, "image");
  let capture = located.captures.get(`${params.screen}#${params.variant}`);
  // The capture the listing named, wherever it is in the cache (the current state's folder may not be the newest).
  if (typeof params.key === "string" && (capture === undefined || captureKey(capture) !== params.key)) {
    capture = captureByKey(located, params.screen, params.variant as CanvasVariant, params.key) ?? capture;
  }
  if (capture === undefined) throw new CanvasReadError("not_found", "That screen hasn't been captured.");
  const read = readPlainFile(capture.dir, capture.file, CANVAS_IMAGE_BYTES);
  const mime = read === null ? null : imageMime(read.bytes);
  // Re-read now: the same file the listing proved (same inode), still a real image under the limit.
  if (read === null || mime === null || read.stats.ino !== capture.stats.ino) throw new CanvasReadError("not_found", "That screen hasn't been captured.");
  const key = captureKey({ ...capture, stats: read.stats });
  // A caller reading a capture in pieces names the one it started: a newer capture is never spliced into it.
  if (params.key !== undefined && params.key !== key) throw new CanvasReadError("not_found", "That capture changed. Open it again.");
  return { bytes: read.bytes, mime, digest: createHash("sha256").update(read.bytes).digest("hex"), key };
}

/** The capture of one screen and variant whose key is `key`, looked for in every state folder of the cache. */
function captureByKey(located: Located, screen: string, variant: CanvasVariant, key: string): Capture | undefined {
  const app = /^app:([a-z0-9-]+)\/([a-z0-9-]+)$/.exec(screen);
  for (const cacheDir of located.cacheDirs) {
    if (app !== null) {
      if ((variant !== "light" && variant !== "dark") || !located.surfaces.some(one => one.id === app[1] && one.screens.some(s => s.id === app[2] && s.appearances.includes(variant)))) return undefined;
      const appDir = realChild(cacheDir, "app");
      const folder = appDir === null ? null : realChild(appDir, app[1]!);
      for (const name of folder === null ? [] : listNames(folder).slice(0, MAX_STATE_FOLDERS)) {
        const dir = realChild(folder!, name);
        const index = dir === null ? null : readCaptureIndex(dir, app[1]!);
        const entry = index?.captures.get(`${app[2]}#${variant}`);
        const head = entry === undefined || index === null ? null : probe(index.dir, entry.file);
        if (index === null || entry === undefined || head === null) continue;
        const capture: Capture = { dir: index.dir, file: entry.file, variant, capturedAt: entry.capturedAt, commit: entry.commit ?? index.commit, ...head };
        if (captureKey(capture) === key) return capture;
      }
    } else {
      if (variant !== "desktop" && variant !== "mobile") return undefined;
      const file = `${screen.slice(4)}-${variant}.png`;
      for (const name of listNames(cacheDir).slice(0, MAX_STATE_FOLDERS)) {
        const dir = name === "app" || name === "checkpoints" ? null : realChild(cacheDir, name);
        const head = dir === null ? null : probe(dir, file);
        if (dir === null || head === null) continue;
        const capture: Capture = { dir, file, variant, capturedAt: new Date(head.stats.mtimeMs).toISOString(), commit: commitOf(name), ...head };
        if (captureKey(capture) === key) return capture;
      }
    }
  }
  return undefined;
}

/** One piece of a capture: `offset` and `length` within its bytes (length at most CANVAS_CHUNK_BYTES). */
export function canvasImageChunk(image: CanvasImage, offset: unknown, length: unknown): { offset: number; length: number; total: number; data: Buffer } {
  const start = offset === undefined ? 0 : offset;
  const want = length === undefined ? CANVAS_CHUNK_BYTES : length;
  if (typeof start !== "number" || !Number.isInteger(start) || start < 0) throw new CanvasReadError("invalid_params", "offset must be a byte offset");
  if (typeof want !== "number" || !Number.isInteger(want) || want < 1 || want > CANVAS_CHUNK_BYTES) throw new CanvasReadError("invalid_params", `length must be 1 to ${CANVAS_CHUNK_BYTES}`);
  if (start > image.bytes.length) throw new CanvasReadError("invalid_params", "offset is past the end");
  const data = image.bytes.subarray(start, Math.min(image.bytes.length, start + want));
  return { offset: start, length: data.length, total: image.bytes.length, data };
}

const thumbCache = new Map<string, { bytes: Buffer; mime: "image/png" | "image/jpeg" }>();

/** A small JPEG of a capture (cached by its digest), at most CANVAS_THUMB_BYTES. */
export async function canvasScreenThumb(deps: CanvasReadDeps, scope: CanvasScope, params: CanvasImageParams): Promise<CanvasImage> {
  const image = canvasScreenImage(deps, scope, params);
  const cached = thumbCache.get(image.digest);
  if (cached !== undefined) return { bytes: cached.bytes, mime: cached.mime, digest: image.digest, key: image.key };
  const made = await (deps.thumbnail ?? sipsThumbnail)(image.bytes);
  if (made.bytes.length > CANVAS_THUMB_BYTES || imageMime(made.bytes) !== made.mime) throw new CanvasReadError("unavailable", "The thumbnail couldn't be made.");
  thumbCache.set(image.digest, made);
  if (thumbCache.size > 64) thumbCache.delete(thumbCache.keys().next().value!);
  return { bytes: made.bytes, mime: made.mime, digest: image.digest, key: image.key };
}

/**
 * The thumbnail maker on macOS: `/usr/bin/sips` on a private copy of bytes already proved an image (never the capture's
 * own path), with a fixed environment and a deadline. Elsewhere, an image already small enough is sent as it is.
 */
export async function sipsThumbnail(image: Buffer): Promise<{ bytes: Buffer; mime: "image/png" | "image/jpeg" }> {
  const mime = imageMime(image);
  if (mime === null) throw new CanvasReadError("unavailable", "That capture isn't an image.");
  if (process.platform !== "darwin" || lstatOrNull("/usr/bin/sips") === null) {
    if (image.length <= CANVAS_THUMB_BYTES) return { bytes: image, mime };
    throw new CanvasReadError("unavailable", "Thumbnails are made on macOS.");
  }
  const dir = mkdtempSync(join(tmpdir(), "toolroll-canvas-thumb-"));
  try {
    const input = join(dir, mime === "image/png" ? "in.png" : "in.jpg");
    writeFileSync(input, image, { mode: 0o600, flag: "wx" });
    for (const [pixels, quality] of [[CANVAS_THUMB_PIXELS, 70], [Math.round(CANVAS_THUMB_PIXELS * 0.7), 55]] as const) {
      const output = join(dir, `out-${pixels}.jpg`);
      await new Promise<void>((resolve, reject) => {
        execFile("/usr/bin/sips", ["-s", "format", "jpeg", "-s", "formatOptions", String(quality), "-Z", String(pixels), input, "--out", output],
          { timeout: 15_000, killSignal: "SIGKILL", env: { PATH: "/usr/bin:/bin", LANG: "C" }, maxBuffer: 64 * 1024 },
          error => error === null ? resolve() : reject(new CanvasReadError("unavailable", "The thumbnail couldn't be made.")));
      });
      const made = readPlainFile(dir, `out-${pixels}.jpg`, 4 * CANVAS_THUMB_BYTES);
      if (made !== null && imageMime(made.bytes) === "image/jpeg" && made.bytes.length <= CANVAS_THUMB_BYTES) return { bytes: made.bytes, mime: "image/jpeg" };
    }
    throw new CanvasReadError("unavailable", "The thumbnail couldn't be made small enough.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------ pins

const REQUEST_FILE = /^r-[0-9a-f]{10}\.json$/;

function requestsFolder(repo: string): string | null {
  const root = realOrNull(repo);
  const youi = root === null ? null : realChild(root, ".youi");
  return youi === null ? null : realChild(youi, "requests");
}

const fraction = (value: unknown, fallback: number): number => typeof value === "number" && Number.isFinite(value) ? Math.min(0.98, Math.max(0.02, value)) : fallback;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

function readPins(deps: CanvasReadDeps, repo: string, listing: CanvasListing, screen?: string): { pins: CanvasPin[]; more: boolean } {
  const folder = requestsFolder(repo);
  if (folder === null) return { pins: [], more: false };
  let names: string[];
  try { names = readdirSync(folder).filter(name => REQUEST_FILE.test(name)).sort(); } catch { return { pins: [], more: false }; }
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
    const raw = record(readJson(folder, name, REQUEST_BYTES));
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
    const named = filed?.taskId ?? str(canvas?.["linkedTaskId"], 200) ?? taskFileTask(folder, id);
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
function taskFileTask(folder: string, id: string): string | null {
  const raw = record(readJson(folder, `${id}.task.json`, REQUEST_BYTES));
  const task = raw?.["task"];
  return str(record(task)?.["id"], 200) ?? str(task, 200);
}

/** A project's pins (on one screen, when named) with their status and the task each became. */
export function canvasPins(deps: CanvasReadDeps, scope: CanvasScope, params: { project: unknown; screen?: unknown }): CanvasPins {
  if (params.screen !== undefined && params.screen !== null && (typeof params.screen !== "string" || !SCREEN_ID.test(params.screen))) {
    throw new CanvasReadError("invalid_params", "screen must be a screen id");
  }
  const { listing, repo } = locate(deps, scope, params.project, "pins");
  const read = readPins(deps, repo, listing, typeof params.screen === "string" ? params.screen : undefined);
  // Proved again after the read.
  if (!scope.canSee(repo)) throw new CanvasReadError("not_found", "No such project.");
  return { project: listing.project, ...read };
}

/** Test seam: forget the memoised state keys and thumbnails. */
export function resetCanvasCachesForTest(): void {
  stateKeyMemo.clear();
  thumbCache.clear();
}
