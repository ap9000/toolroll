/**
 * Canvas Phase 1, slice 1: Pages are plain git files, docs/pages/<slug>.md in a project, with a
 * "toolroll: page/v1" frontmatter. This module reads, lists, creates and edits them, parses wiki-links
 * ([[page-slug]], [[rm-N]]) and live roadmap embeds ([[roadmap:board=<id> view=<view>]]), and computes backlinks.
 * Nothing here is copied into the database: the files are the only store.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";
import { readRoadmapBoard, readRoadmapItemDetail, type RoadmapViewerAccess } from "./roadmap-reads.js";
import type { Store } from "./store.js";

const PAGE_SCHEMA = "page/v1";
const PAGE_GENRES = ["note", "spec", "roadmap", "user-journey", "ab-decision", "deck"] as const;
type PageGenre = (typeof PAGE_GENRES)[number];
const PAGE_STATUSES = ["draft", "active", "decided", "archived"] as const;
type PageStatus = (typeof PAGE_STATUSES)[number];
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/;
const MAX_PAGE_BYTES = 256 * 1024;
const MAX_PAGES = 500;
const MAX_ATTACHMENTS = 20;
const THREAD_ID = /^[a-f0-9]{32}$/;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const OPTION_KEY = /^[A-Z]$/;

type PageFrontmatter = {
  title: string;
  genre: PageGenre;
  status: PageStatus;
  updated_at: string;
  updated_by: string | null;
  rationale: string | null;
  links: string[];
  /** Direct Chat threads (32 hex ids) and tasks this Page is attached to, so each can list and open it and return. */
  thread_ids: string[];
  task_ids: string[];
  /** The A/B/C option chosen on an ab-decision Page, or null while it is open. */
  chosen_option: string | null;
};
export type PageRecord = { slug: string; project: string; path: string; frontmatter: PageFrontmatter; body: string; digest: string };
export type PageSummary = { slug: string; title: string; genre: PageGenre; status: PageStatus; updatedAt: string; path: string;
  threadIds: string[]; taskIds: string[]; chosenOption: string | null };
export type PageListFilter = { threadId?: string; taskId?: string };
type PageFailure = { ok: false; status: number; error: string; message: string };
type Result<T> = ({ ok: true } & T) | PageFailure;

const fail = (status: number, error: string, message: string): PageFailure => ({ ok: false, status, error, message });

/** A slug is a plain lowercase file name: no dots, slashes, escapes or leading dashes, so it can never leave docs/pages. */
export function pageSlugProblem(slug: unknown): string | null {
  if (typeof slug !== "string" || slug.length === 0) return "slug is required";
  if (slug.length > 80) return "slug is longer than 80 characters";
  if (!SLUG.test(slug)) return "slug must be lowercase letters, digits and single dashes (no dots, slashes or spaces)";
  return null;
}

function isPageGenre(value: unknown): value is PageGenre {
  return typeof value === "string" && (PAGE_GENRES as readonly string[]).includes(value);
}

const TEMPLATES: Record<PageGenre, string> = {
  note: "# {{title}}\n\n",
  spec: "# {{title}}\n\n## Goal\n\n## Requirements\n\n## Out of scope\n\n## Open questions\n",
  roadmap: "# {{title}}\n\n[[roadmap:board=global view=board]]\n",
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
  return lines.join("\n") + body.replace(/^\n+/, "");
}

const digestOf = (text: string) => createHash("sha256").update(text).digest("hex");

/** Splits and validates a page file. */
function parsePage(slug: string, project: string, text: string): Result<{ page: PageRecord }> {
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
  return { ok: true, page: { slug, project, path: "docs/pages/" + slug + ".md", digest: digestOf(text), body: match[2] ?? "",
    frontmatter: { title, genre, status: status as PageStatus, updated_at: updatedAt, updated_by: str("updated_by"), rationale: str("rationale"), links,
      thread_ids: ids("thread_ids", THREAD_ID), task_ids: ids("task_ids", TASK_ID), chosen_option: chosen } } };
}

