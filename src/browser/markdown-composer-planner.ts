/** Plain LF text, UTF-16 offsets. One replacement is one edit in the owning draft. */
export type MarkdownKey = "newline" | "indent" | "outdent";
export type MarkdownEdit = { from: number; to: number; insert: string; start: number; end: number };

const spaces = (line: string) => /^[ \t]*/.exec(line)![0];
const cut = (indent: string) => indent.startsWith("  ") ? 2 : Math.min(indent.length, 1);
const isBreak = (line: string) => /^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line);
function item(line: string) {
  if (isBreak(line)) return null;
  const m = /^([ \t]*)([-+*]|([0-9]{1,9})([.)]))[ \t]+(\[[ xX]\][ \t]+)?/.exec(line);
  return m && { prefix: m[0], indent: m[1]!, marker: m[2]!, digits: m[3], delimiter: m[4], task: !!m[5] };
}
type Item = NonNullable<ReturnType<typeof item>>;

function fenceAt(lines: string[]) {
  let fence = "", opened = false, closed = false;
  for (const line of lines) {
    opened = closed = false;
    const m = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (!m) continue;
    const run = m[1]!, info = m[2]!;
    if (!fence && !(run[0] === "`" && info.includes("`"))) {
      fence = run;
      opened = true;
    } else if (fence && run.startsWith(fence) && !info.trim()) {
      fence = "";
      closed = true;
    }
  }
  return { fence, opened, closed };
}

function continuation(list: Item, following: string[]) {
  const { indent, digits, delimiter } = list;
  let number = Number(digits), shift = 0, consumed = 0;
  const next = () => String(++number).padStart(digits!.length, "0");
  const marker = digits ? next() + delimiter : list.marker;
  if (number > 999_999_999) return null;
  const prefix = indent + marker + " " + (list.task ? "[ ] " : "");
  const rows: string[] = [];
  // Only the uninterrupted run of ordered siblings belongs to this edit.
  if (digits) for (const row of following) {
    if (!row.trim()) break;
    const extra = spaces(row).length - indent.length;
    if (extra > 0) {
      rows.push(" ".repeat(Math.max(0, shift)) + row.slice(Math.min(extra, Math.max(0, -shift))));
    } else {
      const sibling = item(row);
      if (!sibling?.digits || sibling.indent !== indent || sibling.delimiter !== delimiter) break;
      const n = next();
      if (number > 999_999_999) return null;
      shift = n.length - sibling.digits.length;
      rows.push(indent + n + row.slice(indent.length + sibling.digits.length));
    }
    consumed += 1 + row.length;
  }
  return { prefix, consumed, suffix: rows.length ? "\n" + rows.join("\n") : "" };
}

function validSelection(text: string, start: number, end: number) {
  return Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start <= end && end <= text.length &&
    ![start, end].some(at => /[\uD800-\uDBFF]/.test(text.charAt(at - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(at)));
}

export const LONG_PASTE_MAX_LINES = 12;
export const LONG_PASTE_MAX_CHARS = 1_500;

export function countPasteLines(text: string): number {
  return text ? text.split(/\r\n?|\n/).length : 0;
}

export function shouldConvertPasteToChip(text: string): boolean {
  return text.length > LONG_PASTE_MAX_CHARS || countPasteLines(text) > LONG_PASTE_MAX_LINES;
}

/** Keep paste and completions literal in fences and backtick spans. */
export function inMarkdownCode(text: string, at: number) {
  const before = text.slice(0, at);
  const { fence, closed } = fenceAt(before.split("\n"));
  if (fence || closed) return true;
  let width = 0;
  for (const [run] of before.slice(before.lastIndexOf("\n") + 1).matchAll(/\\.|`+/g)) {
    if (run[0] === "`") width = !width ? run.length : width === run.length ? 0 : width;
  }
  return !!width;
}

/** null leaves the platform's normal paste (and undo) alone. */
export function planMarkdownPaste(text: string, start: number, end: number, pasted: string, isComposing = false): MarkdownEdit | "snippet" | null {
  if (isComposing || !validSelection(text, start, end) || inMarkdownCode(text, start)) return null;
  if (shouldConvertPasteToChip(pasted)) return "snippet";
  const label = text.slice(start, end);
  if (!label.trim() || label.includes("\n") || /^[a-z][a-z0-9+.-]*:\/\//i.test(label.trim()) ||
      !/^https?:\/\/[^/\s?#]/i.test(pasted) || /[\s\u0000-\u001f\u007f"<>\\]/.test(pasted)) return null;
  try {
    const url = new URL(pasted);
    if (!url.hostname || url.username || url.password) return null;
  } catch { return null; }
  const destination = pasted.replaceAll("(", "%28").replaceAll(")", "%29");
  const insert = "[" + label.replace(/[\\[\]]/g, "\\$&") + "](" + destination + ")";
  const caret = start + insert.length;
  return { from: start, to: end, insert, start: caret, end: caret };
}

export function planMarkdownEdit(text: string, start: number, end: number, key: MarkdownKey, isComposing = false): MarkdownEdit | null {
  if (isComposing || !validSelection(text, start, end)) return null;
  const from = text.slice(0, start).lastIndexOf("\n") + 1;
  const to = text.indexOf("\n", start);
  const lineEnd = to < 0 ? text.length : to;
  const line = text.slice(from, lineEnd), indent = spaces(line);
  const lines = text.slice(0, lineEnd).split("\n");
  const { fence, opened, closed } = fenceAt(lines);
  const list = item(line);
  const edit = (a: number, b: number, insert: string, caret = a + insert.length): MarkdownEdit =>
    ({ from: a, to: b, insert, start: caret, end: caret });

  if (key !== "newline") {
    if (opened || closed || (!fence && !list)) return null;
    const last = text.indexOf("\n", Math.max(start, end - 1));
    const until = last < 0 ? text.length : last;
    let pos = from, a = start, b = end;
    const rows = text.slice(from, until).split("\n").map(row => {
      const delta = key === "indent" ? 2 : -cut(spaces(row));
      if (start >= pos) a += Math.max(delta, pos - start);
      if (end >= pos) b += Math.max(delta, pos - end);
      pos += row.length + 1;
      return delta > 0 ? "  " + row : row.slice(-delta);
    });
    const insert = rows.join("\n");
    return insert === text.slice(from, until) ? null : { from, to: until, insert, start: a, end: b };
  }

  const plain = () => edit(start, end, "\n");
  if (fence) {
    const nl = "\n" + indent.slice(0, start - from);
    return edit(start, end, opened && start === text.length ? nl + nl + fence : nl, start + nl.length);
  }
  if (closed || isBreak(line)) return plain();
  if (!list) return null;
  if (start < from + list.prefix.length || end > lineEnd) return plain();

  let base = list, replace = start, separator = "\n";
  if (line === list.prefix) {
    if (!indent) return edit(from, end, "");
    let parent: Item | null = null;
    for (let i = lines.length - 2; i >= 0; i--) {
      const row = lines[i]!;
      if (spaces(row).length < indent.length) { parent = item(row); break; }
    }
    if (!parent) return edit(from, from + cut(indent), "", start - cut(indent));
    base = parent;
    replace = from;
    separator = "";
  }
  const next = continuation(base, text.slice(lineEnd).split("\n").slice(1));
  if (!next) return plain();
  const add = separator + next.prefix;
  return next.consumed
    ? edit(replace, lineEnd + next.consumed, add + text.slice(end, lineEnd) + next.suffix, replace + add.length)
    : edit(replace, end, add);
}
