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

import type { LiveRecord } from "./live-records.js";

const livePrefixes = new Map(Object.entries({
  say: "", progress: "Toolroll · ", reviewer: "Reviewer · ",
} satisfies Record<Extract<LiveRecord, { t: string[] }>["k"], string>));

export function liveWords(record: { k: string; t?: string[] }): string[] | null {
  const prefix = livePrefixes.get(record.k);
  if (prefix === undefined || !Array.isArray(record.t)) return null;
  return prefix ? record.t.map(line => prefix + line) : record.t;
}

/** The facts behind the line: our own words for the last thing done (never a tool's arguments), when, and whether
 * the worker running it still answers. */
export type RunActivity = { what: string; at: string; worker: "online" | "offline"; now?: NowCard; legacyNote?: string };

export const INTENT_MS = 10 * 60_000;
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
  if (activity.now) return { text: currentLine(activity.now.text, activity.now.lastSignalAt, now), quiet: activity.worker === "offline", stale: since >= QUIET_AFTER_MS };
  if (activity.worker === "offline") return { text: `Worker offline · last word ${agoWords(since)}`, quiet: true, stale: false };
  if (since >= QUIET_AFTER_MS) return { text: `Last update ${agoWords(since)}`, quiet: false, stale: true };
  return { text: `${activity.what} · ${agoWords(since)}`, quiet: false, stale: false };
}

export const PHASE_WORDS = {
  "agent-running": { live: "Writing the change", subject: "agent working", body: "The agent is working in its own checkout. Nothing is finished yet." },
  "validating-handoff": { live: "Checking the handoff", subject: "checking the handoff", body: "The agent finished its turn; what it handed back is being checked." },
  "capturing-evidence": { live: "Saving its files", subject: "saving its files", body: "The diff, checks and report are being saved." },
  "committing": { live: "Committing", subject: "committing", body: "The work is being committed on the task branch." },
  "verifying-proof": { live: "Running the checks", subject: "checking the report", body: "The report is being checked against the approved requirements." },
  "correcting-proof": { live: "Correcting its report", subject: "correcting the report", body: "The report didn't match the saved result; one short correction turn is running." },
};

export function phaseOf(phase: string | null) {
  return phase && Object.hasOwn(PHASE_WORDS, phase) ? PHASE_WORDS[phase as keyof typeof PHASE_WORDS] : null;
}

export type NowFacts = {
  state: "queued" | "starting" | "running" | "blocked" | "waiting-you" | "paused" | "stopping" | "done" | "failed" | "stopped";
  reason: { code: string; text: string; since: string; on?: string };
  plan?: { done: number; total: number; active?: string; index?: number; items: { text: string; status: "active" | "done" | "todo" }[] };
  intent?: { text: string; at: string };
  step?: string;
  lastSignalAt: string;
  now: number;
};

export type NowCard = Pick<NowFacts, "state" | "reason" | "lastSignalAt"> & ReturnType<typeof nowLineOf> & {
  helpers: { active: number | null };
  changedFiles?: number;
  activeStepAt?: string;
  fileOverlap?: string;
  step?: string;
};

export const shorten = (s: string, max: number) => s.length <= max ? s : s.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd() + "…";
export function progressWords(text: string): string {
  const line = text.trim();
  if (/^(?:working|building|work in progress)[.!…]*$/i.test(line)) return "";
  if (/\bETA(?:\s*[:=]?\s*\d|\s+soon\b)|\b(?:seconds?|minutes?|hours?|mins?|hrs?) (?:left|remaining)\b/i.test(line)) return "";
  return /^(?:progress[: ]+)?\d+(?:\.\d+)?\s*(?:%|percent)[.!…]*$|\d\s*(?:%|percent)\s*(?:done|finished|completed?|through)\b/i.test(line) ? "" : line;
}

