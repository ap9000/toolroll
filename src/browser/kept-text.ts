import { secretCommand } from "../agent-thread/slash-commands.js";
import { findSecret } from "../secret-shapes.js";

/** Text that may hold a key stays on this page. */
export const mayHoldSecret = (text: string): boolean => findSecret(text) !== null || secretCommand(text)?.extra === true;
const strings = (value: unknown): string[] => typeof value === "string" ? [value]
  : value !== null && typeof value === "object" ? Object.values(value).flatMap(strings) : [];

/**
 * The one way a composer keeps what a person writes in this tab. Text with a key in it isn't kept, nor are the undo
 * steps that have it. Every string is read as it was written: encoded, a tab or a quote hides a key. `sent` is the
 * message when it is put together from parts. False: it stays on this page only. Throws when the tab has no storage.
 */
export function keepText(key: string, value: object | null, sent = ""): boolean {
  const kept = value && Object.fromEntries(Object.entries(value).map(([name, one]) =>
    [name, (name === "undo" || name === "redo") && Array.isArray(one) ? one.filter(step => !strings(step).some(mayHoldSecret)) : one]));
  if (kept === null || mayHoldSecret(sent) || strings(kept).some(mayHoldSecret)) {
    sessionStorage.removeItem(key);
    return kept === null;
  }
  sessionStorage.setItem(key, JSON.stringify(kept));
  return true;
}

/** What was kept, to check before use. An older version may have kept a key: this page still shows it, the tab forgets it. */
export function keptText(key: string): unknown {
  const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? "null");
  if (strings(value).some(mayHoldSecret)) keepText(key, value as object);
  return value;
}