/** docs/pages under the project, only when every folder on the way is a real folder (never a link). Null when absent. */
function pagesDir(project: string, create: boolean): string | null {
  let root: string;
  try { root = realpathSync(project); } catch { return null; }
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

function readPageFile(dir: string, slug: string): string | null {
  const stat = lstatSync(join(dir, slug + ".md"), { throwIfNoEntry: false });
  if (stat === undefined || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > MAX_PAGE_BYTES) return null;
  try { return readFileSync(join(dir, slug + ".md"), "utf8"); } catch { return null; }
}

function pageFiles(dir: string): string[] {
  try {
    return readdirSync(dir).filter(name => name.endsWith(".md") && pageSlugProblem(name.slice(0, -3)) === null).sort().slice(0, MAX_PAGES);
  } catch { return []; }
}

export function listPages(project: string, filter: PageListFilter = {}): { pages: PageSummary[]; invalid: { slug: string; message: string }[] } {
  const dir = pagesDir(project, false);
  const pages: PageSummary[] = [], invalid: { slug: string; message: string }[] = [];
  if (dir === null) return { pages, invalid };
  for (const name of pageFiles(dir)) {
    const slug = name.slice(0, -3), text = readPageFile(dir, slug);
    const parsed = text === null ? null : parsePage(slug, project, text);
    if (parsed === null) { invalid.push({ slug, message: "The page file can't be read safely." }); continue; }
    if (!parsed.ok) { invalid.push({ slug, message: parsed.message }); continue; }
    const f = parsed.page.frontmatter;
    if (filter.threadId !== undefined && !f.thread_ids.includes(filter.threadId)) continue;
    if (filter.taskId !== undefined && !f.task_ids.includes(filter.taskId)) continue;
    pages.push({ slug, title: f.title, genre: f.genre, status: f.status, updatedAt: f.updated_at, path: parsed.page.path,
      threadIds: f.thread_ids, taskIds: f.task_ids, chosenOption: f.chosen_option });
  }
  return { pages, invalid };
}

export function readPage(project: string, slug: unknown): Result<{ page: PageRecord }> {
  const problem = pageSlugProblem(slug);
  if (problem) return fail(400, "bad-slug", problem);
  const dir = pagesDir(project, false);
  const text = dir === null ? null : readPageFile(dir, slug as string);
  if (text === null) return fail(404, "not-found", "No such page in this project.");
  return parsePage(slug as string, project, text);
}

/** Every readable page of the project, for links, backlinks and the Library index. */
function allPages(project: string): PageRecord[] {
  const dir = pagesDir(project, false);
  if (dir === null) return [];
  const out: PageRecord[] = [];
  for (const name of pageFiles(dir)) {
    const slug = name.slice(0, -3), text = readPageFile(dir, slug);
    const parsed = text === null ? null : parsePage(slug, project, text);
    if (parsed?.ok) out.push(parsed.page);
  }
  return out;
}

export type PageWrite = {
  title?: string; genre?: string; status?: string; body?: string; links?: string[];
  /** Replace the attached threads / tasks (empty list detaches all). */
  threadIds?: string[]; taskIds?: string[];
  /** "A".."Z" chooses an option; null reopens the decision; undefined keeps it. */
  chosenOption?: string | null;
  /** Required on every write: who wrote and why, kept in the file's frontmatter. */
  actor: string; rationale: string; now: Date;
  /** Optimistic concurrency: the digest read earlier. */
  expectedDigest?: string;
};

function checkWrite(input: PageWrite): PageFailure | null {
  if (typeof input.actor !== "string" || input.actor.trim() === "") return fail(400, "actor-required", "A write names its actor.");
  if (typeof input.rationale !== "string" || input.rationale.trim() === "" || input.rationale.length > 500) return fail(400, "rationale-required", "A write needs a rationale of 1 to 500 characters.");
  if (input.title !== undefined && (typeof input.title !== "string" || input.title.trim() === "" || input.title.length > 200)) return fail(400, "bad-title", "title must be 1 to 200 characters.");
  if (input.genre !== undefined && !isPageGenre(input.genre)) return fail(400, "bad-genre", "genre must be one of " + PAGE_GENRES.join(", ") + ".");
  if (input.status !== undefined && !(PAGE_STATUSES as readonly string[]).includes(input.status)) return fail(400, "bad-status", "status must be one of " + PAGE_STATUSES.join(", ") + ".");
  if (input.body !== undefined && (typeof input.body !== "string" || Buffer.byteLength(input.body) > MAX_PAGE_BYTES)) return fail(400, "bad-body", "body must be text under 256 KB.");
  if (input.links !== undefined && (!Array.isArray(input.links) || input.links.length > 100 || input.links.some(one => pageSlugProblem(one) !== null))) return fail(400, "bad-links", "links must be up to 100 page slugs.");
  const attachments = (value: unknown, shape: RegExp) => Array.isArray(value) && value.length <= MAX_ATTACHMENTS && value.every(one => typeof one === "string" && shape.test(one));
  if (input.threadIds !== undefined && !attachments(input.threadIds, THREAD_ID)) return fail(400, "bad-thread", "threadIds must be up to 20 Direct Chat thread ids (32 hex characters).");
  if (input.taskIds !== undefined && !attachments(input.taskIds, TASK_ID)) return fail(400, "bad-task", "taskIds must be up to 20 task ids.");
  if (input.chosenOption !== undefined && input.chosenOption !== null && (typeof input.chosenOption !== "string" || !OPTION_KEY.test(input.chosenOption))) {
    return fail(400, "bad-option", "chosenOption must be one capital letter A to Z, or null.");
  }
  return null;
}

function writeAtomic(dir: string, slug: string, text: string): void {
  const tmp = join(dir, "." + slug + "." + process.pid + "." + randomBytes(6).toString("hex") + ".tmp");
  writeFileSync(tmp, text, { flag: "wx", mode: 0o644 });
  renameSync(tmp, join(dir, slug + ".md"));
}

export function createPage(project: string, slug: unknown, input: PageWrite): Result<{ page: PageRecord }> {
  const slugProblem = pageSlugProblem(slug);
  if (slugProblem) return fail(400, "bad-slug", slugProblem);
  const problem = checkWrite(input);
  if (problem) return problem;
  const name = slug as string;
  const dir = pagesDir(project, true);
  if (dir === null) return fail(409, "pages-folder", "docs/pages is not a real folder in this project.");
  if (lstatSync(join(dir, name + ".md"), { throwIfNoEntry: false }) !== undefined) return fail(409, "exists", "A page with this slug already exists.");
  const genre = (input.genre ?? "note") as PageGenre;
  const title = (input.title ?? name).trim();
  const body = input.body ?? TEMPLATES[genre].replaceAll("{{title}}", title);
  writeAtomic(dir, name, renderPage({ title, genre, status: (input.status ?? "draft") as PageStatus, updated_at: input.now.toISOString(),
    updated_by: input.actor.trim(), rationale: input.rationale.trim(), links: [...new Set(input.links ?? [])],
    thread_ids: [...new Set(input.threadIds ?? [])], task_ids: [...new Set(input.taskIds ?? [])], chosen_option: input.chosenOption ?? null }, body));
  return readPage(project, name);
}

export function updatePage(project: string, slug: unknown, input: PageWrite): Result<{ page: PageRecord }> {
  const problem = checkWrite(input);
  if (problem) return problem;
  const current = readPage(project, slug);
  if (!current.ok) return current;
  if (input.expectedDigest !== undefined && input.expectedDigest !== current.page.digest) return fail(409, "stale", "The page changed since you read it. Read it again.");
  const dir = pagesDir(project, false)!;
  const f = current.page.frontmatter;
  writeAtomic(dir, slug as string, renderPage({
    title: (input.title ?? f.title).trim(), genre: (input.genre ?? f.genre) as PageGenre, status: (input.status ?? f.status) as PageStatus,
    updated_at: input.now.toISOString(), updated_by: input.actor.trim(), rationale: input.rationale.trim(),
    links: input.links !== undefined ? [...new Set(input.links)] : f.links,
    thread_ids: input.threadIds !== undefined ? [...new Set(input.threadIds)] : f.thread_ids,
    task_ids: input.taskIds !== undefined ? [...new Set(input.taskIds)] : f.task_ids,
    chosen_option: input.chosenOption !== undefined ? input.chosenOption : f.chosen_option,
  }, input.body ?? current.page.body));
  return readPage(project, slug);
}

/** Adds target to the page's frontmatter links (idempotent). The body is untouched. */
export function linkPage(project: string, slug: unknown, target: unknown, input: PageWrite): Result<{ page: PageRecord; added: boolean }> {
  const problem = pageSlugProblem(target);
  if (problem) return fail(400, "bad-target", "target: " + problem);
  const current = readPage(project, slug);
  if (!current.ok) return current;
  if (target === slug) return fail(400, "self-link", "A page can't link to itself.");
  if (current.page.frontmatter.links.includes(target as string)) return { ok: true, page: current.page, added: false };
  const written = updatePage(project, slug, { ...input, links: [...current.page.frontmatter.links, target as string] });
  return written.ok ? { ok: true, page: written.page, added: true } : written;
}

export type PageAttachment = { threadId?: string; taskId?: string };

/** Attaches (or detaches) a Page to one Direct Chat thread and/or one task, keeping its other attachments. Idempotent. */
export function attachPage(project: string, slug: unknown, target: PageAttachment, detach: boolean, input: PageWrite): Result<{ page: PageRecord; changed: boolean }> {
  if (target.threadId === undefined && target.taskId === undefined) return fail(400, "target-required", "Name a threadId or a taskId.");
  const current = readPage(project, slug);
  if (!current.ok) return current;
  const f = current.page.frontmatter;
  const next = (list: string[], id: string | undefined) => id === undefined ? list : detach ? list.filter(one => one !== id) : list.includes(id) ? list : [...list, id];
  const threadIds = next(f.thread_ids, target.threadId), taskIds = next(f.task_ids, target.taskId);
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((one, i) => one === b[i]);
  if (same(threadIds, f.thread_ids) && same(taskIds, f.task_ids)) return { ok: true, page: current.page, changed: false };
  const written = updatePage(project, slug, { ...input, threadIds, taskIds });
  return written.ok ? { ok: true, page: written.page, changed: true } : written;
}

export type PageOption = { key: string; title: string };

/** The A/B/C options of a Page: its "## Option A" (or "## A:", "## A.") headings, outside fenced code, in order. */
export function pageOptions(body: string): PageOption[] {
  const out: PageOption[] = [];
  let fenced = false;
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const labelled = /^##\s+Option\s+([A-Z])\b\s*[:.)\u2014-]?\s*(.*)$/.exec(line);
    const bare = labelled === null ? /^##\s+([A-Z])\s*[:.)\u2014-]\s*(.*)$/.exec(line) : null;
    const m = labelled ?? bare;
    if (!m || out.some(one => one.key === m[1])) continue;
    out.push({ key: m[1]!, title: m[2]!.trim().slice(0, 200) });
  }
  return out.slice(0, 26);
}