/** Inputs are display-safe facts. Reserve space for the item position and age before cutting any prose. */
export function nowLineOf(f: NowFacts) {
  const { state, reason, plan } = f;
  const cause = progressWords(reason.text);
  if (!cause || !reason.code) throw new Error("A Now line needs a reason");
  const age = f.now - Date.parse(f.lastSignalAt);
  const time = Number.isFinite(age) ? agoWords(age) : "time unknown";
  const tone: "failed" | "needs" | "done" | "working" | "neutral" = state === "failed" ? "failed" : state === "waiting-you" ? "needs" : state === "done" ? "done" : state === "running" || state === "starting" ? "working" : "neutral";
  const live = state === "running" && (reason.code === "phase:agent-running" || reason.code === "tool-open");
  const active = live && plan?.active ? progressWords(plan.active) : "";
  const intent = live && f.intent && f.now - Date.parse(f.intent.at) < INTENT_MS ? progressWords(f.intent.text) : "";
  const count = active && plan?.index ? ` · item ${plan.index} of ${plan.total}` : "";
  const suffix = `${count} · ${time}`;
  const max = 140 - suffix.length;
  const main = live ? intent || active || (reason.code === "tool-open" ? cause : progressWords(f.step ?? "")) || cause : cause;
  const subject = main.replace(/(?<!\.)\.$/, "");
  const displayPlan = plan ? {
    ...plan,
    summary: plan.active && plan.index && main !== plan.active
      ? `Plan · ${plan.index} of ${plan.total} · ${plan.active}`
      : `Plan · ${plan.done} of ${plan.total} done`,
  } : null;
  return { text: shorten(subject, max) + suffix, tone, plan: displayPlan };
}

/** Update only the age of a server line on a client clock. */
function currentLine(line: string, lastSignalAt: string | undefined, now: number): string {
  if (!lastSignalAt || !Number.isFinite(Date.parse(lastSignalAt))) return line;
  const at = line.lastIndexOf(" · ");
  if (at < 0) return line;
  const age = agoWords(now - Date.parse(lastSignalAt));
  return shorten(line.slice(0, at), 137 - age.length) + " · " + age;
}

/** Older fleet payloads may include only a quiet timestamp. */
export function fleetLine(tile: { now?: string | null; current?: NowCard; quietSince: string | null; why: string | null; startedAt: string; endedAt: string | null }, now: number): string {
  if (tile.current) return currentLine(tile.current.text, tile.current.lastSignalAt, now);
  if (tile.why === "quiet" && tile.quietSince) return "Quiet for " + agoWords(now - Date.parse(tile.quietSince)).replace(/ ago$/, "");
  return progressWords(tile.now ?? "") || (tile.endedAt ? agoWords(now - Date.parse(tile.endedAt)) : "Task running · " + agoWords(now - Date.parse(tile.startedAt)));
}

/** Lock screens without detailed previews receive only machine vocabulary. */
export function previewLine(kind: string, createdAt: string, now: number, phase: keyof typeof PHASE_WORDS | null, current?: NowCard) {
  const state: NowFacts["state"] = current?.state ?? (kind === "run-finished" ? "done" : "running");
  const at = current?.lastSignalAt ?? createdAt;
  const text = current?.reason.code === "quiet" ? "No recent activity" : current?.reason.code === "worker-offline" ? "Worker offline" : state === "blocked" ? "The agent reported a blocker" : state === "waiting-you" ? "Waiting for an answer"
    : state === "done" ? "Result ready for review" : state === "failed" ? "The attempt failed"
    : state === "paused" ? "Paused by request" : state === "stopping" ? "Stopping by request"
    : state === "stopped" ? "The attempt stopped" : (phaseOf(phase) ?? PHASE_WORDS["agent-running"]).live;
  return nowLineOf({ state, reason: { code: kind, text, since: at }, lastSignalAt: at, now }).text;
}

export function stepLine(one: { kind?: string; target?: string; webSearch?: boolean }): string {
  const kind = one.kind ?? "tool";
  if (one.webSearch === true) return one.target ? `Searching the web for ${one.target}` : "Searching the web";
  if (!one.target) return ACTIVITY_WORDS[kind] ?? ACTIVITY_WORDS["tool"]!;
  const verb = kind === "read" ? "Reading" : kind === "edit" ? "Editing" : kind === "command" ? "Running"
    : kind === "search" ? "Searching for" : kind === "lookup" ? "Looking up" : kind === "delegate" ? "Asked a helper to" : ACTIVITY_WORDS[kind];
  return `${verb ?? ACTIVITY_WORDS["tool"]} ${one.target}`;
}
