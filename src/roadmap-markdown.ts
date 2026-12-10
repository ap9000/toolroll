/**
 * Safe AST Markdown parser & URL allowlist for Roadmap item bodies and comments.
 *
 * Security boundary (plan §4):
 * - Item text and comments are untrusted data, never HTML and never instructions.
 * - Produces typed `RoadmapMarkdownBlock[]` rendered exclusively through React text nodes (`ReplyBlocks`) or
 *   escaped `Html` templates — zero `dangerouslySetInnerHTML`, zero raw HTML, zero `<img>`.
 * - Links pass strict `new URL()` / relative prefix allowlist (`https:`, `http:`, `/t/`, `/r/`, `/roadmap/`);
 *   anything else (`javascript:`, `data:`, `vbscript:`, `file:`, protocol-relative `//`, control chars) stays plain text.
 */
import type { RoadmapMarkdownBlock, RoadmapMarkdownInline } from "./roadmap-types.js";

const RELATIVE_ALLOW_PREFIXES = ["/t/", "/r/", "/roadmap/"] as const;
const CONTROL_OR_WS = /[\u0000-\u0020\u007f-\u009f]/;

/** Validate a link URL strictly. Returns the normalized safe URL or null if refused. */
export function safeRoadmapUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > 2_000 || CONTROL_OR_WS.test(trimmed)) return null;
  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//") || trimmed.includes("\\")) return null;
    if (trimmed === "/roadmap" || RELATIVE_ALLOW_PREFIXES.some(prefix => trimmed.startsWith(prefix))) {
      return trimmed;
    }
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.href;
  } catch {
    return null;
  }
}

const INLINE_RE = /`([^`\n]+)`|\*\*([^*\n]+?)\*\*|(?<!!)\[([^\]\n]{1,120})\]\(([^)\s\n]{1,2000})\)/g;

/** Parse one line into safe inline AST nodes. Images (`![alt](url)`) and non-allowlisted URLs stay plain text. */
export function parseRoadmapInline(line: string): RoadmapMarkdownInline[] {
  const pieces: RoadmapMarkdownInline[] = [];
  let at = 0;
  for (const match of line.matchAll(INLINE_RE)) {
    const start = match.index ?? 0;
    if (start > at) pieces.push({ kind: "text", text: line.slice(at, start) });
    if (match[1] !== undefined) {
      pieces.push({ kind: "code", text: match[1] });
    } else if (match[2] !== undefined) {
      pieces.push({ kind: "bold", text: match[2] });
    } else {
      const label = match[3]!;
      const rawUrl = match[4]!;
      const safeUrl = safeRoadmapUrl(rawUrl);
      if (safeUrl !== null) {
        pieces.push({ kind: "link", label, url: safeUrl });
      } else {
        pieces.push({ kind: "text", text: match[0] });
      }
    }
    at = start + match[0].length;
  }
  if (at < line.length) pieces.push({ kind: "text", text: line.slice(at) });
  return pieces;
}

/** Parse untrusted Roadmap Markdown into typed safe blocks (paragraphs, lists, fenced code). */
export function parseRoadmapMarkdown(raw: string): RoadmapMarkdownBlock[] {
  const text = raw.replace(/\r\n?/g, "\n");
  if (text.trim() === "") return [];
  const lines = text.split("\n");
  const out: RoadmapMarkdownBlock[] = [];
  let paragraph: string[] = [];
  let list: { ordered: boolean; items: { value?: number; pieces: RoadmapMarkdownInline[] }[] } | null = null;
  let fence: { lang: string; lines: string[] } | null = null;

  const flushParagraph = (): void => {
    if (paragraph.length === 0) return;
    out.push({ kind: "paragraph", lines: paragraph.map(parseRoadmapInline) });
    paragraph = [];
  };
  const closeList = (): void => {
    if (list === null) return;
    out.push({ kind: "list", ordered: list.ordered, items: list.items });
    list = null;
  };
  const closeFence = (): void => {
    if (fence === null) return;
    out.push({ kind: "code", lang: fence.lang, code: fence.lines.join("\n") });
    fence = null;
  };

  for (const line of lines) {
    if (fence !== null) {
      if (/^\s{0,3}```\s*$/.test(line)) closeFence();
      else fence.lines.push(line);
      continue;
    }
    const fenceMark = /^\s{0,3}```\s*([A-Za-z0-9_+.#-]{0,24})\s*$/.exec(line);
    if (fenceMark !== null) {
      flushParagraph();
      closeList();
      fence = { lang: fenceMark[1]!, lines: [] };
      continue;
    }
    const bullet = /^\s*[-*]\s+(.+)$/.exec(line);
    const numbered = /^\s*(\d{1,9})[.)]\s+(.+)$/.exec(line);
    if (bullet !== null || numbered !== null) {
      flushParagraph();
      const ordered = numbered !== null;
      if (list !== null && list.ordered !== ordered) closeList();
      if (list === null) list = { ordered, items: [] };
      const itemText = bullet?.[1] ?? numbered?.[2] ?? "";
      list.items.push(numbered === null ? { pieces: parseRoadmapInline(itemText) } : { value: Number(numbered[1]), pieces: parseRoadmapInline(itemText) });
    } else if (line.trim() === "") {
      flushParagraph();
      closeList();
    } else {
      closeList();
      paragraph.push(line);
    }
  }
  flushParagraph();
  closeList();
  closeFence();
  return out;
}