export type PageReturn = { kind: "thread" | "task"; id: string; href: string; title: string | null; visible: boolean };

/**
 * Where a reader returns from a Page: each attached thread and task, with the address of its view. A thread is visible
 * only to its owner, in this project; a task only when it lives in this project (or nowhere yet). Invisible ones keep
 * their id but carry no title.
 */
export function pageReturns(store: Store, project: string, page: PageRecord, person: string): PageReturn[] {
  const out: PageReturn[] = [];
  for (const id of page.frontmatter.thread_ids) {
    const row = store.handle.prepare("SELECT title, owner, repo FROM direct_chat_thread WHERE id = ?").get(id) as { title?: unknown; owner?: unknown; repo?: unknown } | undefined;
    const visible = row !== undefined && row.owner === person && row.repo === project;
    out.push({ kind: "thread", id, href: "/direct-chats/" + id, title: visible && typeof row!.title === "string" ? row!.title : null, visible });
  }
  for (const id of page.frontmatter.task_ids) {
    const row = store.handle.prepare("SELECT t.title, r.repo FROM task t LEFT JOIN task_ref r ON r.external_id = t.id WHERE t.id = ? LIMIT 1")
      .get(id) as { title?: unknown; repo?: unknown } | undefined;
    const visible = row !== undefined && (row.repo === null || row.repo === undefined || row.repo === project);
    out.push({ kind: "task", id, href: "/tasks/" + encodeURIComponent(id), title: visible && typeof row!.title === "string" ? row!.title : null, visible });
  }
  return out;
}

