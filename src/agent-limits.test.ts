import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { claudeBudgetHook, formatAgentLimits, formatDurationCompact, formatLiveBudgetStatus } from "./agent-limits.js";
import { scoutBrief } from "./scout.js";

describe("agent budget limits and duration formatting", () => {
  test("formats compact durations and full agent limits blocks cleanly", () => {
    expect(formatDurationCompact(45_000)).toBe("45s");
    expect(formatDurationCompact(1_200_000)).toBe("20m");
    expect(formatDurationCompact(90_000)).toBe("1m 30s");

    expect(formatAgentLimits({})).toBe("");
    const buildBlock = formatAgentLimits({
      timeoutMs: 1_800_000,
      idleTimeoutMs: 600_000,
      maxTurns: 1_000,
      maxBudgetUsd: 5.5,
      pacing: "finish",
    });
    expect(buildBlock).toContain("Run limits: time limit 30m wall clock · idle limit 10m without progress · turn limit 1,000 turns · spend cap $5.50.");
    expect(buildBlock).toContain("if you near a limit, stop new work and write your handoff or park cleanly.");

    const reviewBlock = formatAgentLimits({ idleTimeoutMs: 300_000, pacing: "concise" });
    expect(reviewBlock).toContain("Run limits: idle limit 5m without progress.");
    expect(reviewBlock).toContain("Keep this pass focused and finish cleanly well before the limit.");
  });

  test("scoutBrief embeds real run limits when supplied and omits the block when absent", () => {
    const withoutLimits = scoutBrief("Check cache", "Measure cache hits", null, "park.json", "report.json", [], true, null);
    expect(withoutLimits).not.toContain("Run limits:");

    const withLimits = scoutBrief("Check cache", "Measure cache hits", null, "park.json", "report.json", [], true, null, true, [], null, {
      idleTimeoutMs: 1_200_000,
      maxTurns: 40,
      maxBudgetUsd: 3,
      pacing: "finish",
    });
    expect(withLimits).toContain("Run limits: idle limit 20m without progress · turn limit 40 turns · spend cap $3.00.");
  });

  test("formatLiveBudgetStatus formats Lead steps and builder/ACP live elapsed + remaining budgets", () => {
    expect(formatLiveBudgetStatus({
      step: 2,
      maxSteps: 8,
      stepLabel: "Step",
      elapsedMs: 35_000,
      remainingMs: 205_000,
      timeUnit: "seconds",
      remainingBudgetUsd: 9.85,
      localTime: "14:30 UTC",
    })).toBe("[Step 2/8 · 35s elapsed · 205s left · $9.85 budget left · 14:30 UTC]");

    expect(formatLiveBudgetStatus({
      step: 7,
      maxSteps: 7,
      stepLabel: "Step",
      budgetReduced: true,
      elapsedMs: 120_000,
      remainingMs: 120_000,
      timeUnit: "seconds",
      localTime: "14:32 UTC",
      note: "final step: reply now without calling tools",
    })).toBe("[Step 7/7 (budget-reduced) · 120s elapsed · 120s left · 14:32 UTC · final step: reply now without calling tools]");

    expect(formatLiveBudgetStatus({
      step: 4,
      maxSteps: 20,
      stepLabel: "Turn",
      elapsedMs: 195_000,
      remainingMs: 1_005_000,
      maxBudgetUsd: 5,
    })).toBe("[Run status: Turn 4/20 · 3m 15s elapsed · 16m 45s left · spend cap $5.00]");

    expect(formatLiveBudgetStatus({
      elapsedMs: 0,
      idleTimeoutMs: 600_000,
      maxSteps: 40,
      stepLabel: "Turn",
    })).toBe("[Run status: turn limit 40 · 0s elapsed · idle limit 10m]");
  });

  test("claudeBudgetHook emits valid PostToolUse JSON with live elapsed/remaining time and rate-limits repeats", () => {
    const tmp = mkdtempSync(join(tmpdir(), "so-budget-hook-"));
    try {
      const startedAtMs = Date.now() - 125_000;
      const hook = claudeBudgetHook({
        startedAtMs,
        timeoutMs: 600_000,
        maxTurns: 40,
        maxBudgetUsd: 4.5,
        intervalSec: 60,
        stampId: "test-run-42",
      });
      const env = { ...process.env, TMPDIR: tmp };
      const firstOut = execFileSync("/bin/sh", ["-c", hook.command], { encoding: "utf8", env }).trim();
      const parsed = JSON.parse(firstOut) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
      expect(parsed.hookSpecificOutput.hookEventName).toBe("PostToolUse");
      expect(parsed.hookSpecificOutput.additionalContext).toMatch(/^\[Run status: 2m \d+s elapsed · 7m \d+s left · turn limit 40 · spend cap \$4\.50\]$/);

      // Immediate second call within intervalSec is throttled to empty output.
      const throttledOut = execFileSync("/bin/sh", ["-c", hook.command], { encoding: "utf8", env }).trim();
      expect(throttledOut).toBe("");

      // Idle-only hook with intervalSec: 0 emits idle limit on every call.
      const idleHook = claudeBudgetHook({
        startedAtMs: Date.now() - 15_000,
        idleTimeoutMs: 300_000,
        intervalSec: 0,
      });
      const idleOut = execFileSync("/bin/sh", ["-c", idleHook.command], { encoding: "utf8", env }).trim();
      const idleParsed = JSON.parse(idleOut) as { hookSpecificOutput: { additionalContext: string } };
      expect(idleParsed.hookSpecificOutput.additionalContext).toMatch(/^\[Run status: \d+s elapsed · idle limit 5m\]$/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
