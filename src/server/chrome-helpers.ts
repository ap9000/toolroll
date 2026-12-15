/**
 * Standalone non-chrome server presentation helpers (demo banners, time/money/age/overdue
 * formatting) extracted from `src/server/chrome.ts`.
 */
import { START_COMMAND } from "../first-run.js";
import type { Decision } from "../store.js";

/** The demo's one-line promise, on every page. */
export const DEMO_BANNER = `Demo: a scripted chat and sample projects. Nothing calls a model, reaches outside or costs anything. For your own project, run ${START_COMMAND} in its folder.`;

/** The demo notice on a phone: one line. */
export const DEMO_BANNER_SHORT = "Demo: sample projects. Nothing calls a model or costs anything.";

/** ISO to the minute — "2026-08-12 17:56" — for anywhere a person reads a time. */
export function when(iso: string | null): string {
  return iso === null ? "" : iso.slice(0, 16).replace("T", " ");
}

export function chatMoney(microusd: number | null): string {
  return microusd === null ? "unknown" : microusd > 0 && microusd < 10_000 ? "<$0.01" : `$${(microusd / 1_000_000).toFixed(2)}`;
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

