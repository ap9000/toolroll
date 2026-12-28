/**
 * The share of a build's own limits that finishing a missing handoff may use. The work is already in the tree, so the
 * agent gets a short pass to hand it off, never a second build: every pass together stays inside one clock, and each
 * one inside its part of the turns and the spend cap.
 */

import { formatDurationCompact } from "./agent-limits.js";

/** At most a quarter of the build's time, and never past the correction time its approval names. */
const TIME_SHARE = 4;
/** A hundredth of the build's turns for each pass (10 of 1,000), and never fewer than an approved correction's. */
const TURN_SHARE = 100;
/** A fifth of the spend cap for every pass together, and never more than the build left unspent. */
const SPEND_SHARE = 5;

export type WrapUpShare = {
  /** For every pass together, on the build's injected clock. */
  timeMs: number;
  /** For each pass; absent when the agent has no turn or spend limit to share. */
  maxTurns?: number;
  maxBudgetUsd?: number;
};

/** Null when the build already used its whole spend cap: nothing is left to finish with. */
export function wrapUpShare(build: {
  timeoutMs: number;
  repairTimeoutMs: number;
  passes: number;
  maxTurns: number | undefined;
  repairMaxTurns: number | undefined;
  maxBudgetUsd: number | undefined;
  spentUsd: number | null;
}): WrapUpShare | null {
  const { maxTurns, maxBudgetUsd, passes } = build;
  const spend = maxBudgetUsd === undefined ? undefined : Math.min(maxBudgetUsd / SPEND_SHARE, maxBudgetUsd - (build.spentUsd ?? 0));
  if (spend !== undefined && !(spend > 0)) return null;
  return {
    timeMs: Math.min(build.repairTimeoutMs, Math.floor(build.timeoutMs / TIME_SHARE)),
    ...(maxTurns === undefined ? {} : { maxTurns: Math.min(maxTurns, Math.max(build.repairMaxTurns ?? 1, Math.ceil(maxTurns / TURN_SHARE))) }),
    ...(spend === undefined ? {} : { maxBudgetUsd: spend / passes }),
  };
}

/** The time a pass starting now may take; null once too little is left to be worth starting an agent for. */
export function wrapUpTimeLeft(share: WrapUpShare, elapsedMs: number): number | null {
  const left = share.timeMs - Math.max(0, elapsedMs);
  return left > share.timeMs / 10 ? left : null;
}

/** What finishing the handoff used, in one line for the build's own record. */
export function wrapUpWords(used: { passes: number; ms: number; costUsd: number | null; handedOff: boolean }, share: WrapUpShare, passes: number): string {
  const spend = used.costUsd === null ? "" : `, $${used.costUsd.toFixed(2)}${share.maxBudgetUsd === undefined ? "" : ` of $${(share.maxBudgetUsd * passes).toFixed(2)}`}`;
  const took = `${used.passes} short ${used.passes === 1 ? "pass" : "passes"} (${formatDurationCompact(used.ms)} of ${formatDurationCompact(share.timeMs)}${spend})`;
  return used.handedOff
    ? `The agent stopped before handing off. It finished the handoff in ${took}.`
    : `The agent stopped before handing off, and still hadn't after ${took}. Its work is kept.`;
}
