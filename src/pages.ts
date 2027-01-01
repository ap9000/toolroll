/**
 * Canvas Phase 1, slice 1: Pages are plain git files, docs/pages/<slug>.md in a project, with a
 * "toolroll: page/v1" frontmatter. This module reads, lists, creates and edits them, parses wiki-links
 * ([[page-slug]], [[rm-N]]) and live roadmap embeds ([[roadmap:board=<id> view=<view>]]), and computes backlinks.
 * The project file remains authoritative.
 */
import { pageReferences, roadmapEmbed } from "./contracts/page-blocks.js";
import { homedir } from "node:os";
import { ensureGitViewsRoot, gitViewsRoot } from "./git-views.js";
import { acquireDeploymentLock } from "./deploy-lock.js";
import { validPageApp } from "./page-app.js";
import { pageDecision } from "./page-decision.js";
import { changeSection } from "./page-sections.js";
import { isUtf8 } from "node:buffer";
import { isDeepStrictEqual } from "node:util";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, unlinkSync, openSync, opendirSync, readSync, realpathSync, renameSync, writeFileSync, type BigIntStats } from "node:fs";
import { join } from "node:path";
import { isMap, isNode, isScalar, parseDocument } from "yaml";
export { pageBase, pageProjectId } from "./page-history.js";
import { PAGE_APP_CSP, PAGE_APP_FALLBACK, type PageApp, type SectionChange,
  MAX_PAGE_BYTES, PAGE_TOO_LARGE, PAGE_GENRES, PAGE_STATUSES, pageParts, plainPreview, type Backlink, type PageBlocksRequest, type PageFailure, type PageFrontmatter,
  type PageGenre, type PageOption, type PageProject, type PageRead, type PageRecord, type PageReturn, type PageStatus,
  type PageSummary, type ResolvedLink } from "./contracts/canvas-page.js";
import { readPageRoadmap, readRoadmapBoard, repoVisibleTo, type RoadmapViewerAccess } from "./roadmap-reads.js";
import type { Store } from "./store.js";
export type { Backlink, PageOption, PageRecord, PageReturn, PageSummary, ResolvedLink } from "./contracts/canvas-page.js";

const PAGE_SCHEMA = "page/v1";
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/;
const MAX_PAGES = 500;
export const MAX_RECENT_PROJECTS = 200;
const MAX_ATTACHMENTS = 20;
const THREAD_ID = /^[a-f0-9]{32}$/;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const OPTION_KEY = /^[A-Z]$/;

export type PageListFilter = { query?: string; visibleText?: (value: string) => string; threadId?: string; taskId?: string };
type Result<T> = ({ ok: true } & T) | PageFailure;

const fail = (status: number, error: string, message: string): PageFailure => ({ ok: false, status, error, message });

/** A slug is a plain lowercase file name: no dots, slashes, escapes or leading dashes, so it can never leave docs/pages. */
export function pageSlugProblem(slug: unknown): string | null {
  if (typeof slug !== "string" || slug.length === 0) return "slug is required";
  if (slug.length > 80) return "slug is longer than 80 characters";
  if (!SLUG.test(slug)) return "slug must be lowercase letters, digits and single dashes (no dots, slashes or spaces)";
  return null;
}

export function isPageGenre(value: unknown): value is PageGenre {
  return typeof value === "string" && (PAGE_GENRES as readonly string[]).includes(value);
}

const TEMPLATES: Record<PageGenre, string> = {
  app: "",
  note: "# {{title}}\n\n",
  spec: "# {{title}}\n\n## Goal\n\n## Requirements\n\n## Out of scope\n\n## Open questions\n",
  roadmap: "# {{title}}\n\n[[roadmap:board=global view=board]]\n",
  design: "# {{title}}\n\n## Goal\n\n## Layout\n",
  "user-journey": "# {{title}}\n\n## Who\n\n## Steps\n\n1. \n\n## Done when\n",
  "ab-decision": "# {{title}}\n\n## Option A\n\n## Option B\n\n## Decision\n\n## Why\n",
  deck: "# {{title}}\n\n---\n\n## Slide 1\n\n---\n\n## Slide 2\n",
};

const quote = (value: string) => JSON.stringify(value);

function renderPage(frontmatter: PageFrontmatter, body: string): string {
  const lines = [
    "---",
    "toolroll: " + PAGE_SCHEMA,
    "title: " + quote(frontmatter.title),
    "genre: " + frontmatter.genre,
    "status: " + frontmatter.status,
    "updated_at: " + quote(frontmatter.updated_at),
  ];
  if (frontmatter.updated_by !== null) lines.push("updated_by: " + quote(frontmatter.updated_by));
  if (frontmatter.rationale !== null) lines.push("rationale: " + quote(frontmatter.rationale));
  lines.push("links: [" + frontmatter.links.map(quote).join(", ") + "]");
  if (frontmatter.thread_ids.length > 0) lines.push("thread_ids: [" + frontmatter.thread_ids.map(quote).join(", ") + "]");
  if (frontmatter.task_ids.length > 0) lines.push("task_ids: [" + frontmatter.task_ids.map(quote).join(", ") + "]");
  if (frontmatter.chosen_option !== null) lines.push("chosen_option: " + quote(frontmatter.chosen_option));
  lines.push("---", "");
  return lines.join("\n") + body;
}

const digestOf = (text: string) => createHash("sha256").update(text).digest("hex");

/** A local draft survives a new session but never follows a different workspace or account. */
export function pageDraftScope(store: Store, person: string): string {
  return digestOf(JSON.stringify([store.workspaceIdentity().id, person, store.accountOf(person)?.generation]));
}

// Never expose unrecognized YAML or its raw spelling on a read response.
const headers = new WeakMap<PageRecord, string>();
// Keep source out of every serializable Page, including cached previews, Git
// history, live block scans, Library search and the input to static exports.
const apps = new WeakMap<PageRecord, string>();

export function pageSource(page: PageRecord): string {
  if (page.frontmatter.genre !== "app") return page.body;
  const source = apps.get(page);
  if (source === undefined) throw Error("Read this app again.");
  return source;
}

export function pageHeader(page: PageRecord): string {
  const header = headers.get(page);
  if (header === undefined) throw Error("Read this page again.");
  return header;
}

