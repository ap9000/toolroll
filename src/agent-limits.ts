/**
 * Plain-English time, turn, and spend limits for running agents (builder, planner, scout, reviewer),
 * plus compact duration formatting shared with LiveInput wrap-up warnings.
 */

export type AgentBudgetLimits = {
  /** Inactivity watchdog window in milliseconds (reset on output/tool activity). */
  idleTimeoutMs?: number | undefined;
  /** Hard wall-clock deadline in milliseconds (when a hard ceiling applies). */
  timeoutMs?: number | undefined;
  /** Maximum assistant turns (when enforced by harness/LiveInput). */
  maxTurns?: number | undefined;
  /** Spend cap in USD (when a per-run or remaining monthly cap applies). */
  maxBudgetUsd?: number | undefined;
  /** Pacing guidance: "finish" for builds/plans/scouts, "concise" for review/repair. */
  pacing?: "finish" | "concise";
};

/** Compact human duration ("45s", "20m", "1m 30s"). */
export function formatDurationCompact(ms: number): string {
  const totalSeconds = Math.max(1, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

/** Two-line limits and pacing block for an agent's brief; empty when no limits are configured. */
export function formatAgentLimits(limits: AgentBudgetLimits): string {
  const parts: string[] = [];
  if (limits.timeoutMs !== undefined && Number.isFinite(limits.timeoutMs) && limits.timeoutMs > 0) {
    parts.push(`time limit ${formatDurationCompact(limits.timeoutMs)} wall clock`);
  }
  if (limits.idleTimeoutMs !== undefined && Number.isFinite(limits.idleTimeoutMs) && limits.idleTimeoutMs > 0) {
    parts.push(`idle limit ${formatDurationCompact(limits.idleTimeoutMs)} without progress`);
  }
  if (limits.maxTurns !== undefined && Number.isFinite(limits.maxTurns) && limits.maxTurns > 0) {
    parts.push(`turn limit ${Math.floor(limits.maxTurns).toLocaleString("en-US")} turns`);
  }
  if (limits.maxBudgetUsd !== undefined && Number.isFinite(limits.maxBudgetUsd) && limits.maxBudgetUsd > 0) {
    parts.push(`spend cap $${limits.maxBudgetUsd.toFixed(2)}`);
  }
  if (parts.length === 0) return "";
  const guidance = limits.pacing === "concise"
    ? "Keep this pass focused and finish cleanly well before the limit."
    : "Use the time and budget you need to finish cleanly; if you near a limit, stop new work and write your handoff or park cleanly.";
  return `Run limits: ${parts.join(" · ")}.\n${guidance}`;
}
