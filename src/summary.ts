/**
 * A window of runs, tallied — one arithmetic, shared by the CLI brief and
 * the web console so the two can never disagree about what a stretch of
 * unattended work cost.
 *
 * Economics are measured, never asserted: every provider spawn stamps its
 * run before spending, so `invoked` is the complete population; `measured`
 * is the subset whose envelopes actually reported cost, and the gap between
 * them is named by callers instead of summed as zero.
 */

import type { Run } from "./store.js";
import { shownRunCostUsd } from "./reported-usage.js";
import type { Billing } from "./spend.js";

/** The words for an API-key attempt that reported neither tokens nor a dollar figure, one wording on every surface. */
const NO_USAGE = "reported no usage";
export const NO_USAGE_WORDS = `The agent ${NO_USAGE}`;
/** Several such attempts, counted: "1 attempt(s) reported no usage". */
export const noUsageCountWords = (count: number, noun: string): string => `${count}${noun} ${NO_USAGE}`;

type CostRun = Pick<Run, "authMode" | "costUsd" | "tokensIn" | "tokensOut"> & { spendBilling?: Billing | null; spendMicrousd?: number | null; finishedAt?: string | null };

/** An API-key attempt (auth_mode "api-key", or none recorded with api-key run_spend billing) that finished with no shown
 * dollar figure and no tokens: the agent genuinely reported no usage. A run still going (finishedAt null) is not one. */
export function reportedNoUsage(run: CostRun): boolean {
  return run.finishedAt !== null && shownRunCostUsd(run) === null && run.tokensIn === null && run.tokensOut === null
    && (run.authMode === "api-key" || ((run.authMode ?? null) === null && run.spendBilling === "api-key"));
}

export type RunTally<T extends Run> = {
  built: T[];
  failed: T[];
  refused: T[];
  /** Runs that never finished — the process died with them. Also an answer. */
  cutDown: T[];
  invoked: T[];
  measured: T[];
  spend: number;
  tokens: number;
};

export function tally<T extends Run>(runs: T[]): RunTally<T> {
  const invoked = runs.filter(one => one.providerStartedAt !== null);
  const measured = invoked.filter(one => one.costUsd !== null);
  return {
    built: runs.filter(one => one.outcome === "built" || one.outcome === "no-change"),
    failed: runs.filter(one => one.outcome === "failed"),
    refused: runs.filter(one => one.outcome === "refused"),
    cutDown: runs.filter(one => one.outcome === null),
    invoked,
    measured,
    spend: measured.reduce((sum, one) => sum + (one.costUsd ?? 0), 0),
    tokens: invoked
      .filter(one => one.tokensOut !== null)
      .reduce((sum, one) => sum + (one.tokensOut ?? 0) + (one.tokensIn ?? 0), 0),
  };
}

/**
 * Provider harnesses do not all mean the same thing when they report a
 * dollar figure. Claude Code includes `total_cost_usd` in its result even
 * when it authenticated with a paid membership. In that case the number is
 * useful as an API-price equivalent for comparing work, but it is not API
 * key spend and must never be presented as a separate charge.
 */
export function runCostWords(run: CostRun, live = false): string {
  // An ACP agent signs in its own way and reports no price Toolroll trusts.
  if (run.authMode === "agent-login") return live ? "the agent's own sign-in · in progress" : "the agent's own sign-in · cost not measured";
  if (run.authMode === "subscription") {
    return run.costUsd === null
      ? live
        ? "subscription usage in progress"
        : "subscription · no API-key spend"
      : `subscription · $${run.costUsd.toFixed(2)} API-price equivalent (not an API charge)`;
  }
  // An API-key run's priced run_spend is its real spend, the same figure the result page shows.
  const costUsd = shownRunCostUsd(run);
  if (costUsd !== null) {
    return run.authMode === "api-key" ? `$${costUsd.toFixed(2)} API-key usage` : `$${costUsd.toFixed(2)}`;
  }
  if (!live && reportedNoUsage(run)) return NO_USAGE_WORDS;
  // An API-key run that reported tokens is measured; only its price is unknown.
  return run.tokensIn !== null || run.tokensOut !== null
    ? run.authMode === "api-key" ? "price unknown — this provider reports tokens, not prices" : "dollar cost unmeasured — this provider reports tokens, not prices"
    : live
      ? "usage in progress"
      : "unmeasured";
}

/** The spend line, one wording everywhere. */
export function spendLine(summary: RunTally<Run>): string {
  if (summary.invoked.length === 0) return "nothing — no provider was invoked";
  const subscription = summary.measured.filter(one => one.authMode === "subscription");
  const metered = summary.measured.filter(one => one.authMode !== "subscription");
  const subscriptionEquivalent = subscription.reduce((sum, one) => sum + (one.costUsd ?? 0), 0);
  const meteredSpend = metered.reduce((sum, one) => sum + (one.costUsd ?? 0), 0);
  if (subscription.length > 0) {
    const money = [
      ...(metered.length > 0 ? [`$${meteredSpend.toFixed(4)} API-key usage`] : []),
      `$${subscriptionEquivalent.toFixed(4)} API-price equivalent from ${subscription.length} subscription invocation(s) — not an API charge`,
    ].join(" · ");
    const unmeasured = summary.invoked.length - summary.measured.length;
    return `${money} · ${summary.tokens.toLocaleString()} tokens${unmeasured === 0 ? "" : ` · ${unmeasured} invocation(s) unmeasured`}`;
  }
  const dollars = `$${summary.spend.toFixed(4)}`;
  return summary.measured.length === summary.invoked.length
    ? `${dollars} · ${summary.tokens.toLocaleString()} tokens, measured across all ${summary.invoked.length} invocation(s)`
    : `${dollars} measured across ${summary.measured.length}/${summary.invoked.length} invocation(s) — ${summary.invoked.length - summary.measured.length} unmeasured`;
}