/** Splits and validates a page file. */
export function parsePage(slug: string, text: string): Result<{ page: PageRecord }> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!match) return fail(422, "no-frontmatter", "The page has no frontmatter block.");
  let data: Record<string, unknown>;
  try {
    const doc = parseDocument(match[1]!);
    const value: unknown = doc.errors.length > 0 ? null : doc.toJS();
    if (typeof value !== "object" || value === null || Array.isArray(value)) return fail(422, "bad-frontmatter", "The page frontmatter is not a valid YAML mapping.");
    data = value as Record<string, unknown>;
  } catch {
    return fail(422, "bad-frontmatter", "The page frontmatter is not valid YAML.");
  }
  if (data["toolroll"] !== PAGE_SCHEMA) return fail(422, "not-a-page", 'The page frontmatter must say "toolroll: page/v1".');
  const title = typeof data["title"] === "string" ? data["title"].trim() : "";
  if (title === "" || title.length > 200) return fail(422, "bad-title", "The page needs a title of 1 to 200 characters.");
  const genre = data["genre"] ?? "note";
  if (!isPageGenre(genre)) return fail(422, "bad-genre", "genre must be one of " + PAGE_GENRES.join(", ") + ".");
  const status = data["status"] ?? "draft";
  if (typeof status !== "string" || !(PAGE_STATUSES as readonly string[]).includes(status)) return fail(422, "bad-status", "status must be one of " + PAGE_STATUSES.join(", ") + ".");
  const updated = data["updated_at"];
  const updatedAt = updated instanceof Date ? updated.toISOString() : typeof updated === "string" ? updated : "";
  const links = Array.isArray(data["links"]) ? data["links"].filter((one): one is string => typeof one === "string" && pageSlugProblem(one) === null) : [];
  const str = (key: string) => (typeof data[key] === "string" ? (data[key] as string) : null);
  const ids = (key: string, shape: RegExp) => (Array.isArray(data[key])
    ? [...new Set(data[key].filter((one): one is string => typeof one === "string" && shape.test(one)))].slice(0, MAX_ATTACHMENTS) : []);
  const chosen = typeof data["chosen_option"] === "string" && OPTION_KEY.test(data["chosen_option"]) ? data["chosen_option"] : null;
  const body = match[2] ?? "";
  if (genre === "app") {
    if (Buffer.byteLength(text) > MAX_PAGE_BYTES) return pageTooLarge();
    if (!validPageApp(body) || chosen !== null) {
      return fail(422, "bad-app", "Use one offline HTML document with <html> and </html>. Keep scripts and styles inline and remove links and forms.");
    }
  }
  const page: PageRecord = { slug, path: "docs/pages/" + slug + ".md", digest: digestOf(text), body: genre === "app" ? PAGE_APP_FALLBACK : body,
    frontmatter: { title, genre, status: status as PageStatus, updated_at: updatedAt, updated_by: str("updated_by"), rationale: str("rationale"), links,
      thread_ids: ids("thread_ids", THREAD_ID), task_ids: ids("task_ids", TASK_ID), chosen_option: chosen } };
  if (genre === "app") apps.set(page, body);
  headers.set(page, text.slice(0, text.length - body.length));
  return { ok: true, page };
}

/** docs/pages under the project, only when every folder on the way is a real folder (never a link). Null when absent. */
function pagesDir(project: string, create: boolean): string | null {
  let root: string;
  try { root = realpathSync(project); } catch { return null; }
  if (root !== project) return null;
  let dir = root;
  for (const part of ["docs", "pages"]) {
    dir = join(dir, part);
    let stat = lstatSync(dir, { throwIfNoEntry: false });
    if (stat === undefined) {
      if (!create) return null;
      try { mkdirSync(dir); } catch { return null; }
      stat = lstatSync(dir, { throwIfNoEntry: false });
    }
    if (stat === undefined || !stat.isDirectory() || stat.isSymbolicLink()) return null;
  }
  return dir;
}

type ParsedPage = Result<{ page: PageRecord }>;
type CachedPage = { stat: BigIntStats; parsed: ParsedPage; summary?: PageSummary; lastSearch?: { query: string; matches: boolean } };
const pageCaches = new Map<string, Map<string, CachedPage>>();
const MAX_CACHED_PROJECTS = 4;

function cacheFor(dir: string) {
  const cache = pageCaches.get(dir) ?? new Map<string, CachedPage>();
  pageCaches.delete(dir);
  pageCaches.set(dir, cache);
  if (pageCaches.size > MAX_CACHED_PROJECTS) pageCaches.delete(pageCaches.keys().next().value!);
  return cache;
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return b.isFile() && b.nlink === 1n && a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function pageFile(dir: string, slug: string, cache?: Map<string, CachedPage>): CachedPage | null {
  return readCachedPage(dir, slug, cache, entry => entry);
}

function readCachedPage<T extends { stat: BigIntStats }>(dir: string, slug: string, cache: Map<string, T> | undefined,
  select: (entry: CachedPage) => T): T | null {
  const path = join(dir, slug + ".md");
  let fd: number | undefined;
  try {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size > MAX_PAGE_BYTES) return null;
    const prior = cache?.get(path);
    if (prior && sameFile(prior.stat, stat)) return prior;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!sameFile(stat, fstatSync(fd, { bigint: true }))) return null;
    const data = Buffer.alloc(Number(stat.size));
    for (let offset = 0; offset < data.length;) {
      const n = readSync(fd, data, offset, data.length - offset, null);
      if (!n) return null;
      offset += n;
    }
    if (!sameFile(stat, lstatSync(path, { bigint: true })) || realpathSync(path) !== path) return null;
    if (!isUtf8(data)) return null;
    const entry = select({ stat, parsed: parsePage(slug, data.toString("utf8")) });
    if (cache) {
      cache.delete(path);
      cache.set(path, entry);
      if (cache.size > MAX_PAGES) cache.delete(cache.keys().next().value!);
    }
    return entry;
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}

// Count directory entries, including files that do not look like Pages. One extra
// entry distinguishes a full directory from an incomplete listing.
function pageFiles(dir: string, scan: { truncated: boolean; remaining?: number }): string[] {
  const names: string[] = [];
  try {
    const entries = opendirSync(dir, { bufferSize: 1 });
    try {
      for (let n = 0; ; n++) {
        const entry = entries.readSync();
        if (!entry) break;
        if (n === MAX_PAGES || scan.remaining === 0) { scan.truncated = true; break; }
        if (scan.remaining !== undefined) scan.remaining--;
        const name = entry.name;
        if (name.endsWith(".md") && pageSlugProblem(name.slice(0, -3)) === null) names.push(name);
      }
    } finally { entries.closeSync(); }
  } catch { scan.truncated = true; }
  return names.sort();
}

function* scanPages(project: string, scan = { truncated: false }) {
  const dir = pagesDir(project, false);
  if (dir === null) return;
  const cache = cacheFor(dir);
  for (const name of pageFiles(dir, scan)) {
    const slug = name.slice(0, -3);
    yield { slug, entry: pageFile(dir, slug, cache) };
  }
}

// One scan fits across projects without retaining bodies or evicting the full-page caches.
function recentMetadata({ stat, parsed }: CachedPage) {
  if (!parsed.ok) return { stat, title: null, status: null, time: -Infinity };
  const { title, updated_at } = parsed.page.frontmatter;
  const time = Date.parse(updated_at);
  return { stat, title, status: parsed.page.frontmatter.status, time: Number.isFinite(time) ? time : -Infinity };
}
const recentCache = new Map<string, ReturnType<typeof recentMetadata>>();