// ---- links ------------------------------------------------------------------------------------------------------------

export type WikiLink =
  | { kind: "page"; target: string; label: string | null }
  | { kind: "roadmap-item"; target: string; label: string | null }
  | { kind: "roadmap-embed"; board: string; view: string };

export function parseWikiLinks(text: string): WikiLink[] {
  const out: WikiLink[] = [];
  for (const m of text.matchAll(/\[\[([^\]\n]{1,200})\]\]/g)) {
    const [rawTarget, ...rest] = m[1]!.trim().split("|");
    const label = rest.length > 0 ? rest.join("|").trim() || null : null;
    const target = rawTarget!.trim();
    if (target.startsWith("roadmap:")) {
      const opts = new Map<string, string>();
      for (const part of target.slice("roadmap:".length).trim().split(/\s+/)) {
        const eq = part.indexOf("=");
        if (eq > 0) opts.set(part.slice(0, eq), part.slice(eq + 1));
      }
      const view = opts.get("view") ?? "board";
      out.push({ kind: "roadmap-embed", board: opts.get("board") ?? "global", view: view === "list" ? "list" : "board" });
    } else if (/^rm-[1-9][0-9]{0,9}$/.test(target)) out.push({ kind: "roadmap-item", target, label });
    else if (pageSlugProblem(target) === null) out.push({ kind: "page", target, label });
  }
  return out;
}

