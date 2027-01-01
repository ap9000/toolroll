import { useLayoutEffect, useRef, useState, type ChangeEvent, type ClipboardEvent, type SyntheticEvent, type KeyboardEvent, type RefObject } from "react";
import { useComposerPicker, type PickerContext } from "./composer-pickers.js";
import { plainLines } from "../secret-shapes.js";
import { mayHoldSecret } from "./kept-text.js";
import { planMarkdownEdit, planMarkdownPaste, type MarkdownEdit, type MarkdownKey } from "./markdown-composer-planner.js";

/** The draft controller owns every completed edit, including on browsers without insertText. */
export function useMarkdownComposer(
  ref: RefObject<HTMLTextAreaElement | null>, value: string, change: (text: string) => void,
  menuKey: ((event: KeyboardEvent<HTMLTextAreaElement>) => void) | undefined,
  enterSends: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean, send: () => void,
  context?: PickerContext, attachSnippet?: (text: string) => void,
) {
  const composing = useRef(false);
  // Keep provisional conversions in the field, out of persisted drafts and undo stacks.
  const [marked, setMarked] = useState<string | null>(null);
  const applying = useRef(false);
  const pending = useRef<{ text: string; edit: MarkdownEdit } | null>(null);
  const [problem, setProblem] = useState("");
  const [snippet, setSnippet] = useState<string | null>(null);
  const picker = useComposerPicker(ref, value, context, apply);
  function apply(el: HTMLTextAreaElement, edit: MarkdownEdit) {
    if (el.disabled || el.readOnly || composing.current || applying.current || el.value !== value) return false;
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
  function format(el: HTMLTextAreaElement, key: MarkdownKey) {
    const edit = planMarkdownEdit(value, el.selectionStart, el.selectionEnd, key);
    return !!edit && apply(el, edit);
  }
  // Mixed clipboards can also attach images unless the paste was refused.
  function paste(event: ClipboardEvent<HTMLTextAreaElement>): boolean {
    const el = event.currentTarget;
    if (event.defaultPrevented || !event.clipboardData || el.disabled || el.readOnly || composing.current || el.value !== value) return false;
    const raw = event.clipboardData.getData("text/plain");
    if (!raw) return true;
    const start = el.selectionStart, end = el.selectionEnd;
    const plain = plainLines(raw);
    const next = value.slice(0, start) + plain + value.slice(end);
    const plan = planMarkdownPaste(value, start, end, raw);
    // Check both the clipboard and the resulting message before any automatic upload or rewriting.
    if (mayHoldSecret(raw) || mayHoldSecret(next)) {
      event.preventDefault();
      setProblem("This paste may contain a secret. Remove it before pasting.");
      return false;
    }
    if (plan === "snippet" && attachSnippet) {
      event.preventDefault();
      setProblem("");
      attachSnippet(raw);
    } else if (el.maxLength >= 0 && next.length > el.maxLength) {
      event.preventDefault();
      setProblem("This paste is too long. Shorten it and try again.");
      return false;
    } else if (plan) {
      event.preventDefault();
      if (plan === "snippet") {
        const caret = start + plain.length;
        setSnippet(plain);
        apply(el, { from: start, to: end, insert: plain, start: caret, end: caret });
      } else apply(el, plan);
    }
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
    problem, menu: picker.menu, snippet: snippet && value.includes(snippet) ? snippet : null,
    input: {
      ...picker.aria,
      value: marked ?? value,
      onPaste: paste,
      onBlur: picker.close,
      onSelect(event: SyntheticEvent<HTMLTextAreaElement>) {
        if (!composing.current && !applying.current) picker.track(event.currentTarget);
      },
      onCompositionStart() { picker.close(); composing.current = true; },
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
        else if (text !== value) { picker.track(event.currentTarget, true); change(text); }
      },
      onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
        if (event.defaultPrevented || composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        picker.key(event);
        if (!event.defaultPrevented) menuKey?.(event);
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
