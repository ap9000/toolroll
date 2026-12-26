import { createHash } from "node:crypto";
import { pageFence, type PageSectionRef, type SectionChange } from "./contracts/canvas-page.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
type Span = PageSectionRef & { start: number; content: number; end: number; checks: { offset: number; label: string }[] };

// The breaks pageParts sees with /^.*$/gm: an option it shows is always a section here too.
const BREAK = /\r\n|[\n\r\u2028\u2029]/g, LINES = /(.*)(?:\r\n|[\n\r\u2028\u2029]|$)/g;

/** Each ATX heading owns the text up to the next heading, including blank lines.
 * Keep original string offsets so slicing never normalizes CRLF or Unicode. */
export function pageSections(body: string) {
  const spans: Span[] = [];
  const parents: { level: number; title: string; id: string }[] = [];
  let fence = "", current: Span | undefined;
  for (const line of body.matchAll(LINES)) {
    const start = line.index, text = line[1]!;
    const marker = pageFence(text, fence);
    if (marker) { fence = fence ? "" : marker; continue; }
    if (fence) continue;
    const heading = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/.exec(text);
    if (heading) {
      const level = heading[1]!.length;
      while (parents.length && parents.at(-1)!.level >= level) parents.pop();
      const title = (heading[2] ?? "").trim();
      const closing = /[ \t]#+$/.exec(title);
      const name = closing ? title.slice(0, closing.index).trimEnd() : title;
      const sectionId = hash(JSON.stringify([parents.at(-1)?.id, name]));
      parents.push({ level, title: name, id: sectionId });
      const path = parents.map(h => h.title);
      if (current) current.end = start;
      current = { sectionId, path, sectionDigest: "", start, content: start + line[0].length, end: body.length, checks: [] };
      spans.push(current);
    } else if (current) {
      const check = /^(\s*(?:[-+*]|\d+[.)])[ \t]+\[)[ xX]\][ \t]+(.+)$/.exec(text);
      if (check) current.checks.push({ offset: start + check[1]!.length, label: check[2]! });
    }
  }
  for (const part of spans) part.sectionDigest = hash(body.slice(part.start, part.end));
  return spans;
}

export function uniqueSection(body: string, id: string) {
  const matches = pageSections(body).filter(s => s.sectionId === id);
  return matches.length === 1 ? matches[0] : undefined;
}

export function changeSection(body: string, edit: SectionChange) {
  const span = uniqueSection(body, edit.sectionId);
  if (!span || span.sectionDigest !== edit.sectionDigest) return null;
  const { start, content, end } = span;
  const old = body.slice(content, end);
  const newline = body.slice(start, end).includes("\r\n") ? "\r\n" : "\n";
  let value = edit.value.replace(BREAK, newline);
  if (edit.operation === "toggle") {
    const matches = span.checks.filter(c => c.label === value);
    if (matches.length !== 1) return null;
    const index = matches[0]!.offset - content;
    value = old.slice(0, index) + (old[index] === " " ? "x" : " ") + old.slice(index + 1);
  } else {
    if (edit.operation === "append") value = old + (old && !old.endsWith("\n") ? newline : "") + value;
    if (!body.slice(start, content).endsWith("\n") && value) value = newline + value;
    if (end < body.length && value && !value.endsWith("\n")) value += newline;
  }
  const next = body.slice(0, content) + value + body.slice(end);
  // No injected boundary or open fence may move the rest of the Page into this section.
  const after = uniqueSection(next, edit.sectionId);
  if (!after || after.start !== start || next.length - after.end !== body.length - end) return null;
  return next;
}
