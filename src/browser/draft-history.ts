import type { KeyboardEvent } from "react";

export type TextDraft = { text: string; undo?: string[]; redo?: string[] };

function bounded(values: unknown, max: number): string[] {
  if (!Array.isArray(values)) return [];
  let size = 0;
  const result: string[] = [];
  for (const value of values.slice(0, 40)) {
    if (typeof value !== "string" || value.length > max || (size += value.length) > 64000) break;
    result.push(value);
  }
  return result;
}

export function restoreHistory(saved: { undo?: unknown; redo?: unknown }, max: number) {
  const undo = bounded(saved.undo, max), redo = bounded(saved.redo, max);
  return { ...(undo.length && { undo }), ...(redo.length && { redo }) };
}

export function recordEdit(draft: TextDraft, text: string): TextDraft {
  return text === draft.text ? draft : { text, undo: bounded([draft.text, ...(draft.undo ?? [])], 64000), redo: [] };
}

export function stepHistory(draft: TextDraft, forward: boolean): TextDraft {
  const stack = forward ? draft.redo : draft.undo;
  if (!stack?.length) return draft;
  const back = bounded([draft.text, ...((forward ? draft.undo : draft.redo) ?? [])], 64000);
  return { text: stack[0]!, undo: forward ? back : stack.slice(1), redo: forward ? stack.slice(1) : back };
}

export function undoKey(event: KeyboardEvent<HTMLTextAreaElement>, draft: TextDraft, update: (next: TextDraft) => void) {
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || !(event.metaKey || event.ctrlKey)) return;
  const key = event.key.toLowerCase();
  if (key !== "z" && !(key === "y" && event.ctrlKey)) return;
  event.preventDefault();
  const next = stepHistory(draft, event.shiftKey || key === "y");
  if (next !== draft) update(next);
}