/** A single directory-entry budget across all projects. Read the files directly so a just-saved
 * Page appears before the background Library index catches up. Never send bodies or attachments. */
export function recentPages(projects: { path: string; id: string }[]) {
  const scan = { truncated: false, remaining: MAX_PAGES };
  const rows: { project: string; slug: string; title: string; status: PageStatus; time: number }[] = [];
  for (const [index, project] of projects.entries()) {
    if (!scan.remaining || index === MAX_RECENT_PROJECTS) { scan.truncated = true; break; }
    const dir = pagesDir(project.path, false);
    if (!dir) continue;
    for (const name of pageFiles(dir, scan)) {
      const slug = name.slice(0, -3);
      const entry = readCachedPage(dir, slug, recentCache, recentMetadata);
      if (!entry?.title || !entry.status) { scan.truncated = true; continue; }
      rows.push({ project: project.id, slug, title: entry.title, status: entry.status, time: entry.time });
    }
  }
  return { pages: rows.sort((a, b) => b.time - a.time).map(({ project, slug, title, status }) => ({ project, slug, title, status })),
    truncated: scan.truncated };
}

function summaryOf({ slug, frontmatter: f, path, body, digest }: PageRecord): PageSummary {
  const options = f.genre === "deck" ? [] : pageParts(body).options.map(({ key, title, recommended, body }) => ({
    key,
    title,
    ...(recommended ? { recommended: true } : {}),
    preview: plainPreview(body, 280),
  }));
  return { slug, title: f.title, genre: f.genre, status: f.status, updatedAt: f.updated_at, path, digest,
    threadIds: f.thread_ids, taskIds: f.task_ids, chosenOption: f.chosen_option, options, preview: plainPreview(body, 280) };
}

export function listPages(project: string, filter: PageListFilter = {}) {
  const query = filter.query?.trim().toLowerCase();
  const pages: PageSummary[] = [], invalid: { slug: string; message: string }[] = [];
  const scan = { truncated: false };
  // Leave one Page of the 1 MiB phone frame for project metadata, the
  // envelope and at most 500 bounded invalid-file messages.
  let remaining = 3 * MAX_PAGE_BYTES;
  for (const { slug, entry } of scanPages(project, scan)) {
    if (!entry) { invalid.push({ slug, message: "The page file can't be read safely." }); continue; }
    const { parsed } = entry;
    if (!parsed.ok) { invalid.push({ slug, message: parsed.message }); continue; }
    const f = parsed.page.frontmatter;
    if (filter.threadId !== undefined && !f.thread_ids.includes(filter.threadId)) continue;
    if (filter.taskId !== undefined && !f.task_ids.includes(filter.taskId)) continue;
    // Match before building summaries or spending the response budget. Never search app source.
    if (query) {
      // Cache only one answer per stat-validated file, never another copy of the document.
      if (entry.lastSearch?.query !== query) {
        const matches = slug.includes(query) || f.title.toLowerCase().includes(query)
          || (f.genre !== "app" && parsed.page.body.toLowerCase().includes(query));
        entry.lastSearch = { query, matches };
      }
      if (!entry.lastSearch.matches) continue;
      // A raw hit is only a candidate. Never cache a viewer's authorization or redacted result.
      if (filter.visibleText) {
        const visible = filter.visibleText;
        const matches = (text: string) => text.toLowerCase().includes(query) && visible(text).toLowerCase().includes(query);
        if (!matches(slug) && !matches(f.title) && (f.genre === "app" || !matches(parsed.page.body))) continue;
      }
    }
    const summary = entry.summary ??= summaryOf(parsed.page);
    remaining -= Buffer.byteLength(JSON.stringify(summary)) + 1;
    if (remaining < 0) { scan.truncated = true; break; }
    pages.push(structuredClone(summary));
  }
  const time = (p: PageSummary) => {
    const value = Date.parse(p.updatedAt);
    return Number.isFinite(value) ? value : -Infinity;
  };
  pages.sort((a, b) => time(b) - time(a));
  return { pages, total: pages.length, invalid, ...(scan.truncated ? { truncated: true as const } : {}) };
}

export function readPage(project: string, slug: unknown): ParsedPage {
  const problem = pageSlugProblem(slug);
  if (problem) return fail(400, "bad-slug", problem);
  const dir = pagesDir(project, false);
  const entry = dir && pageFile(dir, slug as string);
  return entry ? entry.parsed : fail(404, "not-found", "No such page in this project.");
}

export function pageAppDigest(fields: Record<string, unknown>): string | null {
  return fields.app === "1" && typeof fields.digest === "string" && /^[a-f0-9]{64}$/.test(fields.digest)
    && typeof fields.project === "string" && /^[a-f0-9]{64}$/.test(fields.project) ? fields.digest : null;
}

// Base64 keeps even a document full of JSON control characters within a phone
// frame and prevents an HTML parser from interpreting the response as markup.
export function readPageApp(repo: string, slug: string, digest: string): PageApp | null {
  const read = readPage(repo, slug);
  if (!read.ok || read.page.digest !== digest || read.page.frontmatter.genre !== "app") return null;
  return { digest, htmlBase64: Buffer.from(pageSource(read.page)).toString("base64"), csp: PAGE_APP_CSP };
}

/** One bounded, stat-validated pass for the account's own Library. Do not
 * send Page bodies or model-generated option lists to the directory. */
export function personalDirectory(project: string, words: string[]) {
  const terms = words.map(word => word.toLowerCase());
  return allPages(project).flatMap(({slug, frontmatter:f, body}) => {
    if (f.genre === "app") return [];
    if (terms.length) {
      const text = (slug + "\n" + f.title + "\n" + body).toLowerCase();
      const tokens = text.match(/[\p{L}\p{N}]+/gu) ?? [];
      if (!terms.every(term => tokens.some(token => token.startsWith(term)))) return [];
    }
    return [{slug, title:f.title, status:f.status, updatedAt:f.updated_at, genre:f.genre,
      actor:f.updated_by, preview:plainPreview(body, 200)}];
  });
}

function allPages(project: string): PageRecord[] {
  const out: PageRecord[] = [];
  for (const { entry } of scanPages(project)) if (entry?.parsed.ok) out.push(entry.parsed.page);
  return out;
}

export function pageOptions(body: string, genre?: string): PageOption[] {
  // "## A: ..." in a deck is a slide, never a choice to record.
  if (genre === "deck" || genre === "app") return [];
  return pageParts(body).options.map(({ key, title, recommended }) => ({
    key,
    title,
    ...(recommended ? { recommended: true } : {}),
  }));
}

