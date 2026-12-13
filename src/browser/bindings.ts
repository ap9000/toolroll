import { GLOBAL_SHORTCUTS, type Shortcut } from "../keymap-global.js";

export type Overrides = Record<string, string>;
export const storageKey = (user: string) => "toolroll.shortcuts.v1:" + user;
export const changedKeys = "so:shortcuts-changed";
export const shortcutsHref = "/settings?section=shortcuts";

export function effectiveKeys(overrides: Overrides): Shortcut[] {
  return GLOBAL_SHORTCUTS.map(row => overrides[row.keys] ? { ...row, keys: overrides[row.keys]! } : row);
}

/** Limit remaps to printable keys that don't require a system modifier. Keep
 * the question digits, undo, list navigation and chord prefixes unambiguous. */
function conflict(overrides: Overrides): string | null {
  const used = new Set<string>();
  for (const row of effectiveKeys(overrides)) {
    if (!/^(?:[a-zA-Z/?]|g [a-z]|\[|\])$/.test(row.keys) || /^[gjkzZ]$/.test(row.keys))
      return "Choose a letter or press g followed by a letter.";
    if (used.has(row.keys)) return `${row.keys} is already assigned. Choose another shortcut.`;
    used.add(row.keys);
  }
  return null;
}

export function readBindings(user: string): Overrides {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(storageKey(user)) ?? "{}");
    if (data && typeof data === "object" && Object.entries(data).every(([key, value]) =>
      GLOBAL_SHORTCUTS.some(row => row.keys === key) && typeof value === "string" && value && !["[", "]"].includes(value))) {
      const map = data as Overrides;
      if (!conflict(map)) return map;
    }
  } catch { /* Storage disabled or unreadable. The built-in keys still work. */ }
  return {};
}

export function saveBinding(user: string, id: string, key: string): string | null {
  if (!GLOBAL_SHORTCUTS.some(row => row.keys === id)) return "Choose a shortcut from the list.";
  const next = readBindings(user);
  if (key === id) delete next[id];
  else {
    if (!/^(?:[a-zA-Z/?]|g [a-z])$/.test(key)) return "Choose a letter or press g followed by a letter.";
    next[id] = key;
  }
  const issue = conflict(next);
  if (issue) return issue;
  try { localStorage.setItem(storageKey(user), JSON.stringify(next)); }
  catch { return "Couldn’t save shortcuts. Allow site storage and try again."; }
  window.dispatchEvent(new Event(changedKeys));
  return null;
}

/** In a tab, let the browser handle new windows, tabs, history, bookmarks
 * and downloads. Installed windows can use the Mac commands directly. */
export function bindingKey(event: KeyboardEvent, installed: boolean): string | null {
  if (event.altKey || (event.ctrlKey && event.metaKey)) return null;
  if (!event.metaKey && !event.ctrlKey) return event.key;
  const palette = event.metaKey && event.key.toLowerCase() === "k";
  if (event.shiftKey || (!installed && event.key !== "/" && !palette)) return null;
  return "⌘" + event.key.toUpperCase();
}
