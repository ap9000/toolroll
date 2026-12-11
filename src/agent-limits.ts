/**
 * Plain-English time, turn, and spend limits for running agents (builder, planner, scout, reviewer, Lead),
 * plus live elapsed/remaining budget status lines (rm-158).
 *
 * Per-agent live signal mechanisms (rm-158):
 * - Turn-by-turn API / protocol agents (Lead direct API, Lead subscription follow-ups, ACP sessions):
 *   append a short live status line to each newly sent user/tool turn without editing earlier messages
 *   (editing earlier messages invalidates Anthropic thinking replay and prompt cache prefixes).
 * - Claude CLI whole-session runs (`provider === "claude"`):
 *   (1) a rate-limited synchronous `PostToolUse` hook (`claudeBudgetHook`) merged into `--settings`
 *       that injects `[Run status: ...]` via `hookSpecificOutput.additionalContext`, and
 *   (2) `LiveInput` (`--input-format stream-json`) appending live elapsed/turn/time/spend status onto
 *       follow-up user frames and pre-cutoff wrap-up warnings.
 * - Other whole-session CLI agents (`codex`, `openrouter` Codex harness, `gemini`, `pi`):
 *   skipped for mid-session injection because hooks are explicitly disabled under Toolroll's build
 *   isolation (`codex` passes `-c features.hooks=false`) or no mid-session status hook is supported;
 *   they receive the opening `formatAgentLimits` block in their brief.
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

export type LiveBudgetStatus = {
  /** Wall-clock elapsed time since the run/turn started, in milliseconds. */
  elapsedMs: number;
  /** Remaining wall-clock time before the hard deadline, in milliseconds (when a hard deadline applies). */
  remainingMs?: number | undefined;
  /** Idle watchdog window in milliseconds (shown when no hard wall-clock deadline applies). */
  idleTimeoutMs?: number | undefined;
  /** Current step or turn number (1-based for Lead steps; 0..N for observed assistant turns). */
  step?: number | undefined;
  /** Maximum steps or turns allowed. */
  maxSteps?: number | undefined;
  /** Label for step/turn progress (defaults to "Step"). */
  stepLabel?: "Step" | "Turn" | undefined;
  /** Whether `maxSteps` was reduced below the normal cap due to remaining spend budget. */
  budgetReduced?: boolean | undefined;
  /** Remaining spend allowance in USD (when a live remaining balance is known, e.g. Lead direct API). */
  remainingBudgetUsd?: number | undefined;
  /** Static spend cap in USD (when only a ceiling is known, e.g. builder runs). */
  maxBudgetUsd?: number | undefined;
  /** Formatted local clock time (e.g. "09:30 PST") when relevant to the agent. */
  localTime?: string | undefined;
  /** Unit style for elapsed/remaining time: "seconds" for short Lead turns, "compact" for longer runs. */
  timeUnit?: "seconds" | "compact" | undefined;
  /** Optional trailing note (e.g. final-step wrap-up instruction). */
  note?: string | undefined;
};

/** Run clock and limit metadata used to emit live budget updates during Claude CLI and ACP runs. */
export type AgentBudgetClock = {
  startedAtMs: number;
  timeoutMs?: number | undefined;
  idleTimeoutMs?: number | undefined;
  maxTurns?: number | undefined;
  maxBudgetUsd?: number | undefined;
  /** Remaining spend allowance in USD derived from settled store spend at run start (JSON-serializable). */
  startingRemainingBudgetUsd?: number | undefined;
  /** Minimum seconds between Claude PostToolUse status emissions (default 60; 0 emits every tool call). */
  intervalSec?: number | undefined;
  /** Stable identifier for the rate-limit stamp file under $TMPDIR (alphanumeric/dash/underscore). */
  stampId?: string | undefined;
};

