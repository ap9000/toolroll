import { useEffect, useRef } from "react";

/** Only the visible question owns these keys. Leave focused controls and overlays in charge. */
export function useQuestionKeys(pick: (index: number) => boolean, save: () => void, close: () => void) {
  const group = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      const root = group.current;
      if (!root || root.closest("[hidden],[inert]") || event.defaultPrevented || !event.isTrusted ||
        event.repeat || event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey ||
        event.metaKey || event.shiftKey || document.querySelector('dialog[open],[role=dialog]:not([hidden]),[role=menu]:not([hidden])')) return;
      const target = event.target;
      const radio = target instanceof HTMLInputElement && target.type === "radio" && root.contains(target);
      if (!radio && target instanceof Element && target.closest("input,textarea,select,[contenteditable],[role=textbox]")) return;
      if (event.key === "Escape") close();
      else if (/^[1-9]$/.test(event.key)) {
        const index = Number(event.key) - 1;
        if (!pick(index)) return;
        root.querySelectorAll<HTMLInputElement>('input[type="radio"]')[index]?.focus();
      } else if (event.key === "Enter") {
        if (radio ? !target.checked : target instanceof Element && target.closest("button,a,summary,[role=button]")) return;
        save();
      } else return;
      event.preventDefault();
    };
    window.addEventListener("keydown", handle);
    return () => window.removeEventListener("keydown", handle);
  });
  return group;
}
