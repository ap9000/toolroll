/**
 * Safe Markdown renderer for Direct Chat answers, built on the Lead's ReplyBlocks renderer.
 * - Reuses ReplyBlocks for fenced code blocks (with Copy) and standard prose paragraphs and lists.
 * - Adds headings, GFM tables, blockquotes, horizontal rules, emphasis, strikethrough, and inline code-style file links.
 * - Strictly allows only http(s) external links without embedded credentials or control characters;
 *   javascript:, file:, data:, vbscript: and other schemes NEVER become links.
 */
import { Fragment, memo, type ReactNode } from "react";
import type { BrowserReplyBlock, BrowserReplyInline } from "../../browser-workspace.js";
import { ReplyBlocks } from "../ui/reply-blocks.js";

/** Allow only safe http(s) URLs with no credentials, whitespace or control characters. */
export function safeExternalUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "" || /[\u0000-\u001f\u007f\s]/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (parsed.username !== "" || parsed.password !== "" || parsed.hostname === "") return null;
  return parsed.href;
}

/** Split trailing sentence punctuation and unmatched closing parens off a bare URL. */
function splitBareUrl(raw: string): { url: string; tail: string } {
  let end = raw.length, open = 0;
  for (const ch of raw) open += ch === "(" ? 1 : ch === ")" ? -1 : 0;
  for (; end > 0; end -= 1) {
    const last = raw[end - 1]!;
    if (last === ")" && open < 0) open += 1;
    else if (!/[.,;:!?'"\]]/.test(last)) break;
  }
  return { url: raw.slice(0, end), tail: raw.slice(end) };
}

type InlineNode =
  | { kind: "text"; text: string }
  | { kind: "bold"; children: InlineNode[] }
  | { kind: "em"; children: InlineNode[] }
  | { kind: "del"; children: InlineNode[] }
  | { kind: "code"; text: string }
  | { kind: "link"; label: string; url: string }
  | { kind: "file-link"; display: string; path: string; offset: number };

type TableAlign = "left" | "center" | "right" | null;

type MarkdownBlock =
  | { kind: "heading"; level: number; inlines: InlineNode[] }
  | { kind: "paragraph"; lines: InlineNode[][] }
  | { kind: "list"; ordered: boolean; items: Array<{ value?: number; inlines: InlineNode[] }> }
  | { kind: "code"; lang: string; code: string }
  | { kind: "table"; headers: InlineNode[][]; aligns: TableAlign[]; rows: InlineNode[][][] }
  | { kind: "blockquote"; blocks: MarkdownBlock[] }
  | { kind: "hr" };

function stripLineSuffix(raw: string): string {
  return raw.replace(/(?::\d+(?::\d+)?(?:-L?\d+)?|#L\d+(?:-L?\d+)?)$/i, "").replace(/\.$/, "");
}

function lookupDiffPath(candidate: string, paths: Map<string, number> | undefined): { path: string; offset: number } | null {
  if (!paths || paths.size === 0) return null;
  const cleaned = stripLineSuffix(candidate.trim().replace(/^`+|`+$/g, ""));
  if (cleaned === "") return null;
  const exact = paths.get(cleaned);
  if (exact !== undefined) return { path: cleaned, offset: exact };
  // For file:///.../src/checkout/total.js#L7, match a suffix of the URL path against known changed files.
  const withoutFragment = candidate.trim().replace(/#.*$/, "");
  if (/^file:\/\//i.test(withoutFragment)) {
    let decoded = withoutFragment.replace(/^file:\/\//i, "");
    try { decoded = decodeURIComponent(decoded); } catch { /* keep raw */ }
    for (const [changedPath, offset] of paths.entries()) {
      if (decoded === changedPath || decoded.endsWith(`/${changedPath}`)) {
        return { path: changedPath, offset };
      }
    }
  }
  return null;
}

function looksLikeFileRef(label: string): boolean {
  const clean = stripLineSuffix(label.trim());
  return /^[A-Za-z0-9._@-]+(?:\/[A-Za-z0-9._@-]+)*\.[A-Za-z0-9]{1,10}$/.test(clean);
}

const BARE_PATH_RE = /(?:^|(?<=[\s([{'"]))([A-Za-z0-9._@-]+(?:\/[A-Za-z0-9._@-]+)*(?::\d+(?::\d+)?)?)/g;

function splitBarePaths(text: string, paths: Map<string, number> | undefined): InlineNode[] {
  if (!paths || paths.size === 0 || text === "") return text === "" ? [] : [{ kind: "text", text }];
  const out: InlineNode[] = [];
  let at = 0;
  for (const match of text.matchAll(BARE_PATH_RE)) {
    const start = match.index ?? 0;
    const cleanToken = match[1]!.replace(/[.,;:!?)]+$/, "");
    if (cleanToken === "") continue;
    const hit = lookupDiffPath(cleanToken, paths);
    if (hit === null) continue;
    if (start > at) out.push({ kind: "text", text: text.slice(at, start) });
    out.push({ kind: "file-link", display: cleanToken, path: hit.path, offset: hit.offset });
    at = start + cleanToken.length;
  }
  if (at < text.length) out.push({ kind: "text", text: text.slice(at) });
  return out;
}

// Bounds, so no text an agent wrote can freeze or crash the page. Real answers and Pages stay far below them; past one,
// the rest reads as plain text.
const MAX_LINE = 5_000, MAX_QUOTES = 16, MAX_COLUMNS = 100, MAX_CELLS = 20_000, MAX_SCAN = 3_000_000;
/** Spent so far in this document: characters looked at for closing marks, and table cells. */
let scanned = 0, cells = 0;

/** Find matching closing delimiter for markdown link `[...]` or `(...)` on the same line. */
function findLinkEnd(text: string, startBracket: number): { label: string; url: string; end: number } | null {
  let depth = 0;
  let closeBracket = -1;
  for (let i = startBracket; i < text.length; i += 1) {
    if (++scanned > MAX_SCAN) return null;
    const ch = text[i]!;
    if (ch === "\n") return null;
    if (ch === "\\" && i + 1 < text.length) { i += 1; continue; }
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) { closeBracket = i; break; }
    }
  }
  if (closeBracket < 0 || text[closeBracket + 1] !== "(") return null;
  let pDepth = 0;
  let closeParen = -1;
  for (let i = closeBracket + 1; i < text.length; i += 1) {
    if (++scanned > MAX_SCAN) return null;
    const ch = text[i]!;
    if (ch === "\n") return null;
    if (ch === "\\" && i + 1 < text.length) { i += 1; continue; }
    if (ch === "(") pDepth += 1;
    else if (ch === ")") {
      pDepth -= 1;
      if (pDepth === 0) { closeParen = i; break; }
    }
  }
  if (closeParen < 0) return null;
  return {
    label: text.slice(startBracket + 1, closeBracket),
    url: text.slice(closeBracket + 2, closeParen).trim(),
    end: closeParen + 1,
  };
}

/** Parse one line of inline markdown into safe structured InlineNode items. */
function parseInlines(text: string, paths: Map<string, number> | undefined, depth = 0): InlineNode[] {
  const out: InlineNode[] = [];
  let plain = "";
  const flushPlain = () => {
    if (plain === "") return;
    out.push(...splitBarePaths(plain, paths));
    plain = "";
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;

    // Backslash escape for punctuation (`\*`, `\[`, etc.).
    if (ch === "\\" && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!~|>]/.test(text[i + 1]!)) {
      plain += text[i + 1]!;
      i += 2;
      continue;
    }

    // Inline code span (`code` or ``code``).
    if (ch === "`") {
      let ticks = 1;
      while (text[i + ticks] === "`") ticks += 1;
      const delim = "`".repeat(ticks);
      const close = text.indexOf(delim, i + ticks);
      if (close > i + ticks) {
        const inner = text.slice(i + ticks, close);
        if (!inner.includes("\n")) {
          flushPlain();
          const codeText = ticks > 1 && inner.startsWith(" ") && inner.endsWith(" ") && inner.trim() !== ""
            ? inner.slice(1, -1)
            : inner;
          const hit = lookupDiffPath(codeText, paths);
          if (hit !== null) {
            out.push({ kind: "file-link", display: codeText, path: hit.path, offset: hit.offset });
          } else {
            out.push({ kind: "code", text: codeText });
          }
          i = close + ticks;
          continue;
        }
      }
      plain += delim;
      i += ticks;
      continue;
    }

    // Markdown link `[label](url)` (ignore `!` image syntax from untrusted agent replies: render alt text safely).
    if (ch === "[" || (ch === "!" && text[i + 1] === "[")) {
      const isImg = ch === "!";
      const found = findLinkEnd(text, isImg ? i + 1 : i);
      if (found !== null) {
        flushPlain();
        const rawLabel = found.label.trim();
        const unbackticked = /^`([^`\n]+)`$/.exec(rawLabel)?.[1] ?? rawLabel;
        if (isImg) {
          // Never load arbitrary external images from untrusted assistant markdown.
          if (unbackticked !== "") out.push({ kind: "text", text: unbackticked });
          i = found.end;
          continue;
        }
        const safe = safeExternalUrl(found.url);
        if (safe !== null) {
          out.push({ kind: "link", label: unbackticked || safe, url: safe });
        } else if (/^file:/i.test(found.url)) {
          // Strip file:// URL completely; show the filename cleanly as inline code or diff link.
          const hit = lookupDiffPath(unbackticked, paths) ?? lookupDiffPath(found.url, paths);
          if (hit !== null) {
            out.push({ kind: "file-link", display: unbackticked || hit.path, path: hit.path, offset: hit.offset });
          } else if (looksLikeFileRef(unbackticked)) {
            out.push({ kind: "code", text: unbackticked });
          } else if (unbackticked !== "") {
            out.push({ kind: "text", text: unbackticked });
          }
        } else if (unbackticked !== "") {
          // Unsafe schemes (javascript:, data:, vbscript:, etc.) NEVER become links.
          out.push({ kind: "text", text: unbackticked });
        }
        i = found.end;
        continue;
      }
    }

    // Bold `**...**`.
    if (depth < 3 && ch === "*" && text[i + 1] === "*" && text[i + 2] !== " " && text[i + 2] !== "*") {
      const close = findClosingDelim(text, "**", i + 2);
      if (close > i + 2) {
        flushPlain();
        out.push({ kind: "bold", children: parseInlines(text.slice(i + 2, close), paths, depth + 1) });
        i = close + 2;
        continue;
      }
    }

    // Strikethrough `~~...~~`.
    if (depth < 3 && ch === "~" && text[i + 1] === "~" && text[i + 2] !== " ") {
      const close = findClosingDelim(text, "~~", i + 2);
      if (close > i + 2) {
        flushPlain();
        out.push({ kind: "del", children: parseInlines(text.slice(i + 2, close), paths, depth + 1) });
        i = close + 2;
        continue;
      }
    }

    // Italic `*...*` (or word-bounded `_..._` so snake_case is preserved).
    if (depth < 3 && (ch === "*" || ch === "_")) {
      const prev = i > 0 ? text[i - 1]! : "";
      const next = text[i + 1] ?? "";
      const boundaryOk = ch === "*" || !/[A-Za-z0-9]/.test(prev);
      if (boundaryOk && next !== "" && next !== " " && next !== ch) {
        const close = findSingleDelim(text, ch, i + 1);
        if (close > i + 1) {
          flushPlain();
          out.push({ kind: "em", children: parseInlines(text.slice(i + 1, close), paths, depth + 1) });
          i = close + 1;
          continue;
        }
      }
    }

    // Bare external URL (`https://...` or `http://...`).
    if ((ch === "h" || ch === "H") && /^https?:\/\//i.test(text.slice(i, i + 8))) {
      const m = /^https?:\/\/[^\s<>"'`]+/i.exec(text.slice(i, i + MAX_LINE));
      if (m) {
        const { url, tail } = splitBareUrl(m[0]);
        const safe = m[0].length < MAX_LINE ? safeExternalUrl(url) : null;
        if (safe !== null) {
          flushPlain();
          out.push({ kind: "link", label: url, url: safe });
          plain += tail;
        } else plain += m[0];
        i += m[0].length;
        continue;
      }
    }

    plain += ch;
    i += 1;
  }

  flushPlain();
  return out;
}

function findClosingDelim(text: string, delim: string, from: number): number {
  let inCode = false;
  for (let i = from; i <= text.length - delim.length; i += 1) {
    if (++scanned > MAX_SCAN) return -1;
    if (text[i] === "`") { inCode = !inCode; continue; }
    if (inCode) continue;
    if (text.startsWith(delim, i) && text[i - 1] !== " ") return i;
  }
  return -1;
}

function findSingleDelim(text: string, ch: string, from: number): number {
  let inCode = false;
  for (let i = from; i < text.length; i += 1) {
    if (++scanned > MAX_SCAN) return -1;
    if (text[i] === "`") { inCode = !inCode; continue; }
    if (inCode) continue;
    if (text[i] === ch && text[i - 1] !== " " && text[i - 1] !== "\\" && text[i + 1] !== ch) {
      if (ch === "_" && /[A-Za-z0-9]/.test(text[i + 1] ?? "")) continue;
      return i;
    }
  }
  return -1;
}

function splitTableRow(line: string): string[] {
  let body = line.trim();
  if (body.startsWith("|")) body = body.slice(1);
  if (body.endsWith("|") && !body.endsWith("\\|")) body = body.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  let inCode = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (ch === "\\" && body[i + 1] === "|") { current += "|"; i += 1; continue; }
    if (ch === "`") inCode = !inCode;
    if (ch === "|" && !inCode) {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseTableSeparator(line: string): TableAlign[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes("|") && !/^:?-{3,}:?$/.test(trimmed)) return null;
  if (!trimmed.includes("-")) return null;
  const cells = splitTableRow(trimmed);
  if (cells.length === 0) return null;
  const aligns: TableAlign[] = [];
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    if (cell.startsWith(":") && cell.endsWith(":")) aligns.push("center");
    else if (cell.endsWith(":")) aligns.push("right");
    else if (cell.startsWith(":")) aligns.push("left");
    else aligns.push(null);
  }
  return aligns;
}

function parseBlocks(raw: string, paths: Map<string, number> | undefined, quotes = 0): MarkdownBlock[] {
  const lines = raw.replace(/\r\n?|[\u2028\u2029]/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  const isBlockStart = (idx: number): boolean => {
    const line = lines[idx] ?? "";
    if (line.trim() === "" || line.length > MAX_LINE) return true;
    if (/^\s{0,3}(?:```|~~~)/.test(line)) return true;
    if (/^\s{0,3}#{1,6}\s+\S/.test(line)) return true;
    if (/^\s{0,3}(?:[-*_]\s*){3,}$/.test(line)) return true;
    if (/^\s{0,3}>\s?/.test(line)) return true;
    if (/^\s*[-*+]\s+\S/.test(line)) return true;
    if (/^\s*\d{1,9}[.)]\s+\S/.test(line)) return true;
    if (line.includes("|") && idx + 1 < lines.length && parseTableSeparator(lines[idx + 1]!) !== null) return true;
    return false;
  };

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === "") { i += 1; continue; }
    if (line.length > MAX_LINE) {
      blocks.push({ kind: "paragraph", lines: [parseInlines(line, paths)] });
      i += 1;
      continue;
    }

    // Fenced code block (` ``` ` or `~~~`).
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_+.#-]{0,24})$/.exec(line.trimEnd());
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const fenceChar = marker[0]!;
      const closeRe = new RegExp(`^\\s{0,3}${fenceChar}{${marker.length},}\\s*$`);
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !closeRe.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1; // Consume closing fence if present.
      blocks.push({ kind: "code", lang: fenceMatch[2] ?? "", code: codeLines.join("\n") });
      continue;
    }

    // Heading.
    const headingMatch = /^\s{0,3}(#{1,6})\s+(?=\S)/.exec(line);
    if (headingMatch) {
      let title = line.slice(headingMatch[0].length).trimEnd(), end = title.length;
      while (title[end - 1] === "#") end -= 1;
      if (/\s/.test(title[end - 1] ?? "")) title = title.slice(0, end).trimEnd();
      blocks.push({ kind: "heading", level: headingMatch[1]!.length, inlines: parseInlines(title, paths) });
      i += 1;
      continue;
    }

    // Horizontal rule.
    if (/^\s{0,3}(?:[-*_]\s*){3,}$/.test(line)) {
      blocks.push({ kind: "hr" });
      i += 1;
      continue;
    }

    // GFM Table.
    if (line.includes("|") && i + 1 < lines.length) {
      const aligns = parseTableSeparator(lines[i + 1]!);
      if (aligns !== null && aligns.length <= MAX_COLUMNS && cells < MAX_CELLS) {
        const headerCells = splitTableRow(line);
        const colCount = Math.min(MAX_COLUMNS, Math.max(headerCells.length, aligns.length));
        cells += colCount;
        const headers = Array.from({ length: colCount }, (_, col) => parseInlines(headerCells[col] ?? "", paths));
        const normalizedAligns = Array.from({ length: colCount }, (_, col) => aligns[col] ?? null);
        i += 2;
        const rows: InlineNode[][][] = [];
        while (i < lines.length && lines[i]!.trim() !== "" && lines[i]!.includes("|") && cells < MAX_CELLS) {
          cells += colCount;
          const rowCells = splitTableRow(lines[i]!);
          rows.push(Array.from({ length: colCount }, (_, col) => parseInlines(rowCells[col] ?? "", paths)));
          i += 1;
        }
        blocks.push({ kind: "table", headers, aligns: normalizedAligns, rows });
        continue;
      }
    }

    // Blockquote.
    if (quotes < MAX_QUOTES && /^\s{0,3}>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^\s{0,3}>\s?/, ""));
        i += 1;
      }
      blocks.push({ kind: "blockquote", blocks: parseBlocks(quoteLines.join("\n"), paths, quotes + 1) });
      continue;
    }

    // Unordered or ordered list.
    const bulletMatch = /^\s*[-*+]\s+(.+)$/.exec(line);
    const orderedMatch = /^\s*(\d{1,9})[.)]\s+(.+)$/.exec(line);
    if (bulletMatch || orderedMatch) {
      const ordered = orderedMatch !== null;
      const items: Array<{ value?: number; inlines: InlineNode[] }> = [];
      while (i < lines.length) {
        const cur = lines[i]!;
        const b = !ordered ? /^\s*[-*+]\s+(.+)$/.exec(cur) : null;
        const o = ordered ? /^\s*(\d{1,9})[.)]\s+(.+)$/.exec(cur) : null;
        if (!b && !o) break;
        const itemLines = [b ? b[1]! : o![2]!];
        i += 1;
        // Indented continuation lines belong to the same list item.
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]!) && !/^\s*[-*+]\s+\S/.test(lines[i]!) && !/^\s*\d{1,9}[.)]\s+\S/.test(lines[i]!)) {
          itemLines.push(lines[i]!.trim());
          i += 1;
        }
        items.push({
          ...(o ? { value: Number(o[1]) } : {}),
          inlines: parseInlines(itemLines.join(" "), paths),
        });
      }
      blocks.push({ kind: "list", ordered, items });
      continue;
    }

    // Paragraph.
    const paraLines: InlineNode[][] = [];
    while (i < lines.length) {
      if (paraLines.length > 0 && isBlockStart(i)) break;
      paraLines.push(parseInlines(lines[i]!, paths));
      i += 1;
    }
    blocks.push({ kind: "paragraph", lines: paraLines });
  }

  return blocks;
}

/** Convert simple inline nodes to Lead's BrowserReplyInline[] when no rich nodes (file-link, em, del, nested bold) appear. */
function toReplyInlines(nodes: readonly InlineNode[]): BrowserReplyInline[] | null {
  const out: BrowserReplyInline[] = [];
  for (const node of nodes) {
    if (node.kind === "text") out.push({ kind: "text", text: node.text });
    else if (node.kind === "code") out.push({ kind: "code", text: node.text });
    else if (node.kind === "link") out.push({ kind: "link", label: node.label, url: node.url });
    else if (node.kind === "bold" && node.children.length === 1 && node.children[0]!.kind === "text") {
      out.push({ kind: "bold", text: node.children[0]!.text });
    } else {
      return null;
    }
  }
  return out;
}

function toReplyBlock(block: MarkdownBlock): BrowserReplyBlock | null {
  if (block.kind === "code") return { kind: "code", lang: block.lang, code: block.code };
  if (block.kind === "paragraph") {
    const lines: BrowserReplyInline[][] = [];
    for (const line of block.lines) {
      const converted = toReplyInlines(line);
      if (converted === null) return null;
      lines.push(converted);
    }
    return { kind: "paragraph", lines };
  }
  if (block.kind === "list") {
    const items: Array<{ value?: number; pieces: BrowserReplyInline[] }> = [];
    for (const item of block.items) {
      const converted = toReplyInlines(item.inlines);
      if (converted === null) return null;
      items.push(item.value === undefined ? { pieces: converted } : { value: item.value, pieces: converted });
    }
    return { kind: "list", ordered: block.ordered, items };
  }
  return null;
}

function renderInlines(
  nodes: readonly InlineNode[],
  onOpenFile: ((path: string, offset: number) => void) | undefined,
): ReactNode {
  return nodes.map((node, index) => {
    switch (node.kind) {
      case "text":
        return <Fragment key={index}>{node.text}</Fragment>;
      case "bold":
        return <strong key={index}>{renderInlines(node.children, onOpenFile)}</strong>;
      case "em":
        return <em key={index}>{renderInlines(node.children, onOpenFile)}</em>;
      case "del":
        return <del key={index}>{renderInlines(node.children, onOpenFile)}</del>;
      case "code":
        return <code key={index}>{node.text}</code>;
      case "link":
        return <a key={index} href={node.url} rel="noopener noreferrer" target="_blank">{node.label}</a>;
      case "file-link":
        return (
          <button
            key={index}
            type="button"
            className="dc-file-link"
            data-direct-chat-file-link={node.path}
            onClick={() => onOpenFile?.(node.path, node.offset)}
          >
            <code>{node.display}</code>
          </button>
        );
    }
  });
}

function renderBlocks(
  blocks: readonly MarkdownBlock[],
  onOpenFile: ((path: string, offset: number) => void) | undefined,
): ReactNode[] {
  const out: ReactNode[] = [];
  let replyBatch: BrowserReplyBlock[] = [];
  let key = 0;

  const flushBatch = () => {
    if (replyBatch.length === 0) return;
    const batch = replyBatch;
    replyBatch = [];
    out.push(<ReplyBlocks key={key++} blocks={batch} />);
  };

  for (const block of blocks) {
    const native = toReplyBlock(block);
    if (native !== null) {
      replyBatch.push(native);
      continue;
    }
    flushBatch();
    switch (block.kind) {
      case "heading": {
        const Tag = block.level <= 2 ? "h2" : block.level === 3 ? "h3" : "h4";
        out.push(<Tag key={key++}>{renderInlines(block.inlines, onOpenFile)}</Tag>);
        break;
      }
      case "paragraph":
        out.push(
          <p key={key++}>
            {block.lines.map((line, lineIdx) => (
              <Fragment key={lineIdx}>
                {lineIdx > 0 && <br />}
                {renderInlines(line, onOpenFile)}
              </Fragment>
            ))}
          </p>,
        );
        break;
      case "list":
        out.push(
          block.ordered ? (
            <ol key={key++}>
              {block.items.map((item, idx) => (
                <li key={idx} value={item.value}>{renderInlines(item.inlines, onOpenFile)}</li>
              ))}
            </ol>
          ) : (
            <ul key={key++}>
              {block.items.map((item, idx) => (
                <li key={idx}>{renderInlines(item.inlines, onOpenFile)}</li>
              ))}
            </ul>
          ),
        );
        break;
      case "table":
        out.push(
          <div key={key++} className="tc-scroll dc-table-wrap">
            <table className="tc-table dc-table">
              <thead>
                <tr>
                  {block.headers.map((cell, ci) => (
                    <th key={ci} style={block.aligns[ci] ? { textAlign: block.aligns[ci]! } : undefined}>
                      {renderInlines(cell, onOpenFile)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, ri) => (
                  <tr key={ri}>
                    {row.map((cell, ci) => (
                      <td key={ci} style={block.aligns[ci] ? { textAlign: block.aligns[ci]! } : undefined}>
                        {renderInlines(cell, onOpenFile)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>,
        );
        break;
      case "blockquote":
        out.push(<blockquote key={key++}>{renderBlocks(block.blocks, onOpenFile)}</blockquote>);
        break;
      case "hr":
        out.push(<hr key={key++} className="dc-hr" />);
        break;
      case "code": // a code block always becomes a native reply block above (toReplyBlock)
        break;
    }
  }
  flushBatch();
  return out;
}

export const DirectChatMarkdown = memo(function DirectChatMarkdown({
  text,
  paths,
  onOpenFile,
}: {
  text: string;
  paths?: Map<string, number>;
  onOpenFile?: (path: string, offset: number) => void;
}) {
  if (text.trim() === "") return null;
  scanned = cells = 0;
  const blocks = parseBlocks(text, paths);
  return <div className="dc-md">{renderBlocks(blocks, onOpenFile)}</div>;
});