/** Compact human duration ("45s", "20m", "1m 30s"). */
export function formatDurationCompact(ms: number): string {
  const totalSeconds = Math.max(1, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

function formatElapsedCompact(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds === 0) return "0s";
  return formatDurationCompact(totalSeconds * 1000);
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

/**
 * Single-line live elapsed/remaining budget status appended to a new agent turn (rm-158).
 * Never mutates earlier turns; safe to append as a trailing text block or line.
 */
export function formatLiveBudgetStatus(snapshot: LiveBudgetStatus): string {
  const parts: string[] = [];
  const hasSteps = snapshot.step !== undefined
    && snapshot.maxSteps !== undefined
    && Number.isFinite(snapshot.step)
    && Number.isFinite(snapshot.maxSteps)
    && snapshot.maxSteps > 0;
  if (hasSteps) {
    const label = snapshot.stepLabel ?? "Step";
    const reduced = snapshot.budgetReduced === true ? " (budget-reduced)" : "";
    parts.push(`${label} ${Math.max(0, Math.floor(snapshot.step!))}/${Math.floor(snapshot.maxSteps!)}${reduced}`);
  } else if (snapshot.maxSteps !== undefined && Number.isFinite(snapshot.maxSteps) && snapshot.maxSteps > 0) {
    const unit = (snapshot.stepLabel ?? "Turn").toLowerCase();
    parts.push(`${unit} limit ${Math.floor(snapshot.maxSteps).toLocaleString("en-US")}`);
  }

  const elapsedMs = Number.isFinite(snapshot.elapsedMs) ? Math.max(0, snapshot.elapsedMs) : 0;
  const useSeconds = snapshot.timeUnit === "seconds";
  parts.push(useSeconds ? `${Math.floor(elapsedMs / 1000)}s elapsed` : `${formatElapsedCompact(elapsedMs)} elapsed`);

  if (snapshot.remainingMs !== undefined && Number.isFinite(snapshot.remainingMs)) {
    const remMs = Math.max(0, snapshot.remainingMs);
    if (useSeconds) {
      parts.push(`${Math.ceil(remMs / 1000)}s left`);
    } else {
      parts.push(remMs <= 0 ? "0s left" : `${formatDurationCompact(remMs)} left`);
    }
  } else if (snapshot.idleTimeoutMs !== undefined && Number.isFinite(snapshot.idleTimeoutMs) && snapshot.idleTimeoutMs > 0) {
    parts.push(`idle limit ${formatDurationCompact(snapshot.idleTimeoutMs)}`);
  }

  if (snapshot.remainingBudgetUsd !== undefined && Number.isFinite(snapshot.remainingBudgetUsd)) {
    parts.push(`$${Math.max(0, snapshot.remainingBudgetUsd).toFixed(2)} budget left`);
  } else if (snapshot.maxBudgetUsd !== undefined && Number.isFinite(snapshot.maxBudgetUsd) && snapshot.maxBudgetUsd > 0) {
    parts.push(`spend cap $${snapshot.maxBudgetUsd.toFixed(2)}`);
  }

  if (snapshot.localTime !== undefined && snapshot.localTime !== "") {
    parts.push(snapshot.localTime);
  }
  if (snapshot.note !== undefined && snapshot.note !== "") {
    parts.push(snapshot.note);
  }

  return hasSteps && (snapshot.stepLabel ?? "Step") === "Step"
    ? `[${parts.join(" · ")}]`
    : `[Run status: ${parts.join(" · ")}]`;
}

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * Claude CLI live budget signal (rm-158): a rate-limited synchronous PostToolUse hook that computes real
 * elapsed wall-clock time (and remaining deadline when bounded) with pure POSIX `sh` arithmetic against
 * `$(date +%s)` and injects `[Run status: ...]` via `hookSpecificOutput.additionalContext`.
 *
 * Uses only validated integers/numeric ceilings (no untrusted text) and stores its throttle timestamp under
 * `${TMPDIR:-/tmp}`, so it needs no extra sandbox grants and never fails a tool call.
 */
export function claudeBudgetHook(clock: AgentBudgetClock): { type: "command"; command: string } {
  const startSec = Math.max(0, Math.floor(clock.startedAtMs / 1000));
  const timeoutSec = clock.timeoutMs !== undefined && Number.isFinite(clock.timeoutMs) && clock.timeoutMs > 0
    ? Math.max(1, Math.round(clock.timeoutMs / 1000))
    : 0;
  const intervalSec = clock.intervalSec !== undefined && Number.isFinite(clock.intervalSec) && clock.intervalSec >= 0
    ? Math.floor(clock.intervalSec)
    : 60;
  const safeId = (clock.stampId ?? String(startSec)).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) || String(startSec);

  const tailParts: string[] = [];
  if (timeoutSec === 0 && clock.idleTimeoutMs !== undefined && Number.isFinite(clock.idleTimeoutMs) && clock.idleTimeoutMs > 0) {
    tailParts.push(`idle limit ${formatDurationCompact(clock.idleTimeoutMs)}`);
  }
  if (clock.maxTurns !== undefined && Number.isFinite(clock.maxTurns) && clock.maxTurns > 0) {
    tailParts.push(`turn limit ${Math.floor(clock.maxTurns)}`);
  }
  if (clock.maxBudgetUsd !== undefined && Number.isFinite(clock.maxBudgetUsd) && clock.maxBudgetUsd > 0) {
    tailParts.push(`spend cap $${clock.maxBudgetUsd.toFixed(2)}`);
  }
  const staticTail = tailParts.length === 0 ? "" : ` · ${tailParts.join(" · ")}`;

  const throttle = intervalSec > 0
    ? [
        `stamp="\${TMPDIR:-/tmp}/so-budget-${safeId}.ts"`,
        `prev=0; [ -r "$stamp" ] && read -r prev < "$stamp" 2>/dev/null`,
        `case "$prev" in ""|*[!0-9]*) prev=0 ;; esac`,
        `[ "$((now - prev))" -lt ${intervalSec} ] && exit 0`,
        `printf '%s\\n' "$now" > "$stamp" 2>/dev/null`,
      ].join("; ")
    : "";

  const fmtFn = `fmt() { s=$1; if [ "$s" -lt 60 ]; then printf '%ss' "$s"; elif [ "$((s % 60))" -eq 0 ]; then printf '%sm' "$((s / 60))"; else printf '%sm %ss' "$((s / 60))" "$((s % 60))"; fi; }`;
  const remBlock = timeoutSec > 0
    ? `rem=$((${timeoutSec} - el)); [ "$rem" -lt 0 ] && rem=0; body="$(fmt "$el") elapsed · $(fmt "$rem") left"`
    : `body="$(fmt "$el") elapsed"`;

  const command = [
    `now=$(date +%s 2>/dev/null) || exit 0`,
    ...(throttle === "" ? [] : [throttle]),
    `el=$((now - ${startSec})); [ "$el" -lt 0 ] && el=0`,
    fmtFn,
    remBlock,
    `printf '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"[Run status: %s%s]"}}\\n' "$body" ${shellQuote(staticTail)}`,
  ].join("; ");

  return { type: "command", command };
}
