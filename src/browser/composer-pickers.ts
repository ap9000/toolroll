import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import type { LeadPin } from "../team-contract.js";
import { inMarkdownCode, type MarkdownEdit } from "./markdown-composer-planner.js";
import { useLeadPins } from "./lead-pins.js";

export type PickerContext = {
  csrf: string;
  commands: readonly { command: string; hint: string; text: string }[];
  references: () => { tasks: { id: string; title: string }[]; files: string[] };
};
type Option = { label: string; text: string; hint?: string | undefined; pin?: LeadPin };

function trigger(text: string, at: number) {
  if (at < 0 || at > text.length || /[^\s.,!?;:)]/.test(text.charAt(at))) return null;
  const match = /(?:^|\s)([@#/])([^\s`@#]*)$/.exec(text.slice(0, at));
  if (!match || inMarkdownCode(text, at)) return null;
  const query = match[2]!, from = at - query.length - 1;
  if (match[1] === "/" && (from !== 0 || query.includes("/"))) return null;
  return { from, kind: match[1], query: query.toLowerCase() };
}

// Only suggest names already visible in this conversation. A reference is text, never a file read or a grant.
export function chatFiles(messages: readonly { text: string }[]) {
  const files: string[] = [];
  for (const message of messages.slice(-40).reverse()) {
    for (const match of message.text.matchAll(/(?:^|[\s`(])((?:[\w.-]+\/)*[\w-]+(?:\.[\w-]+)+)(?=$|[\s`),:])/g)) {
      files.push(match[1]!);
    }
  }
  return files;
}

export function useComposerPicker(ref: RefObject<HTMLTextAreaElement | null>, value: string, context: PickerContext | undefined,
  apply: (el: HTMLTextAreaElement, edit: MarkdownEdit) => boolean) {
  const id = useId();
  const [at, setAt] = useState(-1);
  const lastCaret = useRef(-1);
  const [index, setIndex] = useState(0);
  const active = context && trigger(value, at);
  const { pins, loading, error } = useLeadPins(context?.csrf ?? "", active?.kind === "@");
  const close = () => setAt(-1);
  function track(el: HTMLTextAreaElement, edited = false) {
    if (!context) return;
    const next = el.selectionStart === el.selectionEnd ? el.selectionStart : -1;
    // React can fire select on keyup even after Escape or an intercepted arrow.
    if (!edited && next === lastCaret.current) return;
    lastCaret.current = next;
    setIndex(0);
    setAt(next);
  }
  let items: Option[] = [];
  let notice = "";
  if (active && context) {
    const { query, kind } = active;
    if (kind === "/") {
      items = context.commands.filter(row => row.command.startsWith(query)).map(row => ({ ...row, label: "/" + row.command }));
    } else {
      if (kind === "@") {
        items = (pins ?? []).map(pin => ({ label: "@" + pin.name, text: "@" + pin.name, hint: pin.status === "paused" ? "Paused" : pin.domain_summary, pin }));
        notice = error || (loading ? "Loading Leads…" : "No pinned Leads");
      } else {
        const { tasks, files } = context.references();
        for (const file of new Set(files)) {
          // A filename can contain backticks. Use a longer Markdown code delimiter.
          const ticks = "`".repeat(1 + Math.max(0, ...(file.match(/`+/g) ?? []).map(run => run.length)));
          const path = file.startsWith("`") || file.endsWith("`") ? " " + file + " " : file;
          items.push({ label: file, text: ticks + path + ticks });
        }
        for (const [task, title] of new Map(tasks.map(row => [row.id, row.title]))) {
          items.push({ label: "#" + task, hint: title, text: "/t/" + encodeURIComponent(task) });
        }
        notice = "No files or tasks in this chat";
      }
      items = items.filter(row => (row.label + " " + (row.hint ?? "")).toLowerCase().includes(query));
      if (query && (kind !== "@" || (!error && !loading))) notice = "";
    }
  }
  items = items.slice(0, 30);
  const current = Math.min(index, items.length - 1);
  const selected = current < 0 ? undefined : id + "-" + current;
  useLayoutEffect(() => {
    if (selected) document.getElementById(selected)?.scrollIntoView({ block: "nearest" });
  }, [selected]);
  function choose(row: Option) {
    const el = ref.current;
    close();
    if (!active || !el || el.selectionStart !== at || el.selectionEnd !== at || el.value !== value) return;
    const insert = row.text + (active.kind !== "/" && at === value.length ? " " : "");
    const caret = active.from + insert.length;
    lastCaret.current = caret;
    el.focus();
    apply(el, { from: active.from, to: at, insert, start: caret, end: caret });
  }
  const open = !!(items.length || notice);
  function key(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!open || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return;
    if (event.key === "Escape") close();
    else if (!items.length) {
      if (event.key === "Enter") event.preventDefault();
      return;
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      setIndex((current + (event.key === "ArrowUp" ? -1 : 1) + items.length) % items.length);
    } else if (event.key === "Enter" || event.key === "Tab") {
      if (!event.repeat) choose(items[current]!);
    } else return;
    event.preventDefault();
  }
  return {
    track, close, key,
    menu: open ? { id, items, notice, selected, choose, label: active?.kind === "@" ? "Mention a Lead" : active?.kind === "#" ? "Files and tasks" : "Commands" } : null,
    aria: open ? { role: "combobox", "aria-expanded": true, "aria-controls": id, "aria-activedescendant": selected, "aria-autocomplete": "list" as const } : {},
  };
}
