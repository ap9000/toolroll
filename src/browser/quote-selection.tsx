import { useEffect, useState } from "react";
import { KButton } from "./ui/kit/index.js";

type Source = { path: string; old: number; next: number; text: string };

export function quoteLines(lines: Source[]): string | null {
  const first = lines[0];
  if (!first?.path || /[\r\n]/.test(first.path)) return null;
  const side = lines.some(line => !line.next) ? "old" : "next";
  const start = first[side];
  if (!start || lines.some((line, index) => line.path !== first.path || line[side] !== start + index)) return null;
  const body = lines.map(line => line.text).join("\n");
  let width = 3;
  for (const run of body.matchAll(/`+/g)) width = Math.max(width, run[0].length + 1);
  const fence = "`".repeat(width);
  const end = lines.length > 1 ? "-" + (start + lines.length - 1) : "";
  return `${first.path}:${start}${end}${side === "old" ? " (old)" : ""}\n${fence}\n${body}\n${fence}\n`;
}

// Direct Chat and Code show the saved patch as one pre. Read its coordinates only on selection.
function patchLines(pre: HTMLElement, range: Range) {
  const prefix = document.createRange();
  prefix.selectNodeContents(pre);
  prefix.setEnd(range.startContainer, range.startOffset);
  const start = prefix.toString().split("\n").length - 1;
  const end = start + range.toString().replace(/\n$/, "").split("\n").length;
  const lines = patchRows(pre.textContent ?? "", end).slice(start);
  return lines.every((row): row is Source => row !== null) ? quoteLines(lines) : null;
}

// Keep the raw patch's row offsets for both the selection and the comment gutter.
export function patchRows(text: string, end?: number): (Source | null)[] {
  let path = "", old = 0, next = 0;
  return text.split("\n", end).map(line => {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (line.startsWith("diff --git ")) { path = ""; old = next = 0; }
    else if (header) { old = Number(header[1]); next = Number(header[2]); }
    else if (!old && !next && /^(--- |\+\+\+ )/.test(line)) {
      const name = line.slice(4).split("\t", 1)[0]!;
      if (name !== "/dev/null") path = name.replace(/^"?[ab]\//, "").replace(/"$/, "");
    }
    else if ((old || next) && /^[+ -]/.test(line)) {
      const row = { path, text: line.slice(1), old: line.startsWith("+") ? 0 : old++, next: line.startsWith("-") ? 0 : next++ };
      return path ? row : null;
    }
    return null;
  });
}

function selectedQuote() {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
  const range = selection.getRangeAt(0);
  const source = range.startContainer.parentElement;
  const pre = source?.closest<HTMLElement>("pre[data-direct-chat-diff],pre[data-patch]");
  if (pre && pre.contains(range.endContainer)) return patchLines(pre, range);
  const block = source?.closest(".diff-lines,.agents-diff-lines");
  if (!block || !block.contains(range.endContainer)) return null;
  const live = block.closest<HTMLElement>("[data-live-diff-file]")?.dataset.liveDiffFile;
  const lines: Source[] = [];
  for (const row of block.querySelectorAll<HTMLElement>(".diff-line,.agents-diff-line")) {
    if (!range.intersectsNode(row)) continue;
    const gutter = row.querySelectorAll(".diff-gutter,.agents-diff-ln");
    const code = row.querySelector("code,.agents-diff-code");
    if (!code) return null;
    lines.push({ path: live ?? row.dataset.diffFile ?? "", old: Number(gutter[0]?.textContent),
      next: Number(gutter[1]?.textContent), text: (code.textContent ?? "").slice(code.firstElementChild?.textContent?.length ?? 0) });
  }
  return quoteLines(lines);
}

export function QuoteSelection({ reveal }: { reveal: () => void }) {
  const [quote, setQuote] = useState<string | null>(null);
  const [error, setError] = useState("");
  function insert(value: string) {
    const source = window.getSelection()?.anchorNode?.parentElement;
    const target = source?.closest("pre[data-direct-chat-diff]") ? "#direct-chat-reply"
      : source?.closest("#coding-changes") ? "#coding-prompt" : "#task-message";
    const field = document.querySelector<HTMLTextAreaElement>(target) ??
      (target === "#task-message" ? document.querySelector<HTMLTextAreaElement>("#lead-message") : null);
    if (!field || field.disabled) { setError("Open a message draft first."); return; }
    const result = (field.value ? field.value + "\n\n" : "") + value;
    if (field.maxLength > 0 && result.length > field.maxLength) { setError("Select fewer lines to fit the message."); return; }
    if (field.id === "task-message" || field.id === "lead-message") reveal();
    // Let the owning controlled field record the edit, including its undo and request identity.
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, result);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    window.getSelection()?.removeAllRanges();
    setQuote(null);
    requestAnimationFrame(() => { field.focus(); field.setSelectionRange(result.length, result.length); });
  }
  useEffect(() => {
    const refresh = () => { setError(""); setQuote(selectedQuote()); };
    const key = (e: KeyboardEvent) => {
      // ⌘' (Ctrl+' elsewhere), as Mail quotes. ⇧⌘Q is the Mac's Log Out and Ctrl+Shift+Q quits Chrome on Linux.
      if (e.isComposing || !(e.metaKey || e.ctrlKey) || e.altKey || e.key !== "'") return;
      const value = selectedQuote();
      if (value) { e.preventDefault(); insert(value); }
    };
    refresh();
    document.addEventListener("selectionchange", refresh);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("selectionchange", refresh); document.removeEventListener("keydown", key); };
  }, []);
  return quote ? <div className="fixed top-16 left-1/2 z-50 -translate-x-1/2 bg-background p-2 shadow-md" onMouseDown={e => e.preventDefault()}>
    <KButton label="Quote in message" onClick={() => insert(quote)} />
    {error && <p role="alert">{error}</p>}
  </div> : null;
}
