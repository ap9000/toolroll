/** The complete UTF-8 file, including frontmatter. The transport also has to fit JSON escaping. */
export const MAX_PAGE_BYTES = 256 * 1024;
export const PAGE_TOO_LARGE = "Shorten the page to fit within 256 KB, including page details.";

export const PAGE_GENRES = ["note", "spec", "roadmap", "user-journey", "design", "ab-decision", "deck", "app"] as const;
export const PAGE_APP_FALLBACK = "This viewer can’t run interactive apps.";

// Runners must deliver this as the app document's HTTP Content-Security-Policy
// response header. A meta tag drops sandbox. Block all navigation separately.
// Require an isolated, ephemeral, opaque origin without network, files, popups,
// referrer, credentials or host bridge. Otherwise show the ordinary Page body.
export const PAGE_APP_CSP = "default-src 'none'; sandbox allow-scripts; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

// Only the explicit app=1 read with project, slug and digest returns source.
// A separate response prevents older viewers from editing or exporting it.
export type PageApp = { digest: string; htmlBase64: string; csp: typeof PAGE_APP_CSP };
export type PageGenre = (typeof PAGE_GENRES)[number];
export const PAGE_STATUSES = ["draft", "active", "decided", "archived"] as const;
export type PageStatus = (typeof PAGE_STATUSES)[number];

