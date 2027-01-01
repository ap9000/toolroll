import { useLayoutEffect, useRef, useState, type ChangeEvent, type KeyboardEvent, type RefObject } from "react";
import { planMarkdownEdit, type MarkdownEdit, type MarkdownKey } from "./markdown-composer-planner.js";

/** The draft controller owns every completed edit, including on browsers without insertText. */
export function useMarkdownComposer(
  ref: RefObject<HTMLTextAreaElement | null>, value: string, change: (text: string) => void,
  menuKey: ((event: KeyboardEvent<HTMLTextAreaElement>) => void) | undefined,
  enterSends: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean, send: () => void,
) {
  const composing = useRef(false);
  // Keep provisional conversions in the field, out of persisted drafts and undo stacks.
  const [marked, setMarked] = useState<string | null>(null);
  const applying = useRef(false);
  const pending = useRef<{ text: string; edit: MarkdownEdit } | null>(null);
  const [problem, setProblem] = useState("");
  function format(el: HTMLTextAreaElement, key: MarkdownKey) {
    if (el.disabled || el.readOnly || composing.current || applying.current || el.value !== value) return false;
    const edit = planMarkdownEdit(value, el.selectionStart, el.selectionEnd, key);
    if (!edit) return false;
    const text = value.slice(0, edit.from) + edit.insert + value.slice(edit.to);
    if (el.maxLength >= 0 && text.length > el.maxLength) {
      setProblem("Shorten the message to make room for formatting.");
      return true;
    }
    const direction = el.selectionDirection;
    applying.current = true;
    try {
      el.setSelectionRange(edit.from, edit.to);
      try { document.execCommand("insertText", false, edit.insert); } catch { /* Use the controlled edit below. */ }
      // React may already have restored the controlled value during the native input event.
      if (el.value === value) el.setRangeText(edit.insert, edit.from, edit.to);
      el.setSelectionRange(edit.start, edit.end, direction);
      pending.current = { text, edit };
      setProblem("");
      change(text);
    } finally { applying.current = false; }
    return true;
  }
  useLayoutEffect(() => {
    const el = ref.current;
    const next = pending.current;
    pending.current = null;
    if (!el) return;
    if (next && el.value === next.text && document.activeElement === el && !composing.current) {
      el.setSelectionRange(next.edit.start, next.edit.end, el.selectionDirection);
    }
    function beforeInput(event: InputEvent) {
      if (el && event.cancelable && !event.defaultPrevented && !event.isComposing &&
          (event.inputType === "insertLineBreak" || event.inputType === "insertParagraph") &&
          format(el, "newline")) event.preventDefault();
    }
    el.addEventListener("beforeinput", beforeInput);
    return () => el.removeEventListener("beforeinput", beforeInput);
  });
  return {
    problem,
    input: {
      value: marked ?? value,
      onCompositionStart() { composing.current = true; },
      onCompositionEnd() {
        composing.current = false;
        setMarked(null);
        const text = ref.current?.value;
        if (text !== undefined && text !== value) change(text);
      },
      onChange(event: ChangeEvent<HTMLTextAreaElement>) {
        if (applying.current) return;
        setProblem("");
        const text = event.currentTarget.value;
        if (composing.current) setMarked(text);
        else if (text !== value) change(text);
      },
      onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
        if (event.defaultPrevented || composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        menuKey?.(event);
        if (event.defaultPrevented || event.altKey) return;
        const el = event.currentTarget;
        const explicit = event.ctrlKey || event.metaKey;
        if (event.key === "Tab" && !explicit && format(el, event.shiftKey ? "outdent" : "indent")) event.preventDefault();
        if (event.key !== "Enter") return;
        if (!explicit && format(el, "newline")) { event.preventDefault(); return; }
        if (!event.shiftKey && (explicit || (el.selectionStart === el.selectionEnd && enterSends(event)))) {
          event.preventDefault();
          if (!event.repeat) send();
        }
      },
    },
  };
}
