/**
 * The console's keyboard shortcuts in the workspace (keymap.ts, one table with the terminal UI): n new task, a/b/r/p
 * press the page's own Approve or Accept, Send back, Retry and Plan, / search, g then h or t to go to Work, ? the
 * shortcuts list, and j/k to move through the page's rows. Never inside an editable field, with a modifier held, during
 * IME composition or while the list is open; a press key presses only a control the page drew, shown and enabled, so a
 * key with no such control posts nothing. A page showing a password is its own document without this bundle, so it
 * carries no shortcuts (the sensitivity contract).
 *
 * Installed once per document (app.tsx), on the document: every page shown in it is covered, however it arrived.
 */
import { SHORTCUTS, type Shortcut } from "../keymap.js";
import { OPEN_SEARCH_EVENT } from "./shell.js";

type Act = Shortcut["web"];

/** A control a person could press right now: drawn, shown, and not disabled. */
function pressable(el: Element): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if ((el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true") return false;
  if (el.closest("[hidden],[inert]") !== null) return false;
  return el.getClientRects().length > 0;
}

/** Press the first pressable match exactly as a click would; a submit whose form isn't complete (an empty password, a
 * required reason) shows the browser's own prompt for it instead of posting. */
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
function helpOverlay(): HTMLElement {
  const box = document.createElement("div");
  box.className = "kbd-help";
  box.hidden = true;
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", "keyboard shortcuts");
  box.tabIndex = -1;
  const heading = document.createElement("h2");
  heading.textContent = "Keyboard shortcuts";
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
  for (const one of SHORTCUTS) row(one.keys.split(" "), one.says, " then ");
  row(["j", "k"], "move through the rows on this page", " / ");
  row(["Escape"], "close this", "");
  box.append(heading, table);
  return box;
}

export function installShortcuts(): () => void {
  const stop = new AbortController();
  const single = new Map<string, Act>(), afterG = new Map<string, Act>();
  for (const one of SHORTCUTS) {
    const parts = one.keys.split(" ");
    if (parts.length === 1) single.set(parts[0]!, one.web);
    else if (parts[0] === "g") afterG.set(parts[1]!, one.web);
  }
  let help: HTMLElement | null = null, helpBack: Element | null = null, pending: string | null = null;
  const helpOpen = () => help !== null && !help.hidden;
  const toggleHelp = () => {
    if (help === null) { help = helpOverlay(); document.body.append(help); }
    if (help.hidden) { helpBack = document.activeElement; help.hidden = false; help.focus(); }
    else { help.hidden = true; if (helpBack instanceof HTMLElement) helpBack.focus(); helpBack = null; }
  };
  const run = (act: Act): boolean => {
    if (act.kind === "go") { window.location.assign(act.href); return true; }
    if (act.kind === "press") return press(act.selectors);
    if (act.kind === "search") { window.dispatchEvent(new CustomEvent(OPEN_SEARCH_EVENT, { detail: document.activeElement })); return true; }
    toggleHelp();
    return true;
  };
  // j/k: a roving focus over the page's rows, only from the page itself or from inside the set, clamped at the ends.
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
    if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return;
    const target = event.target instanceof Element ? event.target : null;
    const tag = target?.tagName.toLowerCase() ?? "";
    if (tag === "input" || tag === "textarea" || tag === "select" || (target instanceof HTMLElement && target.isContentEditable)
      || target?.closest("[role=textbox],[role=dialog]:not(.kbd-help)") != null) return;
    if (event.key === "Escape") { if (helpOpen()) { toggleHelp(); event.preventDefault(); } return; }
    if (helpOpen()) return;
    if (event.repeat && event.key !== "j" && event.key !== "k") return;
    if (event.key === "j" || event.key === "k") { rove(event.key === "j" ? 1 : -1, event); return; }
    if (pending === "g") { pending = null; const act = afterG.get(event.key); if (act !== undefined && run(act)) event.preventDefault(); return; }
    if (event.key === "g") { pending = "g"; window.setTimeout(() => { pending = null; }, 800); return; }
    const act = single.get(event.key);
    if (act !== undefined && run(act)) event.preventDefault();
  }, { signal: stop.signal });
  return () => { stop.abort(); help?.remove(); };
}
