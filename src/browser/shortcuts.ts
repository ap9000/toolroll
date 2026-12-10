/**
 * The console's keyboard shortcuts in the workspace (keymap-global.ts, one table with the terminal UI):
 * - Global: n / c new task, a/b/r/p press the page's Approve/Accept, Send back, Retry, Plan, / search,
 *   g h / g t Work, g r Roadmap, ? shortcuts list, and j/k row navigation.
 * - Roadmap shortcuts are registered lazily by the Roadmap chunk (`registerRoadmapShortcuts`) so non-Roadmap
 *   pages never bundle Roadmap's shortcut table or dispatch code.
 *
 * Never fires inside editable fields, during IME composition, with unbound modifiers, or while a dialog is open.
 * Installed once per document (app.tsx), on the document.
 */
import { GLOBAL_SHORTCUTS, type Shortcut } from "../keymap-global.js";
import { OPEN_SEARCH_EVENT } from "./shell.js";

type Act = Shortcut["web"];

export type ShortcutDelegate = {
  handleKey(event: KeyboardEvent, ctx: { inEditable: boolean; inDialog: boolean; helpOpen: () => boolean; toggleHelp: () => void; runGlobal: (act: Act) => boolean }): boolean;
  clearPending(): void;
  helpRows(): { title: string; rows: readonly (readonly [keys: readonly string[], says: string, joiner: string])[] };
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

/** Press the first pressable match exactly as a click would; a submit whose form isn't complete shows validity. */
function press(selectors: readonly string[]): boolean {
  for (const selector of selectors) {
    for (const el of Array.from(document.querySelectorAll(selector))) {
      if (!pressable(el)) continue;
      const form = el instanceof HTMLButtonElement ? el.form : null;
      if (form !== null && (el as HTMLButtonElement).type === "submit" && !form.checkValidity()) { form.reportValidity(); return true; }
      el.click();
      return true;
    }
  }
  return false;
}

/** The shortcuts list: display-only, focus moves in on open and back out on close. */
function helpOverlay(forRoadmap: boolean): HTMLElement {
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
    const spec = roadmapDelegate.helpRows();
    heading.textContent = spec.title;
    for (const [keys, says, joiner] of spec.rows) row(keys, says, joiner);
  } else {
    heading.textContent = "Keyboard shortcuts";
    for (const one of GLOBAL_SHORTCUTS) row(one.keys.split(" "), one.says, " then ");
    row(["j", "k"], "move through the rows on this page", " / ");
    row(["Escape"], "close this", "");
  }
  box.append(heading, table);
  return box;
}

export function installShortcuts(): () => void {
  const stop = new AbortController();
  const single = new Map<string, Act>();
  const afterG = new Map<string, Act>();
  for (const one of GLOBAL_SHORTCUTS) {
    const parts = one.keys.split(" ");
    if (parts.length === 1) single.set(parts[0]!, one.web);
    else if (parts[0] === "g") afterG.set(parts[1]!, one.web);
  }

  let help: HTMLElement | null = null, helpForRoadmap = false, helpBack: Element | null = null;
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

  const helpOpen = () => help !== null && !help.hidden;
  const toggleHelp = () => {
    const wantsRoadmap = isRoadmapPath();
    if (help === null || helpForRoadmap !== wantsRoadmap) {
      help?.remove();
      help = helpOverlay(wantsRoadmap);
      helpForRoadmap = wantsRoadmap;
      document.body.append(help);
    }
    if (help.hidden) { helpBack = document.activeElement; help.hidden = false; help.focus(); }
    else { help.hidden = true; if (helpBack instanceof HTMLElement) helpBack.focus(); helpBack = null; }
  };

  const run = (act: Act): boolean => {
    if (act.kind === "go") { window.location.assign(act.href); return true; }
    if (act.kind === "press") return press(act.selectors);
    if (act.kind === "search") { window.dispatchEvent(new CustomEvent(OPEN_SEARCH_EVENT, { detail: document.activeElement })); return true; }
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

  document.addEventListener("click", event => { if (helpOpen() && !help!.contains(event.target as Node)) toggleHelp(); }, { signal: stop.signal });
  document.addEventListener("keydown", event => {
    if (event.isComposing || event.defaultPrevented) return;
    const target = event.target instanceof Element ? event.target : null;
    const tag = target?.tagName.toLowerCase() ?? "";
    const inEditable = tag === "input" || tag === "textarea" || tag === "select"
      || (target instanceof HTMLElement && target.isContentEditable)
      || target?.closest("[role=textbox]") != null;
    const inDialog = target?.closest("[role=dialog]:not(.kbd-help)") != null;

    if (isRoadmapPath()) {
      if (roadmapDelegate !== null) roadmapDelegate.handleKey(event, { inEditable, inDialog, helpOpen, toggleHelp, runGlobal: run });
      return;
    }

    if (event.metaKey || event.ctrlKey || event.altKey || inEditable || inDialog) return;

    if (event.key === "Escape") {
      clearPending();
      if (helpOpen()) { toggleHelp(); event.preventDefault(); }
      return;
    }
    if (helpOpen()) return;
    if (event.repeat && event.key !== "j" && event.key !== "k") return;

    if (event.key === "j" || event.key === "k") { rove(event.key === "j" ? 1 : -1, event); return; }
    if (pendingG) { clearPending(); const act = afterG.get(event.key); if (act !== undefined && run(act)) event.preventDefault(); return; }
    if (event.key === "g") { setPendingG(); return; }
    const act = single.get(event.key);
    if (act !== undefined && run(act)) event.preventDefault();
  }, { signal: stop.signal });
  return () => { clearPending(); stop.abort(); help?.remove(); };
}
