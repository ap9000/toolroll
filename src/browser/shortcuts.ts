/**
 * The console's keyboard shortcuts in the workspace (keymap-global.ts, one table with the terminal UI):
 * - Global: n / c new task, a focuses Approve or presses Accept, b/r/p press Send back, Retry, Plan, / search,
 *   g h / g t Work, g r Roadmap, ? shortcuts list, and j/k row navigation.
 * - Roadmap shortcuts are registered lazily by the Roadmap chunk (`registerRoadmapShortcuts`) so non-Roadmap
 *   pages never bundle Roadmap's shortcut table or dispatch code.
 *
 * Never fires inside editable fields, during IME composition, with unbound modifiers, or while a dialog is open.
 * Installed once per document (app.tsx), on the document.
 */
import { useEffect, useRef } from "react";
import { bindingKey, changedKeys, effectiveKeys, readBindings, shortcutsHref, storageKey } from "./bindings.js";
import { openOverlay } from "./ui/kit/behavior.js";
import type { Shortcut } from "../keymap-global.js";
import { OPEN_SEARCH_EVENT } from "./shell.js";

type Act = Shortcut["web"];

export type ShortcutDelegate = {
  handleKey(event: KeyboardEvent, ctx: { single: ReadonlyMap<string, Act>; afterG: ReadonlyMap<string, Act>; inEditable: boolean; inDialog: boolean; helpOpen: () => boolean; toggleHelp: () => void; runGlobal: (act: Act) => boolean }): boolean;
  clearPending(): void;
  helpRows(bindings: readonly Shortcut[], installed: boolean): { title: string; rows: readonly (readonly [keys: readonly string[], says: string, joiner: string])[] };
};

let roadmapDelegate: ShortcutDelegate | null = null;
/** Register the Roadmap shortcut handler from the lazy Roadmap chunk. */
export function registerRoadmapShortcuts(delegate: ShortcutDelegate): void {
  roadmapDelegate = delegate;
}

const isRoadmapPath = (): boolean => window.location.pathname === "/roadmap" || window.location.pathname.startsWith("/roadmap/");

