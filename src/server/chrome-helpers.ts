/**
 * Standalone non-chrome server presentation helpers (demo banners, time/money/age/overdue
 * formatting) extracted from `src/server/chrome.ts`.
 */
import { START_COMMAND } from "../first-run.js";
import type { Decision, Run } from "../store.js";
import { spendLine, type tally } from "../summary.js";

/** The demo's one-line promise, on every page. */
export const DEMO_BANNER = `Demo: a scripted chat and sample projects. Nothing calls a model, reaches outside or costs anything. For your own project, run ${START_COMMAND} in its folder.`;

/** The demo notice on a phone: one line. */
export const DEMO_BANNER_SHORT = "Demo: sample projects. Nothing calls a model or costs anything.";

/** ISO to the minute — "2026-08-12 17:56" — for anywhere a person reads a time. */
export function when(iso: string | null): string {
  return iso === null ? "" : iso.slice(0, 16).replace("T", " ");
}

export function chatMoney(microusd: number | null): string {
  return microusd === null ? "unknown" : `$${(microusd / 1_000_000).toFixed(2)}`;
}

export function relativeAge(iso: string, now: Date): string {
  const minutes = Math.max(0, Math.round((now.getTime() - Date.parse(iso)) / 60_000));
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

/** Overdue is derived at render — display never writes. */
export function isOverdue(decision: Decision, now: Date): boolean {
  if (decision.state === "expired") return true;
  return decision.state === "open" && decision.deadline !== null && decision.deadline <= now.toISOString();
}

/** The spend line for a 7am reader: whole cents, "runs", the gap still named. */
export function consoleSpend(summary: ReturnType<typeof tally<Run & { taskId: string }>>): string {
  if (summary.invoked.length === 0) return "nothing — no provider was invoked";
  if (summary.measured.some(run => run.authMode === "subscription")) return spendLine(summary);
  const dollars = `$${summary.spend.toFixed(2)}`;
  if (summary.measured.length === summary.invoked.length) {
    return `${dollars} across ${summary.invoked.length} run(s)`;
  }
  return `${dollars} measured across ${summary.measured.length} of ${summary.invoked.length} runs — the rest report tokens only`;
}