export type PageWrite = {
  textOnly?: boolean;
  allowed?: () => boolean;
  prepareVersion?: (before: PageRecord, after: PageRecord) => (published: boolean) => void;
  prepare?: (before: PageRecord, after: PageRecord) => () => void;
  section?: { change: SectionChange; header: string };
  published?: (before: PageRecord | null, after: PageRecord) => void;
  title?: string; genre?: string; status?: string; body?: string; links?: string[];
  /** Replace the attached threads / tasks (empty list detaches all). */
  threadIds?: string[]; taskIds?: string[];
  /** "A".."Z" chooses an option; null reopens the decision; undefined keeps it. */
  chosenOption?: string | null;
  decision?: { store: Store; repo: string; project: string };
  actor: string; rationale: string; now: Date;
  /** Optimistic concurrency: the digest read earlier. */
  expectedDigest?: string;
};

function checkWrite(input: PageWrite): PageFailure | null {
  if (input.textOnly && input.genre === "app") return denied();
  if (typeof input.actor !== "string" || input.actor.trim() === "") return fail(400, "actor-required", "A write names its actor.");
  if (typeof input.rationale !== "string" || input.rationale.trim() === "" || input.rationale.length > 500) return fail(400, "rationale-required", "A write needs a rationale of 1 to 500 characters.");
  if (input.title !== undefined && (typeof input.title !== "string" || input.title.trim() === "" || input.title.length > 200)) return fail(400, "bad-title", "title must be 1 to 200 characters.");
  if (input.genre !== undefined && !isPageGenre(input.genre)) return fail(400, "bad-genre", "genre must be one of " + PAGE_GENRES.join(", ") + ".");
  if (input.status !== undefined && !(PAGE_STATUSES as readonly string[]).includes(input.status)) return fail(400, "bad-status", "status must be one of " + PAGE_STATUSES.join(", ") + ".");
  if (input.body !== undefined && typeof input.body !== "string") return fail(400, "bad-body", "Page content must be text.");
  if (input.body !== undefined && Buffer.byteLength(input.body) > MAX_PAGE_BYTES) return pageTooLarge();
  if (input.links !== undefined && (!Array.isArray(input.links) || input.links.length > 100 || input.links.some(one => pageSlugProblem(one) !== null))) return fail(400, "bad-links", "links must be up to 100 page slugs.");
  const attachments = (value: unknown, shape: RegExp) => Array.isArray(value) && value.length <= MAX_ATTACHMENTS && value.every(one => typeof one === "string" && shape.test(one));
  if (input.threadIds !== undefined && !attachments(input.threadIds, THREAD_ID)) return fail(400, "bad-thread", "threadIds must be up to 20 Direct Chat thread ids (32 hex characters).");
  if (input.taskIds !== undefined && !attachments(input.taskIds, TASK_ID)) return fail(400, "bad-task", "taskIds must be up to 20 task ids.");
  if (input.chosenOption !== undefined && input.chosenOption !== null && (typeof input.chosenOption !== "string" || !OPTION_KEY.test(input.chosenOption))) {
    return fail(400, "bad-option", "chosenOption must be one capital letter A to Z, or null.");
  }
  return null;
}

function pageTooLarge(): PageFailure {
  return fail(413, "too-large", PAGE_TOO_LARGE);
}

const denied = () => fail(403, "unavailable", "You no longer have access to this page.");
const stale = () => fail(409, "stale", "The page changed. Read it again before editing.");
const conflict = () => fail(409, "stale", "The section changed or isn’t unique. Read the page again and tell the person what changed.");

/** A dedicated OS coordination file under the fenced views root, never the store or the checkout. */
export function withPageLock<T>(project: string, slug: unknown, work: (name: string) => T): T | PageFailure {
  const problem = pageSlugProblem(slug);
  if (problem) return fail(400, "bad-slug", problem);
  let lock;
  try {
    const home = realpathSync(homedir());
    if (gitViewsRoot(home) === project || gitViewsRoot(home).startsWith(project + "/")) return denied();
    const root = ensureGitViewsRoot(home);
    lock = acquireDeploymentLock(join(root, "page-" + digestOf(JSON.stringify([project, slug]))), 100);
  } catch { return fail(409, "busy", "The page is busy. Try again."); }
  try { return work(slug as string); } finally { lock.release(); }
}

function writeAtomic(dir: string, slug: string, text: string, input: PageWrite, previous?: PageRecord): ParsedPage {
  if (Buffer.byteLength(text) > MAX_PAGE_BYTES) return pageTooLarge();
  if (Buffer.from(text).toString() !== text) return fail(400, "bad-body", "Check the page for invalid characters.");
  const parsed = parsePage(slug, text);
  if (!parsed.ok) return parsed;
  const path = join(dir, slug + ".md");
  const tmp = join(dir, "." + slug + "." + process.pid + "." + randomBytes(6).toString("hex") + ".tmp");
  writeFileSync(tmp, text, { flag: "wx", mode: 0o644 });
  try {
    if (realpathSync(dir) !== dir) return fail(409, "pages-folder", "The Pages folder moved.");
    if (input.allowed && !input.allowed()) return denied();
    const publish = (): ParsedPage => {
      if (previous === undefined) {
        // Publish only if absent, including when two clients create at once.
        try { linkSync(tmp, path); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          return fail(409, "exists", "This page already exists.");
        }
      } else {
        const unchanged = () => { const now = pageFile(dir, slug)?.parsed; return now?.ok === true && now.page.digest === previous.digest; };
        // Checked before Undo is recorded too: a refused save must not use it up.
        if (!unchanged()) return stale();
        let finish: ((published: boolean) => void) | undefined;
        try { finish = input.prepareVersion?.(previous, parsed.page); }
        catch { return fail(409, "history", "Couldn’t save the previous version. Your changes haven’t been saved."); }
        let published = false;
        try {
          const commit = input.prepare?.(previous, parsed.page);
          if (input.allowed && !input.allowed()) return denied();
          if (!unchanged()) return stale();
          renameSync(tmp, path);
          published = true;
          commit?.();
        } finally {
          // Cleanup must never turn an already published save into a failed one.
          try { finish?.(published); } catch { /* The next save retries pruning. */ }
        }
      }
      return parsed;
    };
    const memory = input.decision;
    if (!memory || input.chosenOption === undefined || input.chosenOption === (previous?.frontmatter.chosen_option ?? null)) return publish();
    // Stage the file first. A refused decision never publishes, and a failed
    // final access/digest check or rename rolls the decision back.
    let failure: PageFailure | undefined;
    try {
      return memory.store.transact(() => {
        pageDecision(memory.store, memory.repo, memory.project, input.actor, input.now, parsed.page);
        const result = publish();
        if (!result.ok) { failure = result; throw Error("Page changed"); }
        return result;
      });
    } catch {
      return failure ?? fail(409, "decision", "Couldn’t save this choice in project memory. Check the page and try again.");
    }
  } finally {
    if (lstatSync(tmp, { throwIfNoEntry: false })) unlinkSync(tmp);
  }
}

export function createPage(project: string, slug: unknown, input: PageWrite): Result<{ page: PageRecord }> {
  return withPageLock(project, slug, name => createLocked(project, name, input));
}

