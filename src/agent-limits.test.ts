import { describe, expect, test } from "vitest";
import { formatAgentLimits, formatDurationCompact } from "./agent-limits.js";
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
});
