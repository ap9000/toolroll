import { describe, expect, test } from "vitest";
import { formatBuildDebrief } from "./lead-debrief.js";
import { isTransientDiffBloat } from "./evidence.js";

describe("lead-debrief & diff bloat filter", () => {
  test("formatBuildDebrief summarizes what worked, snags, and clear next steps in plain English", () => {
    const text = formatBuildDebrief({
      taskId: "polish-mayhem-spire",
      title: "Polish Mayhem Spire's visuals and game feel",
      runId: 31,
      conclusion: "Polished screens and canvas feedback; 157 tests and build passed.",
      notDone: [
        "Before/after screenshots: sandbox blocked Vite port bind and Chrome startup.",
        "Gemini artwork: CLI prompted for authentication and no API key was set.",
      ],
    });
    expect(text).toContain("Polish Mayhem Spire's visuals and game feel");
    expect(text).toContain("hit 2 snags");
    expect(text).toContain("What landed:");
    expect(text).toContain("What got blocked:");
    expect(text).toContain("1. Before/after screenshots");
    expect(text).toContain("2. Gemini artwork");
    expect(text).toContain("Next steps:");
    expect(text).not.toContain("polish-mayhem-spire");
  });

  test("formatBuildDebrief stays short when there are no snags", () => {
    const text = formatBuildDebrief({
      taskId: "fix-footer",
      title: "Fix footer link",
      runId: 5,
      conclusion: "Updated the footer link and verified tests pass.",
    });
    expect(text).toContain("Fix footer link finished");
    expect(text).toContain("Next steps:");
    expect(text).not.toContain("What got blocked:");
  });

  test("isTransientDiffBloat identifies worktree tmp and npm-cache bloat while keeping source files", () => {
    expect(isTransientDiffBloat("evidence/tmp/v26.0.0-arm64/foo")).toBe(true);
    expect(isTransientDiffBloat("evidence/npm-cache/_cacache/abc")).toBe(true);
    expect(isTransientDiffBloat("node_modules/pkg/index.js")).toBe(true);
    expect(isTransientDiffBloat("src/render/renderer.ts")).toBe(false);
    expect(isTransientDiffBloat("docs/polish/report.md")).toBe(false);
  });
});