function createLocked(project: string, name: string, input: PageWrite): ParsedPage {
  if (input.allowed && !input.allowed()) return denied();
  const problem = checkWrite(input);
  if (problem) return problem;
  const dir = pagesDir(project, true);
  if (dir === null) return fail(409, "pages-folder", "docs/pages is not a real folder in this project.");
  if (lstatSync(join(dir, name + ".md"), { throwIfNoEntry: false }) !== undefined) return fail(409, "exists", "A page with this slug already exists.");
  const genre = (input.genre ?? "note") as PageGenre;
  const title = (input.title ?? name).trim();
  const body = input.body ?? TEMPLATES[genre].replaceAll("{{title}}", title);
  if (input.chosenOption != null && !pageOptions(body, genre).some(o => o.key === input.chosenOption)) {
    return fail(400, "unknown-option", "Choose an option on this page.");
  }
  const result = writeAtomic(dir, name, renderPage({ title, genre, status: (input.status ?? "draft") as PageStatus, updated_at: input.now.toISOString(),
    updated_by: input.actor.trim(), rationale: input.rationale.trim(), links: [...new Set(input.links ?? [])],
    thread_ids: [...new Set(input.threadIds ?? [])], task_ids: [...new Set(input.taskIds ?? [])], chosen_option: input.chosenOption ?? null }, body), input);
  if (result.ok) input.published?.(null, result.page);
  return result;
}

export function updatePage(project: string, slug: unknown, input: PageWrite): Result<{ page: PageRecord }> {
  return withPageLock(project, slug, name => updateLocked(project, name, input));
}

// Splice only top-level YAML values. Serializing the document would also rewrite unrelated
// quotes, comments, line endings and keys that this version of Toolroll doesn't know about.
function spliceHeader(header: string, fields: Record<string, unknown>) {
  const start = header.indexOf("\n") + 1, end = header.lastIndexOf("---");
  const source = header.slice(start, end), newline = header.slice(3, start);
  const map = parseDocument(source).contents;
  if (!isMap(map)) throw Error("Invalid Page header.");
  const pending = new Map(Object.entries(fields));
  const additions: string[] = [];
  let out = "", offset = 0;
  for (const { key, value } of map.items) {
    if (!isScalar(key) || typeof key.value !== "string" || !pending.has(key.value)) continue;
    if (!key.range || !isNode(value) || !value.range) throw Error("Invalid Page field.");
    const next = pending.get(key.value);
    pending.delete(key.value);
    const [from, to] = value.range;
    const original = source.slice(from, to);
    const comment = /^[|>][+\d-]*([ \t]+#[^\r\n]*)/.exec(original)?.[1] ?? "";
    const ending = /\r?\n$/.exec(original)?.[0] ?? "";
    if (next === null) {
      const startKey = map.flow ? key.range[0] : source.lastIndexOf("\n", key.range[0] - 1) + 1;
      out += source.slice(offset, startKey) + (comment ? comment + ending : "");
      offset = to;
      if (map.flow) offset += /^\s*,[ \t]*/.exec(source.slice(to))?.[0].length ?? 0;
      else if (!ending) offset += /^\r?\n/.exec(source.slice(to))?.[0].length ?? 0;
    } else {
      out += source.slice(offset, from) + (source[from - 1] === ":" ? " " : "") + JSON.stringify(next) + comment;
      if (ending) out += ending;
      else if (source[to] === "#") out += " ";
      offset = to;
    }
  }
  out += source.slice(offset);
  for (const [key, value] of pending) if (value !== null) additions.push(key + ": " + JSON.stringify(value));
  if (additions.length) {
    const at = map.range![0];
    if (map.flow) out = out.slice(0, at + 1) + additions.join(", ") + ", " + out.slice(at + 1);
    else {
      const indent = source.slice(source.lastIndexOf("\n", at - 1) + 1, at);
      out += additions.map(line => indent + line + newline).join("");
    }
  }
  return header.slice(0, start) + out + header.slice(end);
}

/** Any valid header can be saved. One the splice can't handle (a list at the margin, a key with no value) is written out
 * again whole: its comments and unknown keys stay, only its spacing may change. */
function patchHeader(header: string, fields: Record<string, unknown>) {
  const read = (text: string) => parseDocument(text.slice(text.indexOf("\n") + 1, text.lastIndexOf("---")));
  const doc = read(header), wanted = { ...doc.toJS() as Record<string, unknown> };
  for (const [key, value] of Object.entries(fields)) if (value === null) delete wanted[key]; else wanted[key] = value;
  try {
    const spliced = spliceHeader(header, fields), check = read(spliced);
    if (!check.errors.length && isDeepStrictEqual(check.toJS(), wanted)) return spliced;
  } catch { /* written out below */ }
  for (const [key, value] of Object.entries(fields)) if (value === null) doc.delete(key); else doc.set(key, value);
  return "---\n" + doc.toString() + header.slice(header.lastIndexOf("---"));
}

export function stableHeader(page: PageRecord) {
  return patchHeader(pageHeader(page), { updated_at: null, updated_by: null, rationale: null });
}

export function pageContentDigest(page: PageRecord) {
  return digestOf(JSON.stringify([stableHeader(page), pageSource(page)]));
}

/** Called only inside withPageLock. Undo publishes the restored content as a new save too. */
export function replaceLockedPage(project: string, before: PageRecord, source: { header: string; body: string }, input: PageWrite,
  changes: Record<string, unknown> = {}): ParsedPage {
  const dir = pagesDir(project, false);
  if (!dir) return fail(404, "not-found", "No such page in this project.");
  // Restoring identical text under a frozen or backwards clock must still
  // produce a new revision, since the digest identifies its predecessor.
  let updated = input.now;
  if (input.prepareVersion) {
    const prior = Date.parse(before.frontmatter.updated_at);
    if (prior >= updated.getTime()) updated = new Date(prior + 1);
    if (!Number.isFinite(prior) || !Number.isFinite(updated.getTime())) return fail(409, "history", "The previous version has an invalid date.");
  }
  const header = patchHeader(source.header, { ...changes, updated_at: updated.toISOString(),
    updated_by: input.actor.trim(), rationale: input.rationale.trim() });
  const result = writeAtomic(dir, before.slug, header + source.body, input, before);
  if (result.ok) input.published?.(before, result.page);
  return result;
}

function updateLocked(project: string, slug: string, input: PageWrite): ParsedPage {
  const problem = checkWrite(input);
  if (problem) return problem;
  if (input.allowed && !input.allowed()) return denied();
  const current = readPage(project, slug);
  if (!current.ok) return current;
  const page = current.page, f = page.frontmatter, header = pageHeader(page);
  if (f.genre === "app" || input.genre === "app") {
    if (input.textOnly) return denied();
    if (f.genre !== "app" || (input.genre !== undefined && input.genre !== "app")) {
      return fail(400, "bad-genre", "Create a separate page to change between text and an app.");
    }
    if (input.section || (input.body !== undefined && !input.expectedDigest)) return stale();
  }
  if (input.section) {
    if (!input.expectedDigest || stableHeader(page) !== input.section.header) return stale();
    const body = changeSection(page.body, input.section.change);
    if (body === null) return conflict();
    if (body === page.body) return current;
    return replaceLockedPage(project, page, { header, body }, input);
  }
  if (input.expectedDigest !== undefined && input.expectedDigest !== page.digest) return stale();
  const source = pageSource(page), body = input.body ?? source;
  if (input.chosenOption != null && !pageOptions(body, input.genre ?? f.genre).some(o => o.key === input.chosenOption)) {
    return fail(400, "unknown-option", "Choose an option on this page.");
  }
  const fields = { title: input.title?.trim(), genre: input.genre, status: input.status, links: input.links,
    thread_ids: input.threadIds, task_ids: input.taskIds, chosen_option: input.chosenOption };
  const changes: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    const next = Array.isArray(value) ? [...new Set(value)] : value;
    if (next === undefined || JSON.stringify(next) === JSON.stringify(f[key as keyof typeof fields])) continue;
    changes[key] = Array.isArray(next) && !next.length && key.endsWith("_ids") ? null : next;
  }
  if (!Object.keys(changes).length && body === source) return current;
  return replaceLockedPage(project, page, { header, body }, input, changes);
}

