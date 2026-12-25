import { MAX_PAGE_BYTES, pageFence, type PageBlocks, type PageBlocksRequest } from "./canvas-page.js";

/** Scan prose once, keeping escaped text, code and existing links inert.
 * Keep the original line so a reader need never rewrite the Markdown. */
export function* pageReferences(text: string) {
  let fence = "", ticks = 0, brackets = 0, destination = 0;
  for (const [line, raw] of text.split(/\r\n?|\n/).entries()) {
    const marker = pageFence(raw, fence);
    if (fence) {
      if (marker) fence = "";
      continue;
    }
    const trimmed = raw.trim();
    if (marker || !trimmed) {
      fence = marker; ticks = brackets = destination = 0; continue;
    }
    if (/^(?: {4}| {0,3}\t)/.test(raw)) continue;
    for (const match of raw.matchAll(/\\.|\x60+|\[\[([^[\]\r\n]{1,200})\]\]|\]\(|[[\]()]/g)) {
      const token = match[0];
      if (token.startsWith("`")) {
        if (!ticks) ticks = token.length;
        else if (ticks === token.length) ticks = 0;
      } else if (!ticks) {
        if (destination) {
          if (token === "(") destination++;
          if (token === ")") destination--;
        } else if (token === "[") brackets++;
        else if (token.startsWith("]")) {
          if (brackets) brackets--;
          if (token === "](") destination++;
        } else if (!brackets && match[1] && !["(", "["].includes(raw[match.index! + token.length] ?? "")) {
          yield { line, content: match[1], standalone: trimmed === token };
        }
      }
    }
  }
}

/** Both option orders are valid. The default board is global, and only an explicit list refreshes. */
export function roadmapEmbed(target: string) {
  const text = target.trim();
  if (!text.startsWith("roadmap:")) return null;
  let board: string | undefined, view: string | undefined;
  const options = text.slice("roadmap:".length).trim();
  for (const option of options ? options.split(/\s+/) : []) {
    if (board === undefined && /^board=(?:proj:[a-f0-9]{16}|[a-z0-9][a-z0-9_-]{0,79})$/.test(option)) board = option.slice(6);
    else if (view === undefined && /^view=(?:board|list)$/.test(option)) view = option.slice(5);
    else return null;
  }
  return { kind: "roadmap-embed" as const, board: board ?? "global", view: view ?? "board" };
}

export type Block = { line: number; limit: number } & ({ source: "tasks" | "pr-ci" | "memory" } | { source: "spend"; period: "month" } | { source: "roadmap"; board: string });

/** One complete reference per line. Indexes count only recognized blocks.
 * Shared examples for native parsers live in test/fixtures/page-blocks.json. */
export function parsePageBlocks(body: string, dashboard = true) {
  const blocks: Block[] = [];
  if (body.length > MAX_PAGE_BYTES || new TextEncoder().encode(body).length > MAX_PAGE_BYTES) return { blocks, truncated: true };
  for (const { line, content, standalone } of pageReferences(body)) {
    if (!standalone) continue;
    const live = /^live:(tasks|pr-ci|memory|spend period=month) limit=([1-9]|1[0-9]|20)$/.exec(content);
    const roadmap = roadmapEmbed(content);
    if (live ? !dashboard && live[1] !== "tasks" : roadmap?.view !== "list") continue;
    if (blocks.length === 6) return { blocks, truncated: true };
    if (!live) blocks.push({ line, source: "roadmap", board: roadmap!.board, limit: 20 });
    else {
      const limit = Number(live[2]);
      const source = live[1];
      if (source === "tasks" || source === "pr-ci" || source === "memory") blocks.push({ line, source, limit });
      else blocks.push({ line, source: "spend", period: "month", limit });
    }
  }
  return { blocks, truncated: false };
}

/** Row links are only meaningful for this exact saved document and ordered selection. */
export function checkedBlocks(reply: unknown, request: PageBlocksRequest, parsed: Block[]) {
  const value = reply as PageBlocks;
  const indexes = request.blocks.replace(/^dashboard:/, "").split(",").map(Number);
  if (!value || typeof value.truncated !== "boolean" || value.project !== request.project || value.slug !== request.slug || value.digest !== request.digest ||
      value.requested !== request.blocks || typeof value.readAt !== "string" || new Date(value.readAt).toISOString() !== value.readAt ||
      !Array.isArray(value.blocks) || value.blocks.length !== indexes.length) throw Error();
  for (const [i, block] of value.blocks.entries()) {
    const expected = parsed[indexes[i]!]!;
    if (block.index !== indexes[i] || block.source !== expected.source || block.line !== expected.line ||
        !["ok", "unavailable"].includes(block.state) || typeof block.truncated !== "boolean" ||
        !Array.isArray(block.rows) || block.rows.length > expected.limit ||
        (block.restricted !== undefined && (block.restricted !== true || block.source !== "spend" || block.rows.length || block.truncated)) ||
        block.rows.some(row => typeof row.title !== "string" || typeof row.status !== "string" ||
          typeof row.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(row.id))) throw Error();
  }
  return value;
}