/** A page's outgoing page links: wiki-links in its body plus its frontmatter links. */
function outgoing(page: PageRecord): string[] {
  const body = parseWikiLinks(page.body).flatMap(link => (link.kind === "page" ? [link.target] : []));
  return [...new Set([...body, ...page.frontmatter.links])];
}

export type Backlink = { slug: string; title: string; genre: PageGenre };
const backlink = (page: PageRecord): Backlink => ({ slug: page.slug, title: page.frontmatter.title, genre: page.frontmatter.genre });

export function pageBacklinks(project: string, slug: string): Backlink[] {
  return allPages(project).filter(page => page.slug !== slug && outgoing(page).includes(slug)).map(backlink);
}

/** Pages that name a roadmap item with [[rm-N]]: the roadmap side of the bidirectional link. */
export function roadmapItemBacklinks(project: string, itemId: string): Backlink[] {
  return allPages(project).filter(page => parseWikiLinks(page.body).some(l => l.kind === "roadmap-item" && l.target === itemId)).map(backlink);
}

export type ResolvedLink =
  | { kind: "page"; target: string; label: string | null; exists: boolean; title: string | null }
  | { kind: "roadmap-item"; target: string; label: string | null; exists: boolean; title: string | null; column: string | null; href: string }
  | { kind: "roadmap-embed"; board: string; view: string; exists: boolean; boardName: string | null;
      columns: { id: string; name: string; total: number; items: { id: string; title: string; priority: number }[] }[] };

/** Resolves every link of a page against the live files and the live roadmap store. */
export function resolvePageLinks(store: Store, project: string, page: PageRecord, access: RoadmapViewerAccess, now: Date): ResolvedLink[] {
  const links: WikiLink[] = [...parseWikiLinks(page.body)];
  for (const target of page.frontmatter.links) if (!links.some(l => l.kind === "page" && l.target === target)) links.push({ kind: "page", target, label: null });
  const known = new Map(allPages(project).map(one => [one.slug, one.frontmatter.title]));
  return links.map((link): ResolvedLink => {
    if (link.kind === "page") return { ...link, exists: known.has(link.target), title: known.get(link.target) ?? null };
    if (link.kind === "roadmap-item") {
      const detail = readRoadmapItemDetail(store, access, now, link.target);
      return { ...link, exists: detail !== null, title: detail?.item.title ?? null, column: detail?.item.columnId ?? null, href: "/roadmap/" + link.target };
    }
    const board = readRoadmapBoard(store, access, now, { boardId: link.board, perColumnLimit: 50 });
    return { ...link, exists: board !== null, boardName: board?.board.name ?? null,
      columns: (board?.columns ?? []).map(c => ({ id: c.id, name: c.name, total: c.totalCount,
        items: c.items.map(i => ({ id: i.id, title: i.title, priority: i.priority })) })) };
  });
}

// ---- live data binding ------------------------------------------------------------------------------------------------