/** Adds target to the page's frontmatter links (idempotent). The body is untouched. */
export function linkPage(project: string, slug: unknown, target: unknown, input: PageWrite): Result<{ page: PageRecord; added: boolean }> {
  return withPageLock(project, slug, name => linkPageLocked(project, name, target, input));
}

function linkPageLocked(project: string, slug: string, target: unknown, input: PageWrite): Result<{ page: PageRecord; added: boolean }> {
  const problem = pageSlugProblem(target);
  if (problem) return fail(400, "bad-target", "target: " + problem);
  if (input.allowed && !input.allowed()) return denied();
  const current = readPage(project, slug);
  if (!current.ok) return current;
  if (input.expectedDigest !== undefined && input.expectedDigest !== current.page.digest) return stale();
  if (target === slug) return fail(400, "self-link", "A page can't link to itself.");
  if (current.page.frontmatter.links.includes(target as string)) return { ok: true, page: current.page, added: false };
  const written = updateLocked(project, slug, { ...input, expectedDigest: current.page.digest, links: [...current.page.frontmatter.links, target as string] });
  return written.ok ? { ok: true, page: written.page, added: true } : written;
}

export type PageAttachment = { threadId?: string; taskId?: string };

/** Attaches (or detaches) a Page to one Direct Chat thread and/or one task, keeping its other attachments. Idempotent. */
export function attachPage(project: string, slug: unknown, target: PageAttachment, detach: boolean, input: PageWrite): Result<{ page: PageRecord; changed: boolean }> {
  return withPageLock(project, slug, name => attachPageLocked(project, name, target, detach, input));
}

function attachPageLocked(project: string, slug: string, target: PageAttachment, detach: boolean, input: PageWrite): Result<{ page: PageRecord; changed: boolean }> {
  if (target.threadId === undefined && target.taskId === undefined) return fail(400, "target-required", "Name a threadId or a taskId.");
  if (input.allowed && !input.allowed()) return denied();
  const current = readPage(project, slug);
  if (!current.ok) return current;
  if (input.expectedDigest !== undefined && input.expectedDigest !== current.page.digest) return stale();
  const f = current.page.frontmatter;
  const next = (list: string[], id: string | undefined) => id === undefined ? list : detach ? list.filter(one => one !== id) : list.includes(id) ? list : [...list, id];
  const threadIds = next(f.thread_ids, target.threadId), taskIds = next(f.task_ids, target.taskId);
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((one, i) => one === b[i]);
  if (same(threadIds, f.thread_ids) && same(taskIds, f.task_ids)) return { ok: true, page: current.page, changed: false };
  const written = updateLocked(project, slug, { ...input, expectedDigest: current.page.digest, threadIds, taskIds });
  return written.ok ? { ok: true, page: written.page, changed: true } : written;
}

export function pageThread(store: Store, id: string, person: string) {
  return store.handle.prepare("SELECT title, repo FROM direct_chat_thread WHERE id=? AND owner=?").get(id, person) as
    { title: string | null; repo: string } | undefined;
}

export function pageTask(store: Store, id: string) {
  return store.handle.prepare(`SELECT t.title, r.repo FROM task t LEFT JOIN task_ref r ON r.external_id=t.id
    WHERE t.id=? ORDER BY r.backend='built-in' DESC LIMIT 1`).get(id) as { title: string; repo: string | null } | undefined;
}

/**
 * Where a reader returns from a Page: each attached thread and task, with the address of its view. A thread is visible
 * only to its owner, in this project; a task only when it lives in this project (or nowhere yet). Invisible ones keep
 * their id but carry no title.
 */
export function pageReturns(store: Store, project: string, page: PageRecord, person: string, includeUnscoped: boolean): PageReturn[] {
  const out: PageReturn[] = [];
  for (const id of page.frontmatter.thread_ids) {
    const row = pageThread(store, id, person);
    const visible = row?.repo === project;
    out.push({ kind: "thread", id, href: "/direct-chats/" + id, title: visible ? row.title : null, visible });
  }
  for (const id of page.frontmatter.task_ids) {
    const row = pageTask(store, id);
    const visible = row !== undefined && (row.repo === project || (row.repo === null && includeUnscoped));
    out.push({ kind: "task", id, href: "/t/" + encodeURIComponent(id), title: visible ? row.title : null, visible });
  }
  return out;
}

// ---- links ------------------------------------------------------------------------------------------------------------

export type WikiLink =
  | { kind: "page"; target: string; label: string | null }
  | { kind: "roadmap-item"; target: string; label: string | null }
  | { kind: "roadmap-embed"; board: string; view: string };

function wikiLinks(text: string) {
  const out: WikiLink[] = [];
  let embeds = 0;
  for (const { content } of pageReferences(text)) {
    const [rawTarget, ...rest] = content.trim().split("|");
    const label = rest.length > 0 ? rest.join("|").trim() || null : null;
    const target = rawTarget!.trim();
    const embed = roadmapEmbed(target);
    if (embed) {
      if (++embeds <= 6) out.push(embed);
    } else if (/^rm-[1-9][0-9]{0,9}$/.test(target)) out.push({ kind: "roadmap-item", target, label });
    else if (pageSlugProblem(target) === null) out.push({ kind: "page", target, label });
  }
  return { links: out, truncated: embeds > 6 };
}

export function parseWikiLinks(text: string): WikiLink[] {
  return wikiLinks(text).links;
}

