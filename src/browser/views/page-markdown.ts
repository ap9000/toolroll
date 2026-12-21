/**
 * Canvas Phase 1, slice 2: a Page's Markdown as typed blocks for the Page view (page-view.tsx).
 *
 * A Page's text is untrusted data, never HTML: this produces plain objects that the view draws through React text
 * nodes only (no dangerouslySetInnerHTML, no raw HTML). Links pass a strict allowlist (https:, http:, /t/, /r/,
 * /roadmap/, /pages/, /library); anything else stays plain text. Wiki-links [[slug]], [[slug|label]], [[rm-N]] and live
 * embeds [[roadmap:board=<id> view=<view>]] become their own inline/block nodes.
 */

export type PageInline =
  | { kind: "text"; text: string }
  | { kind: "bold"; text: string }
  | { kind: "emphasis"; text: string }
  | { kind: "code"; text: string }
  | { kind: "link"; label: string; url: string }
  | { kind: "wiki"; target: string; label: string | null }
  | { kind: "roadmap-item"; target: string; label: string | null };

type CalloutTone = "note" | "decision" | "risk";

export type PageBlock =
  | { kind: "heading"; level: number; pieces: PageInline[] }
  | { kind: "paragraph"; lines: PageInline[][] }
  | { kind: "list"; ordered: boolean; items: { value?: number; pieces: PageInline[] }[] }
  | { kind: "code"; lang: string; code: string }
  | { kind: "quote"; lines: PageInline[][] }
  | { kind: "callout"; tone: CalloutTone; label: string; lines: PageInline[][] }
  | { kind: "rule" }
  | { kind: "roadmap-embed"; board: string; view: string };

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/;
const RELATIVE_OK = ["/t/", "/r/", "/roadmap/", "/pages/", "/pages", "/library?", "/library"];
const CONTROL_OR_WS = /[\u0000-\u0020\u007f-\u009f]/;

/** A link target the Page view may link to, or null (the text stays plain). */
function safePageUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > 2_000 || CONTROL_OR_WS.test(trimmed)) return null;
  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//") || trimmed.includes("\\")) return null;
    return RELATIVE_OK.some(prefix => trimmed === prefix || trimmed.startsWith(prefix) || trimmed.startsWith(prefix + "?")) ? trimmed : null;
  }
  if (trimmed.startsWith("#")) return trimmed;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
  } catch {
    return null;
  }
}

const INLINE_RE = /\[\[([^\]\n]{1,200})\]\]|\x60([^\x60\n]+)\x60|\*\*([^*\n]+?)\*\*|(?<![\w*])\*([^*\n]+?)\*(?![\w*])|(?<!!)\[([^\]\n]{1,200})\]\(([^)\s\n]{1,2000})\)/g;

function embedOf(target: string): { board: string; view: string } {
  const opts = new Map<string, string>();
  for (const part of target.slice("roadmap:".length).trim().split(/\s+/)) {
    const eq = part.indexOf("=");
    if (eq > 0) opts.set(part.slice(0, eq), part.slice(eq + 1));
  }
  return { board: opts.get("board") ?? "global", view: opts.get("view") === "list" ? "list" : "board" };
}

/** One line into safe inline pieces. */
function parsePageInline(line: string): PageInline[] {
  const pieces: PageInline[] = [];
  let at = 0;
  for (const match of line.matchAll(INLINE_RE)) {
    const start = match.index ?? 0;
    if (start > at) pieces.push({ kind: "text", text: line.slice(at, start) });
    if (match[1] !== undefined) {
      const [rawTarget, ...rest] = match[1].trim().split("|");
      const target = rawTarget!.trim();
      const label = rest.length > 0 ? rest.join("|").trim() || null : null;
      if (target.startsWith("roadmap:")) pieces.push({ kind: "text", text: match[0] });
      else if (/^rm-[1-9][0-9]{0,9}$/.test(target)) pieces.push({ kind: "roadmap-item", target, label });
      else if (SLUG.test(target)) pieces.push({ kind: "wiki", target, label });
      else pieces.push({ kind: "text", text: match[0] });
    } else if (match[2] !== undefined) pieces.push({ kind: "code", text: match[2] });
    else if (match[3] !== undefined) pieces.push({ kind: "bold", text: match[3] });
    else if (match[4] !== undefined) pieces.push({ kind: "emphasis", text: match[4] });
    else {
      const url = safePageUrl(match[6]!);
      if (url !== null) pieces.push({ kind: "link", label: match[5]!, url });
      else pieces.push({ kind: "text", text: match[0] });
    }
    at = start + match[0].length;
  }
  if (at < line.length) pieces.push({ kind: "text", text: line.slice(at) });
  return pieces;
}

const CALLOUTS: Record<string, CalloutTone> = { NOTE: "note", TIP: "note", INFO: "note", DECISION: "decision", RISK: "risk", WARNING: "risk", CAUTION: "risk" };