/** A control a person could press right now: drawn, shown, and not disabled. */
function pressable(el: Element): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if ((el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true") return false;
  if (el.closest("[hidden],[inert]") !== null) return false;
  return el.getClientRects().length > 0;
}

/** An approval needs a real press. Focus its button and leave activation to the person. */
function press(selectors: readonly string[]): boolean {
  for (const selector of selectors) {
    for (const el of Array.from(document.querySelectorAll(selector))) {
      if (!pressable(el)) continue;
      if (el.hasAttribute("data-ink-approve")) { el.focus(); return true; }
      const form = el instanceof HTMLButtonElement ? el.form : null;
      if (form !== null && (el as HTMLButtonElement).type === "submit" && !form.checkValidity()) { form.reportValidity(); return true; }
      el.click();
      return true;
    }
  }
  return false;
}

/** The shortcuts list: display-only, focus moves in on open and back out on close. */
function helpOverlay(forRoadmap: boolean, bindings: Shortcut[], installed: boolean): HTMLElement {
  const box = document.createElement("div");
  box.className = "kbd-help";
  box.hidden = true;
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", "keyboard shortcuts");
  box.tabIndex = -1;
  const heading = document.createElement("h2");
  const table = document.createElement("table");
  const row = (keys: readonly string[], says: string, joiner: string) => {
    const tr = table.insertRow();
    const left = tr.insertCell(), right = tr.insertCell();
    keys.forEach((key, at) => {
      if (at > 0) left.append(joiner);
      const kbd = document.createElement("kbd");
      kbd.textContent = key;
      left.append(kbd);
    });
    right.textContent = says;
  };
  if (forRoadmap && roadmapDelegate !== null) {
    const spec = roadmapDelegate.helpRows(bindings, installed);
    heading.textContent = spec.title;
    for (const [keys, says, joiner] of spec.rows) row(keys, says, joiner);
  } else {
    heading.textContent = "Keyboard shortcuts";
    for (const one of bindings) {
      const command = one.command && (installed || one.command === "/");
      row(command ? ["⌘" + one.command, one.keys] : one.keys.split(" "), one.says, command ? " / " : " then ");
    }
    row(["1–9", "Enter"], "Choose and save an answer", " then ");
    row(["j", "k"], "move through the rows on this page", " / ");
    row(["Escape"], "close this", "");
  }
  const edit = document.createElement("a");
  edit.href = shortcutsHref;
  edit.textContent = "Edit shortcuts";
  edit.className = "k-link";
  const close = document.createElement("button");
  close.className = "k-btn k-btn-ghost";
  close.dataset.kClose = "";
  close.textContent = "Close";
  box.append(heading, table, edit, close);
  return box;
}

export function installShortcuts(user = ""): () => void {
  const stop = new AbortController();
  const single = new Map<string, Act>();
  const afterG = new Map<string, Act>();
  const installed = window.matchMedia?.("(display-mode: standalone)").matches === true;
  let bindings: Shortcut[] = [];
  const reload = () => {
    const overrides = readBindings(user);
    single.clear();
    afterG.clear();
    bindings = effectiveKeys(overrides);
    for (const one of bindings) {
      if (one.keys.startsWith("g ")) afterG.set(one.keys.slice(2), one.web);
      else single.set(one.keys, one.web);
      if (one.command) single.set("⌘" + one.command, one.web);
    }
  };
  reload();
  window.addEventListener(changedKeys, reload, { signal: stop.signal });
  window.addEventListener("storage", e => { if (!e.key || e.key === storageKey(user)) reload(); }, { signal: stop.signal });

  let closeHelp: (() => void) | null = null;
  let pendingG = false;
  let pendingTimer: number | null = null;
  const clearPending = () => {
    pendingG = false;
    if (pendingTimer !== null) { window.clearTimeout(pendingTimer); pendingTimer = null; }
    roadmapDelegate?.clearPending();
  };
  const setPendingG = () => {
    clearPending();
    pendingG = true;
    pendingTimer = window.setTimeout(clearPending, 800);
  };

  const helpOpen = () => closeHelp !== null;
  const toggleHelp = () => {
    if (closeHelp) { closeHelp(); return; }
    const box = helpOverlay(isRoadmapPath(), bindings, installed);
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeHelp = openOverlay(box, trigger, { onClose: () => { box.remove(); closeHelp = null; } });
  };

  const run = (act: Act): boolean => {
    if (act.kind === "go") { window.location.assign(act.href); return true; }
    if (act.kind === "press") return press(act.selectors);
    if (act.kind === "search") { window.dispatchEvent(new CustomEvent(OPEN_SEARCH_EVENT, { detail: document.activeElement })); return true; }
    if (act.kind === "panel") {
      const panel = act.panel;
      if (panel === "back" || panel === "forward") {
        if (document.querySelector(".so-card-deck,[data-decide-deck]")) return false;
        window.history[panel]();
      } else if (panel === "drawer") {
        window.dispatchEvent(new Event("so:terminals"));
      } else if (panel === "terminal") {
        if (!press(["[data-open-terminal]"])) window.location.assign("/term");
      } else {
        if (panel === "inspector" && press(["[data-open-details]", ".so-phone-work-button"])) return true;
        const shell = document.querySelector(".so-workspace");
        if (!shell?.querySelector(panel === "sidebar" ? ".so-rail" : "[data-workspace-detail]")) return false;
        shell.toggleAttribute("data-hide-" + panel);
      }
      return true;
    }
    if (act.kind === "help") { toggleHelp(); return true; }
    return false;
  };

  // j/k: a roving focus over the page's rows on non-Roadmap pages.
  const rove = (delta: number, event: KeyboardEvent) => {
    const set = Array.from(document.querySelectorAll<HTMLElement>("a.row, a.lane-card, a.k-row-t")).filter(pressable);
    if (set.length === 0) return;
    const current = document.activeElement;
    const at = current instanceof HTMLElement ? set.indexOf(current) : -1;
    if (current !== null && current !== document.body && current !== document.documentElement && at === -1) return;
    const next = at === -1 ? (delta > 0 ? 0 : set.length - 1) : Math.max(0, Math.min(set.length - 1, at + delta));
    if (next === at) return;
    set[next]!.focus();
    event.preventDefault();
  };

  document.addEventListener("keydown", event => {
    if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) { clearPending(); return; }
    const target = event.target instanceof Element ? event.target : null;
    const tag = target?.tagName.toLowerCase() ?? "";
    const inEditable = tag === "input" || tag === "textarea" || tag === "select"
      || (target instanceof HTMLElement && target.isContentEditable)
      || target?.closest("[role=textbox],[contenteditable]:not([contenteditable=false]),.xterm") != null;
    const inDialog = target?.closest("[role=dialog]:not(.kbd-help),[role=menu],dialog") != null ||
      document.querySelector('[aria-modal=true]:not(.kbd-help):not([hidden]),dialog[open]') !== null;
    const key = bindingKey(event, installed);
    if (key === "⌘/" && helpOpen()) { event.preventDefault(); toggleHelp(); return; }
    if (inEditable || inDialog || key === null) clearPending();
    if (!inDialog && !inEditable && !helpOpen() && !event.repeat && key?.startsWith("⌘") &&
      !(isRoadmapPath() && (key === "⌘B" || key === "⌘I"))) {
      const act = single.get(key);
      if (act && run(act)) { clearPending(); event.preventDefault(); return; }
    }

    // Option+Shift chords (Roadmap's clear-filters) have no binding key; the Roadmap's own allow-list decides them.
    if (key === null && !(isRoadmapPath() && event.altKey && event.shiftKey && !event.metaKey && !event.ctrlKey)) return;
    if (isRoadmapPath()) {
      if (roadmapDelegate !== null) roadmapDelegate.handleKey(event, { single, afterG, inEditable, inDialog, helpOpen, toggleHelp, runGlobal: run });
      return;
    }

    if (event.metaKey || event.ctrlKey || inEditable || inDialog) return;

    if (event.key === "Escape") {
      clearPending();
      if (helpOpen()) { toggleHelp(); event.preventDefault(); }
      return;
    }
    if (helpOpen()) return;
    if (event.repeat && event.key !== "j" && event.key !== "k") return;

    if (pendingG) { clearPending(); const act = afterG.get(event.key); if (act !== undefined && run(act)) event.preventDefault(); return; }
    if (event.key === "j" || event.key === "k") { rove(event.key === "j" ? 1 : -1, event); return; }
    if (event.key === "g") { setPendingG(); return; }
    const act = single.get(event.key);
    if (act !== undefined && run(act)) event.preventDefault();
  }, { signal: stop.signal });
  return () => { clearPending(); stop.abort(); closeHelp?.(); };
}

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