/** A page's outgoing page links: wiki-links in its body plus its frontmatter links. */
function outgoing(page: PageRecord): string[] {
  const body = parseWikiLinks(page.body).flatMap(link => (link.kind === "page" ? [link.target] : []));
  return [...new Set([...body, ...page.frontmatter.links])];
}

const backlink = (page: PageRecord): Backlink => ({ slug: page.slug, title: page.frontmatter.title, genre: page.frontmatter.genre });

export function pageBacklinks(project: string, slug: string, pages = allPages(project)): Backlink[] {
  return pages.filter(page => page.slug !== slug && outgoing(page).includes(slug)).map(backlink);
}

/** Pages that name a roadmap item with [[rm-N]]: the roadmap side of the bidirectional link. */
export function roadmapItemBacklinks(project: string, itemId: string): Backlink[] {
  return allPages(project).filter(page => parseWikiLinks(page.body).some(l => l.kind === "roadmap-item" && l.target === itemId)).map(backlink);
}

/** Resolves every link of a page against the live files and the live roadmap store. */
export function resolvePageLinks(store: Store, project: string, page: PageRecord, access: RoadmapViewerAccess, _now: Date, pages = allPages(project)): ResolvedLink[] {
  return pageLinks(store, project, page, access, _now, pages).links;
}

export function pageLinks(store: Store, project: string, page: PageRecord, access: RoadmapViewerAccess, _now: Date, pages = allPages(project)) {
  const { links, truncated } = wikiLinks(page.body);
  for (const target of page.frontmatter.links) if (!links.some(l => l.kind === "page" && l.target === target)) links.push({ kind: "page", target, label: null });
  const known = new Map(pages.map(one => [one.slug, one.frontmatter.title]));
  const allowed = repoVisibleTo(access, project);
  let remaining = 60;
  const boards = new Map<string, ReturnType<typeof readPageRoadmap>>();
  const resolved = links.map((link): ResolvedLink => {
    if (link.kind === "page") return { ...link, exists: known.has(link.target), title: known.get(link.target) ?? null };
    if (link.kind === "roadmap-item") {
      const item = allowed && store.handle.prepare(`SELECT i.title, i.column_id FROM roadmap_item i JOIN roadmap_board b ON b.id=i.board_id
        WHERE i.id=? AND i.repo=? AND (b.repo IS NULL OR b.repo=i.repo)`).get(Number(link.target.slice(3)), project);
      return { ...link, exists: !!item, title: item ? String(item.title) : null, column: item ? String(item.column_id) : null, href: "/roadmap/" + link.target };
    }
    if (!boards.has(link.board)) boards.set(link.board, readPageRoadmap(store, access, project, link.board, 20, "columns"));
    const board = boards.get(link.board) ?? null;
    const rows = board?.rows.slice(0, remaining) ?? [];
    remaining -= rows.length;
    return { ...link, exists: board !== null, boardName: board?.name ?? null,
      ...(board && (board.truncated || rows.length < board.rows.length) ? { truncated: true as const } : {}),
      columns: (board?.columns ?? []).map(({ id, name }) => {
        const items = rows.filter(i => i.column === id).map(i => ({ id: i.id, title: i.title, priority: i.priority }));
        return { id, name, total: board?.totals.get(id) ?? 0, items };
      }) };
  });
  return { links: resolved, ...(truncated ? { truncated: true as const } : {}) };
}

export function pageView(store: Store, repo: string, project: PageProject, slug: string, access: RoadmapViewerAccess, now: Date): PageRead | PageFailure {
  const read = readPage(repo, slug);
  if (!read.ok) return read;
  const { page } = read;
  const pages = allPages(repo);
  return { ok: true, repo, project, canEdit: access.canEdit && !store.isDemo() && page.frontmatter.genre !== "app", page, options: pageOptions(page.body, page.frontmatter.genre),
    returns: pageReturns(store, repo, page, access.person, access.includeUnscoped === true),
    ...pageLinks(store, repo, page, access, now, pages), backlinks: pageBacklinks(repo, slug, pages) };
}

/** Both transports use the same selection. Slug is the HTTP path component.
 * Require canonical, strictly increasing indexes, not arbitrary source names. */
export function pageBlocksRequest(fields: Record<string, unknown>, slug: unknown): PageBlocksRequest | null {
  const { project, digest, blocks } = fields;
  if (typeof slug !== "string" || pageSlugProblem(slug) || typeof project !== "string" || !/^[a-f0-9]{64}$/.test(project)
      || typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest) || typeof blocks !== "string") return null;
  if (blocks !== "capabilities") {
    const selection = blocks.replace(/^dashboard:/, "");
    if (!/^[0-5](?:,[0-5]){0,5}$/.test(selection)) return null;
    if (selection.split(",").some((value, i, all) => i > 0 && value <= all[i - 1]!)) return null;
  }
  return { project, slug, digest, blocks };
}

// ---- live data binding ------------------------------------------------------------------------------------------------

const PAGE_DATA_SOURCES = ["roadmap_items", "tasks_runs", "pr_ci_budgets", "spend_tokens", "agent_sessions", "decisions", "project_memory"] as const;
export type PageDataSource = (typeof PAGE_DATA_SOURCES)[number];
/** A read-only binding from a Page block to one live source. Rows are read at view time and never stored in the page. */
export type PageDataBinding = { source: PageDataSource; project?: string | null; limit?: number; filter?: Record<string, string> };
export type PageDataScope = {
  /** Repos the reader may see; null = unrestricted. */
  repos: readonly string[] | null;
  /** Whether work with no project shows too. Left out, only an unrestricted reader sees it. */
  includeUnscoped?: boolean;
  person: string;
  now: Date;
};
export type PageDataResult = { source: PageDataSource; readAt: string; truncated?: true; rows: Record<string, unknown>[] } | PageFailure;