/** A Page body into blocks. Frontmatter is not expected here (the API returns the body alone). */
export function parsePageMarkdown(raw: string): PageBlock[] {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const out: PageBlock[] = [];
  let paragraph: string[] = [];
  let list: { ordered: boolean; items: { value?: number; pieces: PageInline[] }[] } | null = null;
  let fence: { lang: string; lines: string[] } | null = null;

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    out.push({ kind: "paragraph", lines: paragraph.map(parsePageInline) });
    paragraph = [];
  };
  const closeList = () => {
    if (list === null) return;
    out.push({ kind: "list", ordered: list.ordered, items: list.items });
    list = null;
  };
  const closeAll = () => { flushParagraph(); closeList(); };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fence !== null) {
      if (/^\s{0,3}\x60\x60\x60\s*$/.test(line)) { out.push({ kind: "code", lang: fence.lang, code: fence.lines.join("\n") }); fence = null; }
      else fence.lines.push(line);
      continue;
    }
    const fenceMark = /^\s{0,3}\x60\x60\x60\s*([A-Za-z0-9_+.#-]{0,24})\s*$/.exec(line);
    if (fenceMark !== null) { closeAll(); fence = { lang: fenceMark[1]!, lines: [] }; continue; }

    const embed = /^\s*\[\[roadmap:([^\]\n]{0,200})\]\]\s*$/.exec(line);
    if (embed !== null) { closeAll(); out.push({ kind: "roadmap-embed", ...embedOf("roadmap:" + embed[1]!) }); continue; }

    if (/^\s{0,3}(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { closeAll(); out.push({ kind: "rule" }); continue; }

    const heading = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading !== null) { closeAll(); out.push({ kind: "heading", level: heading[1]!.length, pieces: parsePageInline(heading[2]!) }); continue; }

    if (/^\s{0,3}>/.test(line)) {
      closeAll();
      const quoted: string[] = [];
      while (i < lines.length && /^\s{0,3}>/.test(lines[i]!)) { quoted.push(lines[i]!.replace(/^\s{0,3}>\s?/, "")); i++; }
      i--;
      const callout = /^\s*\[!([A-Za-z]+)\]\s*(.*)$/.exec(quoted[0] ?? "");
      const tone = callout === null ? undefined : CALLOUTS[callout[1]!.toUpperCase()];
      if (callout !== null && tone !== undefined) {
        const body = [callout[2]!, ...quoted.slice(1)].filter((one, index) => index > 0 || one.trim() !== "");
        out.push({ kind: "callout", tone, label: callout[1]!.toUpperCase(), lines: body.map(parsePageInline) });
      } else out.push({ kind: "quote", lines: quoted.map(parsePageInline) });
      continue;
    }

    const bullet = /^\s*[-*+]\s+(.+)$/.exec(line);
    const numbered = /^\s*(\d{1,9})[.)]\s+(.+)$/.exec(line);
    if (bullet !== null || numbered !== null) {
      flushParagraph();
      const ordered = numbered !== null;
      if (list !== null && list.ordered !== ordered) closeList();
      if (list === null) list = { ordered, items: [] };
      list.items.push(numbered === null ? { pieces: parsePageInline(bullet![1]!) } : { value: Number(numbered[1]), pieces: parsePageInline(numbered[2]!) });
      continue;
    }
    if (line.trim() === "") { closeAll(); continue; }
    closeList();
    paragraph.push(line);
  }
  if (fence !== null) out.push({ kind: "code", lang: fence.lang, code: fence.lines.join("\n") });
  closeAll();
  return out;
}

const inlineText = (pieces: readonly PageInline[]): string => pieces.map(piece => {
  switch (piece.kind) {
    case "wiki": return piece.label ?? piece.target;
    case "roadmap-item": return piece.label ?? piece.target.toUpperCase();
    case "link": return piece.label + " (" + piece.url + ")";
    default: return piece.text;
  }
}).join("");

/** The Page as plain text for pasting into Slack or anywhere else: markup dropped, wiki-links as their words, embeds as a short table. */
export function pagePlainText(title: string, blocks: readonly PageBlock[], embedRows?: (board: string) => string[][]): string {
  const out: string[] = [title, ""];
  for (const block of blocks) {
    switch (block.kind) {
      case "heading": out.push(inlineText(block.pieces), ""); break;
      case "paragraph": out.push(...block.lines.map(inlineText), ""); break;
      case "quote": out.push(...block.lines.map(line => "> " + inlineText(line)), ""); break;
      case "callout": out.push(block.label + ":", ...block.lines.map(line => "> " + inlineText(line)), ""); break;
      case "list": out.push(...block.items.map((item, index) => (block.ordered ? (item.value ?? index + 1) + ". " : "- ") + inlineText(item.pieces)), ""); break;
      case "code": out.push(block.code, ""); break;
      case "rule": out.push("---", ""); break;
      case "roadmap-embed": {
        const rows = embedRows?.(block.board) ?? [];
        out.push("Roadmap (" + block.board + "):", ...rows.map(row => row.join(" | ")), "");
        break;
      }
    }
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}