export type PageFrontmatter = {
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
export type PageRecord = { slug: string; path: string; frontmatter: PageFrontmatter; body: string; digest: string };
export type PageSummary = { slug: string; title: string; genre: PageGenre; status: PageStatus; updatedAt: string; path: string; digest: string;
  threadIds: string[]; taskIds: string[]; chosenOption: string | null; preview: string; options: (PageOption & { preview: string })[] };

export type PageOption = { key: string; title: string; recommended?: boolean };

export type PageReturn = { kind: "thread" | "task"; id: string; href: string; title: string | null; visible: boolean };

export type Backlink = { slug: string; title: string; genre: PageGenre };
export type ResolvedLink =
  | { kind: "page"; target: string; label: string | null; exists: boolean; title: string | null }
  | { kind: "roadmap-item"; target: string; label: string | null; exists: boolean; title: string | null; column: string | null; href: string }
  | { kind: "roadmap-embed"; board: string; view: string; exists: boolean; boardName: string | null; truncated?: true;
      columns: { id: string; name: string; total: number; items: { id: string; title: string; priority: number }[] }[] };

export type PageProject = { id: string; name: string };
/** Optional Page read. Each reply carries either metadata or one plain document, never embeds. */
export type PageVersion = { ref: string; commit: string; committedAt: string; author: string; deleted: boolean };
export type PageHistory =
  | { state: "list"; entries: PageVersion[]; next?: string; limited: boolean }
  | { state: "version"; ref: string; title: string; body: string }
  | { state: "supported" | "no-git" | "unborn" | "expired" | "moved" | "invalid" | "oversized" | "unreadable" };
export type PageHistoryRequest = { history: string; digest: string };
/** Optional Page read. Send blocks=capabilities first, then comma-separated zero-based
 * block indexes in document order. Match the reply to the same reader and request.
 * GET /engine/canvas/pages/<slug>?project=<id>&digest=<digest>&blocks=0,1
 * canvas.page.read takes the same strings with slug in the parameters.
 * When dashboard is advertised, prefix the ordered selection with "dashboard:" to count the extra sources.
 * Line numbers are zero-based in the saved body, with CRLF counting as one break.
 * Only standalone valid blocks count. Keep text for unsupported or excess blocks.
 * An empty result has state "ok" and no rows. Check truncated before saying it is empty. */
export type PageBlocksRequest = { project: string; slug: string; digest: string; blocks: string };
export type PageBlockRow = { id: string; title: string; status: string };
type PageBlockResult = {
  index: number; line: number; source: "tasks" | "roadmap" | "pr-ci" | "spend" | "memory"; restricted?: true;
  state: "ok" | "unavailable"; rows: PageBlockRow[]; truncated: boolean;
};
export type PageBlocks = Omit<PageBlocksRequest, "blocks"> & {
  requested: string; readAt: string; truncated: boolean; blocks: PageBlockResult[];
};
export type PageBlockCapabilities = { state: "supported"; sources: ["tasks", "roadmap"]; dashboard?: true };
export type PageBase =
  | { state: "ok"; body: string; commit: string; committedAt: string }
  | { state: "edit"; body: string }
  | { state: "none" }
  | { state: "unreadable" };
export type PageFailure = { ok: false; status: number; error: string; message: string };
/** `signIn`: this person may change Pages, once they sign in with their password. */
export type PageRights = { canEdit: boolean; draftScope?: string; signIn?: true };
type PageResponse = PageRights & { ok: true; repo: string; project: PageProject };
export type PageList = PageResponse & {
  pages: PageSummary[];
  total: number;
  truncated?: true;
  invalid: { slug: string; message: string }[];
};
type PageChoice = PageResponse & { canvasProject?: string; page: PageRecord; options: PageOption[]; returns: PageReturn[] };
export type PageRead = PageChoice & { links: ResolvedLink[]; truncated?: true; backlinks: Backlink[]; base?: PageBase };
export type PageSection = PageOption & { body: string };

/** A closing fence can be longer, with only spaces or tabs after it. */
export function pageFence(line: string, open = "") {
  const match = /^ {0,3}(`{3,}|~{3,})([\s\S]*)$/.exec(line);
  if (!match) return "";
  const run = match[1]!, info = match[2]!;
  if (open) return run.startsWith(open) && /^[ \t]*$/.test(info) ? run : "";
  return run[0] === "`" && info.includes("`") ? "" : run;
}

const RECOMMENDED_PREFIX = /^(?:\(recommended\)|\[recommended\]|recommended[ \t]*[:—–-])[ \t]*/i;
const RECOMMENDED_SUFFIX = /[ \t]*(?:\(recommended\)|\[recommended\]|[—–·-][ \t]*recommended)$/i;

function stripRecommendedTag(raw: string): { title: string; recommended: boolean } {
  let title = raw.trim();
  let recommended = false;
  if (RECOMMENDED_PREFIX.test(title)) {
    title = title.replace(RECOMMENDED_PREFIX, "").trim();
    recommended = true;
  }
  if (RECOMMENDED_SUFFIX.test(title)) {
    title = title.replace(RECOMMENDED_SUFFIX, "").trim();
    recommended = true;
  }
  return { title, recommended };
}

/** Splits a Page into its options. The Mac and iPhone apps split it themselves (CanvasPageModels.swift): only spaces and
 * tabs count as space here, so both read every page the same (test/fixtures/canvas-page-parts.json). */
export function pageParts(body: string): { before: string; options: PageSection[]; after: string } {
  const options: PageSection[] = [];
  let before = body, after = "", start = 0, fence = "";
  let current: PageSection | undefined;
  for (const match of body.matchAll(/^.*$/gm)) {
    const line = match[0], at = match.index!;
    const marker = pageFence(line, fence);
    if (fence || marker) {
      if (marker) fence = fence ? "" : marker;
      continue;
    }
    if (!/^#{1,2}(?:[ \t]|$)/.test(line)) continue;
    if (current) {
      current.body = body.slice(start, at);
      start = at;
      current = undefined;
    }
    const heading = /^##[ \t]+Option[ \t]+([A-Z])\b[ \t]*[:.)—-]?[ \t]*(.*)$/.exec(line)
      ?? /^##[ \t]+([A-Z])[ \t]*[:.)—-][ \t]*(.*)$/.exec(line);
    if (heading && !options.some(option => option.key === heading[1])) {
      if (!options.length) before = body.slice(0, at);
      else after += body.slice(start, at);
      const parsed = stripRecommendedTag(heading[2]!);
      current = {
        key: heading[1]!,
        title: parsed.title.slice(0, 200),
        ...(parsed.recommended ? { recommended: true } : {}),
        body: "",
      };
      options.push(current);
      start = at + line.length;
      if (body[start] === "\r") start++;
      if (body[start] === "\n") start++;
    } else if (options.length) {
      after += body.slice(start, at);
      start = at;
    }
  }
  if (current) current.body = body.slice(start);
  else if (options.length) after += body.slice(start);
  return { before, options, after };
}

export function plainPreview(markdown: string, max: number): string {
  const text = markdown
    .replace(/^ {0,3}(?:`{3,}|~{3,}).*$/gm, "")
    .replace(/^[ \t]*(?:#{1,6}|>+|[-*+]|\d+[.)])[ \t]+/gm, "")
    .replace(/^[ \t]*(?:-{3,}|={3,})[ \t]*$/gm, "")
    .replace(/^[ \t]*\|.*\|[ \t]*$/gm, "")
    .replace(/^[ \t]*\[\[(?:live|roadmap):[^[\]\n]*\]\][ \t]*$/gm, "")
    .replace(/!?\[([^[\]\n]*)\]\([^()\n]*\)/g, "$1")
    .replace(/\[\[([^[\]|\n]+)(?:\|([^[\]\n]+))?\]\]/g, (_, target, label) => label ?? target)
    .replace(/<[^<>\n]*>/g, "")
    .replace(/[`*~]/g, "")
    .replace(/_+/g, (run: string, index: number, text: string) =>
      /\w/.test(text.charAt(index - 1)) && /\w/.test(text.charAt(index + run.length)) ? run : "")
    .replace(/\s+/g, " ").trim();
  return text.slice(0, Math.max(0, max)).replace(/[\ud800-\udbff]$/, "");
}

export function applyLine(page: { path: string; frontmatter: { title: string } } | Pick<PageSummary, "path" | "title">,
  option?: PageOption | null): string {
  const title = "frontmatter" in page ? page.frontmatter.title : page.title;
  return (option ? `Go with option ${option.key}: ${option.title} (${page.path}).` : `Use ${page.path}: ${title}.`)
    .replace(/[\r\n\u2028\u2029]+/g, " ");
}

export type PageSectionRef = { sectionId: string; sectionDigest: string; path: string[] };
export type SectionChange = Pick<PageSectionRef, "sectionId" | "sectionDigest"> & {
  operation: "append" | "replace" | "toggle"; value: string;
};
