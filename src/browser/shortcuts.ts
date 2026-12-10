/**
 * The console's keyboard shortcuts in the workspace (keymap.ts, one table with the terminal UI):
 * - Global: n / c new task, a/b/r/p press the page's Approve/Accept, Send back, Retry, Plan, / search,
 *   g h / g t Work, g r Roadmap, ? shortcuts list, and j/k row navigation.
 * - Roadmap (scope: "roadmap"): Linear-compatible shortcuts (j/k, Enter, Space peek, Esc, Cmd+B, Cmd+I,
 *   /, g i/m/b/d/p/s, x, c, s, p, l/Shift+L, a, i, e, r, Cmd+D, Shift+P, Cmd+M, Cmd+Enter, Cmd+.,
 *   Shift+Cmd+,, m r/x/b, t Turn into task, f/Shift+F/Opt+Shift+F).
 *
 * Never fires inside editable fields, during IME composition, with unbound modifiers, or while a dialog is open.
 * Installed once per document (app.tsx), on the document.
 */
import { GLOBAL_SHORTCUTS, ROADMAP_KEY_EVENT, ROADMAP_SHORTCUTS, type RoadmapShortcutAction, type Shortcut } from "../keymap.js";
import { OPEN_SEARCH_EVENT } from "./shell.js";

type Act = Shortcut["web"];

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
  heading.textContent = forRoadmap ? "Roadmap keyboard shortcuts" : "Keyboard shortcuts";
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
  const list = forRoadmap ? ROADMAP_SHORTCUTS : GLOBAL_SHORTCUTS;
  for (const one of list) row(one.keys.split(" "), one.says, " then ");
  if (!forRoadmap) {
    row(["j", "k"], "move through the rows on this page", " / ");
    row(["Escape"], "close this", "");
  } else {
    row(["g", "t"], "go to Work", " then ");
  }
  box.append(heading, table);
  return box;
}

function dispatchRoadmap(action: RoadmapShortcutAction): boolean {
  window.dispatchEvent(new CustomEvent(ROADMAP_KEY_EVENT, { detail: { action } }));
  return true;
}

function buildLookup(list: readonly Shortcut[]) {
  const single = new Map<string, Act>();
  const afterG = new Map<string, Act>();
  const afterM = new Map<string, Act>();
  for (const one of list) {
    const parts = one.keys.split(" ");
    if (parts.length === 1) single.set(parts[0]!, one.web);
    else if (parts[0] === "g") afterG.set(parts[1]!, one.web);
    else if (parts[0] === "m") afterM.set(parts[1]!, one.web);
  }
  return { single, afterG, afterM };
}

/** Normalize a modified Roadmap keydown to the keymap token (e.g. "Cmd+B", "Shift+Cmd+,", "Opt+Shift+F"). */
function modifiedRoadmapKey(event: KeyboardEvent): string | null {
  const mod = event.metaKey || event.ctrlKey;
  if (mod && !event.altKey && !event.shiftKey) {
    const lower = event.key.toLowerCase();
    if (lower === "b") return "Cmd+B";
    if (lower === "i") return "Cmd+I";
    if (lower === "d") return "Cmd+D";
    if (lower === "m") return "Cmd+M";
    if (event.key === ".") return "Cmd+.";
    if (event.key === "Enter") return "Cmd+Enter";
    return null;
  }
  if (mod && event.shiftKey && !event.altKey) {
    if (event.key === "," || event.key === "<" || event.code === "Comma") return "Shift+Cmd+,";
    return null;
  }
  if (!mod && event.altKey && event.shiftKey) {
    if (event.key.toLowerCase() === "f" || event.code === "KeyF") return "Opt+Shift+F";
    return null;
  }
  return null;
}

export function installShortcuts(): () => void {
  const stop = new AbortController();
  const globalMap = buildLookup(GLOBAL_SHORTCUTS);
  const roadmapMap = buildLookup(ROADMAP_SHORTCUTS);

  let help: HTMLElement | null = null, helpForRoadmap = false, helpBack: Element | null = null;
  let pending: "g" | "m" | null = null;
  let pendingTimer: number | null = null;
  const clearPending = () => {
    pending = null;
    if (pendingTimer !== null) { window.clearTimeout(pendingTimer); pendingTimer = null; }
  };
  const setPending = (chord: "g" | "m") => {
    clearPending();
    pending = chord;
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
    if (act.kind === "roadmap") return dispatchRoadmap(act.action);
    toggleHelp();
    return true;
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
    const onRoadmap = isRoadmapPath();

    // Roadmap modifier shortcuts (Cmd+B, Cmd+I, Cmd+D, Cmd+M, Cmd+., Shift+Cmd+,, Opt+Shift+F)
    if (event.metaKey || event.ctrlKey || event.altKey) {
      if (!onRoadmap || helpOpen() || inEditable || inDialog) return;
      const modKey = modifiedRoadmapKey(event);
      if (modKey === null) return;
      const act = roadmapMap.single.get(modKey);
      if (act !== undefined && run(act)) event.preventDefault();
      return;
    }

    if (inEditable || inDialog) return;

    if (event.key === "Escape") {
      clearPending();
      if (helpOpen()) { toggleHelp(); event.preventDefault(); return; }
      if (onRoadmap) { dispatchRoadmap("escape"); event.preventDefault(); }
      return;
    }
    if (helpOpen()) return;
    if (event.repeat && event.key !== "j" && event.key !== "k" && event.key !== "ArrowDown" && event.key !== "ArrowUp") return;

    if (onRoadmap) {
      if (event.key === "ArrowDown" || event.key === "j") { dispatchRoadmap("move-down"); event.preventDefault(); return; }
      if (event.key === "ArrowUp" || event.key === "k") { dispatchRoadmap("move-up"); event.preventDefault(); return; }
      if (pending === "g") {
        clearPending();
        const act = roadmapMap.afterG.get(event.key) ?? globalMap.afterG.get(event.key);
        if (act !== undefined && run(act)) event.preventDefault();
        return;
      }
      if (pending === "m") {
        clearPending();
        const act = roadmapMap.afterM.get(event.key);
        if (act !== undefined && run(act)) event.preventDefault();
        return;
      }
      if (event.key === "g") { setPending("g"); return; }
      if (event.key === "m") { setPending("m"); return; }
      const lookupKey = event.key === " " ? "Space"
        : event.key === "Enter" ? "Enter"
        : event.shiftKey && event.key === "L" ? "Shift+L"
        : event.shiftKey && event.key === "P" ? "Shift+P"
        : event.shiftKey && event.key === "F" ? "Shift+F"
        : event.key;
      const act = roadmapMap.single.get(lookupKey);
      if (act !== undefined && run(act)) event.preventDefault();
      return;
    }

    // Global (non-Roadmap) shortcuts
    if (event.key === "j" || event.key === "k") { rove(event.key === "j" ? 1 : -1, event); return; }
    if (pending === "g") { clearPending(); const act = globalMap.afterG.get(event.key); if (act !== undefined && run(act)) event.preventDefault(); return; }
    if (event.key === "g") { setPending("g"); return; }
    const act = globalMap.single.get(event.key);
    if (act !== undefined && run(act)) event.preventDefault();
  }, { signal: stop.signal });
  return () => { clearPending(); stop.abort(); help?.remove(); };
}
