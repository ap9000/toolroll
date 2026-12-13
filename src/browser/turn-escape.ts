import { keyed } from "./mutation-key.js";
import { useEffect } from "react";

export function bareEscape(key: Pick<KeyboardEvent, "key" | "isComposing" | "keyCode" | "repeat" | "ctrlKey" | "shiftKey" | "altKey" | "metaKey" | "defaultPrevented">) {
  return key.key === "Escape" && !key.defaultPrevented && !key.repeat && !key.isComposing && key.keyCode !== 229
    && !(key.ctrlKey || key.shiftKey || key.altKey || key.metaKey);
}

// Remember overlays before their own handler can dismiss them. Give the focused control first refusal.
export function useTurnEscape(active: boolean, stop: () => void) {
  useEffect(() => {
    if (!active) return;
    let candidate: KeyboardEvent | null = null;
    const capture = (key: KeyboardEvent) => {
      candidate = null;
      if (!bareEscape(key) || (key.target instanceof Element && key.target.closest("select,.xterm,[role=combobox]"))) return;
      if (document.querySelector('dialog[open],[role=dialog],[role=menu],[role=listbox],[aria-expanded=true][aria-haspopup],[data-state=open]')) return;
      if (CSS.supports("selector(:popover-open)") && document.querySelector(":popover-open")) return;
      candidate = key;
    };
    const bubble = (key: KeyboardEvent) => {
      if (key === candidate && !key.defaultPrevented) { key.preventDefault(); stop(); }
    };
    window.addEventListener("keydown", capture, true);
    window.addEventListener("keydown", bubble);
    return () => {
      window.removeEventListener("keydown", capture, true);
      window.removeEventListener("keydown", bubble);
    };
  }, [active, stop]);
}

export async function stopLeadTurn(csrf: string, turn: number) {
  try {
    const response = await fetch("/chat/mate/stop", { method: "POST", credentials: "same-origin", redirect: "manual", headers: keyed({}),
      body: new URLSearchParams({ csrf, turn: String(turn), return: window.location.pathname + window.location.search }) });
    return response.type === "opaqueredirect" || response.ok ? "idle" : "It didn't stop. Try again.";
  } catch {
    return "It didn't stop. Check your connection and try again.";
  }
}
