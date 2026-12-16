/**
 * What a running agent did last, in one line (live tasks): "Ran a command ·
 * 40 s ago". Pure and shared: the server sends the facts, and each page words
 * them against its own clock, so the age keeps counting between reads.
 *
 * After five minutes with no word the line says when it last heard, in the
 * same quiet secondary text (a quiet agent isn't something a person must do;
 * the needs-you mark is for what needs you). A worker whose heartbeat stopped says that
 * instead, and that one is marked: the builder going away needs a person.
 */

/** The facts behind the line: our own words for the last thing done (never a tool's arguments), when, and whether
 * the worker running it still answers. */
export type RunActivity = { what: string; at: string; worker: "online" | "offline" };

export const QUIET_AFTER_MS = 5 * 60_000;

/** The words for each fixed activity kind (live.ts's vocabulary) and for a progress checkpoint. */
export const ACTIVITY_WORDS: Readonly<Record<string, string>> = {
  session: "Started work",
  message: "Wrote an update",
  edit: "Edited files",
  command: "Ran a command",
  read: "Read the code",
  search: "Searched the code",
  lookup: "Looked something up",
  plan: "Updated its plan",
  delegate: "Handed a step to a helper",
  tool: "Used a tool",
  progress: "Reported progress",
  started: "Started",
};

/** "just now", "40 s ago", "3 min ago", "2 h ago". */
export function agoWords(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds} s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  return `${Math.floor(minutes / 60)} h ago`;
}

/** The line itself. `quiet` (marked): the worker is offline, which needs a person. `stale`: silent five minutes or
 * more, said in the same neutral words as any other update. */
export function activityLine(activity: RunActivity, now: number): { text: string; quiet: boolean; stale: boolean } {
  const at = Date.parse(activity.at);
  const since = Number.isNaN(at) ? 0 : Math.max(0, now - at);
  if (activity.worker === "offline") return { text: `Worker offline · last word ${agoWords(since)}`, quiet: true, stale: false };
  if (since >= QUIET_AFTER_MS) return { text: `Last update ${agoWords(since)}`, quiet: false, stale: true };
  return { text: `${activity.what} · ${agoWords(since)}`, quiet: false, stale: false };
}

export function progressWords(text: string): string {
  const line = text.trim();
  if (/^(?:working|building|work in progress)[.!…]*$/i.test(line)) return "";
  if (/\bETA(?:\s*[:=]?\s*\d|\s+soon\b)|\b(?:seconds?|minutes?|hours?|mins?|hrs?) (?:left|remaining)\b/i.test(line)) return "";
  return /^(?:progress[: ]+)?\d+(?:\.\d+)?\s*(?:%|percent)[.!…]*$|\d\s*(?:%|percent)\s*(?:done|finished|completed?|through)\b/i.test(line) ? "" : line;
}

export function stepLine(one: { kind?: string; target?: string }): string {
  const kind = one.kind ?? "tool";
  if (!one.target) return ACTIVITY_WORDS[kind] ?? ACTIVITY_WORDS["tool"]!;
  const verb = kind === "read" ? "Reading" : kind === "edit" ? "Editing" : kind === "command" ? "Running"
    : kind === "search" ? "Searching for" : kind === "lookup" ? "Looking up" : kind === "delegate" ? "Asked a helper to" : ACTIVITY_WORDS[kind];
  return `${verb ?? ACTIVITY_WORDS["tool"]} ${one.target}`;
}

export const shorten = (s: string, max: number) => s.length <= max ? s : s.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd() + "…";