export function resolvePageDataBinding(store: Store, binding: PageDataBinding, scope: PageDataScope): PageDataResult {
  if (!(PAGE_DATA_SOURCES as readonly string[]).includes(binding.source)) return fail(400, "bad-source", "source must be one of " + PAGE_DATA_SOURCES.join(", ") + ".");
  if (binding.project != null && scope.repos !== null && !scope.repos.includes(binding.project)) return fail(404, "not-found", "No such project.");
  const limit = binding.limit === undefined ? 20 : binding.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return fail(400, "bad-limit", "Choose a whole number from 1 to 100.");
  const repos = binding.project != null ? [binding.project] : scope.repos;
  const includeUnscoped = binding.project == null && (scope.includeUnscoped ?? scope.repos === null);
  const inRepos = (column: string, unscoped: boolean) => repos === null ? { sql: "1", params: [] as string[] }
    : { sql: "(" + column + " IN (SELECT value FROM json_each(?))" + (unscoped ? " OR " + column + " IS NULL" : "") + ")", params: [JSON.stringify(repos)] };
  const rows = (sql: string, params: unknown[]) => store.handle.prepare(sql).all(...(params as never[])) as Record<string, unknown>[];
  let out: Record<string, unknown>[];
  switch (binding.source) {
    case "roadmap_items": {
      const access: RoadmapViewerAccess = { person: scope.person, repos: scope.repos, includeUnscoped, canEdit: false };
      const boardId = binding.filter?.["board"] ?? "global";
      if (binding.project != null) {
        const board = readPageRoadmap(store, access, binding.project, boardId, limit);
        if (!board) return fail(404, "not-found", "No such roadmap board.");
        return { source: binding.source, rows: board.rows, readAt: scope.now.toISOString(), ...(board.truncated ? { truncated: true } : {}) };
      }
      const board = readRoadmapBoard(store, access, scope.now, { boardId, perColumnLimit: limit });
      if (board === null) return fail(404, "not-found", "No such roadmap board.");
      out = board.columns.flatMap(c => c.items.map(i => ({ id: i.id, title: i.title, column: c.id, columnName: c.name, priority: i.priority, repo: i.repo, updatedAt: i.updatedAt }))).slice(0, limit);
      break;
    }
    case "tasks_runs": {
      if (binding.project != null) {
        // Bound both the project window and each run count. Report a lower
        // bound explicitly if an unusually long task history fills the window.
        const candidates = rows(`SELECT r.id AS ref, t.id AS task, r.repo, t.title, t.state, t.updated_at AS updatedAt,
            (SELECT COUNT(*) FROM (SELECT 1 FROM run WHERE task_ref=r.id LIMIT 101)) AS runs
          FROM (SELECT id, repo, backend, external_id FROM task_ref INDEXED BY task_ref_repo
            WHERE repo=? ORDER BY id DESC LIMIT 101) r
          LEFT JOIN task t ON r.backend='built-in' AND t.id=r.external_id`, [binding.project]);
        const tasks = candidates.slice(0, 100).filter(t => t.task != null)
          .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)) || Number(b.ref) - Number(a.ref));
        let truncated = candidates.length > 100 || tasks.length > limit;
        out = tasks.slice(0, limit);
        for (const row of out) {
          if (Number(row.runs) > 100) { row.runs = 100; row.runsTruncated = true; truncated = true; }
        }
        return { source: binding.source, readAt: scope.now.toISOString(), rows: out, ...(truncated ? { truncated: true } : {}) };
      }
      const f = inRepos("r.repo", includeUnscoped);
      out = rows("SELECT r.id AS ref, r.external_id AS task, r.repo, t.title, t.state, t.updated_at AS updatedAt,"
        + " (SELECT COUNT(*) FROM run WHERE run.task_ref = r.id) AS runs"
        + " FROM task_ref r JOIN task t ON r.backend='built-in' AND t.id = r.external_id WHERE " + f.sql + " ORDER BY t.updated_at DESC, r.id DESC LIMIT ?", [...f.params, limit]);
      break;
    }
    case "pr_ci_budgets": {
      // A check names only its GitHub repository, which several projects can share: the task that opened the pull
      // request says whose it is. One no task opened has no project, so only an unrestricted read shows it.
      const f = inRepos("tr.repo", includeUnscoped);
      const mine = repos === null ? "" : " WHERE (github_repo, pr_number) IN (SELECT p.github_repo, p.pr_number FROM publication p"
        + " JOIN task_ref tr ON tr.id = p.task_ref WHERE p.pr_number IS NOT NULL AND " + f.sql + ")";
      out = rows("SELECT github_repo AS githubRepo, pr_number AS pr, head_sha AS headSha, COUNT(*) AS checks,"
        + " SUM(state = 'passed') AS passed, SUM(state = 'failed') AS failed, SUM(state IN ('queued','running')) AS pending, MAX(observed_at) AS observedAt"
        + " FROM ci_check" + mine + " GROUP BY github_repo, pr_number, head_sha ORDER BY observedAt DESC LIMIT ?", [...f.params, limit]);
      break;
    }
    case "spend_tokens": {
      if (!store.isInstanceOperator(scope.person)) return fail(403, "restricted", "Only operators can see spending.");
      const month = binding.filter?.period === "month" ? scope.now.toISOString().slice(0, 7) : null;
      const f = inRepos("tr.repo", includeUnscoped);
      out = rows("SELECT s.run, tr.repo, s.microusd, s.source, s.billing, run.cost_unknown AS costUnknown, s.priced_at AS pricedAt FROM run_spend s"
        + " JOIN run ON run.id = s.run JOIN task_ref tr ON tr.id = run.task_ref WHERE " + f.sql
        + " AND (? IS NULL OR substr(s.priced_at,1,7)=?) ORDER BY s.priced_at DESC, s.run DESC LIMIT ?", [...f.params, month, month, limit]);
      break;
    }
    case "agent_sessions": {
      const f = inRepos("repo", false);
      out = rows("SELECT id, title, repo, provider, model_id AS model, updated_at AS updatedAt FROM direct_chat_thread"
        + " WHERE owner = ? AND archived_at IS NULL AND " + f.sql + " ORDER BY updated_at DESC LIMIT ?", [scope.person, ...f.params, limit]);
      break;
    }
    case "decisions": {
      const f = inRepos("repo", false);
      out = rows("SELECT id, repo, claim, why, status, decided_by AS decidedBy, decided_at AS decidedAt FROM project_decision"
        + " WHERE status = 'active' AND " + f.sql + " ORDER BY decided_at DESC, id DESC LIMIT ?", [...f.params, limit]);
      break;
    }
    case "project_memory": {
      const f = inRepos("repo", false);
      out = rows("SELECT id, repo, finding, status, adopted_by AS adoptedBy FROM project_lesson"
        + " WHERE status = 'adopted' AND " + f.sql + " ORDER BY id DESC LIMIT ?", [...f.params, limit]);
      break;
    }
  }
  return { source: binding.source, readAt: scope.now.toISOString(), rows: out };
}

/** Library projections of a project's pages: deck-genre pages are 'deck', all others 'page'. */
export function pageProjections(project: string): { kind: "page" | "deck"; slug: string; title: string; body: string; digest: string; updatedAt: string; actor: string | null }[] {
  return allPages(project).map(page => ({
    kind: page.frontmatter.genre === "deck" ? "deck" as const : "page" as const,
    slug: page.slug, title: page.frontmatter.title, digest: page.digest, updatedAt: page.frontmatter.updated_at,
    actor: page.frontmatter.updated_by, body: page.frontmatter.title + "\n" + page.body,
  }));
}

/** A Library row for a page stands only while the file is still there, unchanged. */
export function pageFileStands(project: string, slug: string, digest: string | null): boolean {
  if (pageSlugProblem(slug) !== null) return false;
  const dir = pagesDir(project, false);
  if (!dir) return false;
  const read = pageFile(dir, slug, cacheFor(dir))?.parsed;
  return !!read?.ok && read.page.digest === digest;
}