const PAGE_DATA_SOURCES = ["roadmap_items", "tasks_runs", "pr_ci_budgets", "spend_tokens", "agent_sessions", "decisions", "project_memory"] as const;
export type PageDataSource = (typeof PAGE_DATA_SOURCES)[number];
/** A read-only binding from a Page block to one live source. Rows are read at view time and never stored in the page. */
export type PageDataBinding = { source: PageDataSource; project?: string | null; limit?: number; filter?: Record<string, string> };
export type PageDataScope = {
  /** Repos the reader may see; null = unrestricted. */
  repos: readonly string[] | null;
  includeUnscoped?: boolean;
  person: string;
  now: Date;
};
export type PageDataResult = { source: PageDataSource; readAt: string; rows: Record<string, unknown>[] } | PageFailure;

export function resolvePageDataBinding(store: Store, binding: PageDataBinding, scope: PageDataScope): PageDataResult {
  if (!(PAGE_DATA_SOURCES as readonly string[]).includes(binding.source)) return fail(400, "bad-source", "source must be one of " + PAGE_DATA_SOURCES.join(", ") + ".");
  if (binding.project != null && scope.repos !== null && !scope.repos.includes(binding.project)) return fail(404, "not-found", "No such project.");
  const limit = Math.max(1, Math.min(100, Math.floor(binding.limit ?? 20)));
  const repos = binding.project != null ? [binding.project] : scope.repos;
  const inRepos = (column: string, unscoped: boolean) => repos === null ? { sql: "1", params: [] as string[] }
    : { sql: "(" + column + " IN (SELECT value FROM json_each(?))" + (unscoped ? " OR " + column + " IS NULL" : "") + ")", params: [JSON.stringify(repos)] };
  const rows = (sql: string, params: unknown[]) => store.handle.prepare(sql).all(...(params as never[])) as Record<string, unknown>[];
  let out: Record<string, unknown>[];
  switch (binding.source) {
    case "roadmap_items": {
      const access: RoadmapViewerAccess = { person: scope.person, repos: scope.repos, includeUnscoped: scope.includeUnscoped ?? true, canEdit: false };
      const boardId = binding.filter?.["board"] ?? "global";
      const board = readRoadmapBoard(store, access, scope.now, { boardId, ...(binding.project != null ? { repo: binding.project } : {}), perColumnLimit: limit });
      if (board === null) return fail(404, "not-found", "No such roadmap board.");
      out = board.columns.flatMap(c => c.items.map(i => ({ id: i.id, title: i.title, column: c.id, columnName: c.name, priority: i.priority, repo: i.repo, updatedAt: i.updatedAt }))).slice(0, limit);
      break;
    }
    case "tasks_runs": {
      const f = inRepos("r.repo", true);
      out = rows("SELECT r.id AS ref, r.external_id AS task, r.repo, t.title, t.state, t.updated_at AS updatedAt,"
        + " (SELECT COUNT(*) FROM run WHERE run.task_ref = r.id) AS runs"
        + " FROM task_ref r JOIN task t ON t.id = r.external_id WHERE " + f.sql + " ORDER BY t.updated_at DESC, r.id DESC LIMIT ?", [...f.params, limit]);
      break;
    }
    case "pr_ci_budgets": {
      out = rows("SELECT github_repo AS githubRepo, pr_number AS pr, head_sha AS headSha, COUNT(*) AS checks,"
        + " SUM(state = 'passed') AS passed, SUM(state = 'failed') AS failed, SUM(state IN ('queued','running')) AS pending, MAX(observed_at) AS observedAt"
        + " FROM ci_check GROUP BY github_repo, pr_number, head_sha ORDER BY observedAt DESC LIMIT ?", [limit]);
      break;
    }
    case "spend_tokens": {
      const f = inRepos("tr.repo", true);
      out = rows("SELECT s.run, tr.repo, s.microusd, s.source, s.billing, s.priced_at AS pricedAt FROM run_spend s"
        + " JOIN run ON run.id = s.run JOIN task_ref tr ON tr.id = run.task_ref WHERE " + f.sql + " ORDER BY s.priced_at DESC, s.run DESC LIMIT ?", [...f.params, limit]);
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
  if (pageSlugProblem(slug) !== null || !existsSync(project)) return false;
  const read = readPage(project, slug);
  return read.ok && read.page.digest === digest;
}
