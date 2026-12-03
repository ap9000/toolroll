import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { TaskOverviewCard, TaskOverviewCardBody, type WebTaskOverview } from "./ui/task-overview-card.js";

describe("TaskOverviewCard", () => {
  test("renders nothing during SSR when no initial overview is supplied", () => {
    const html = renderToStaticMarkup(createElement(TaskOverviewCard, { taskId: "t-1" }));
    expect(html).toBe("");
  });

  test("renders live Now Doing strip and checklist items", () => {
    const overview: WebTaskOverview = {
      version: 1,
      taskId: "t-live",
      title: "Live build",
      project: "toolroll",
      state: "running",
      runId: 44,
      nowDoing: {
        phase: "building",
        label: "Running npm test",
        detail: "Building",
        agent: "codex",
        model: "gpt-6-astra",
        startedAt: "2026-12-02T11:38:00.000Z",
        elapsedSec: 124,
        filesEdited: 8,
        activeStep: "Running npm test",
      },
      checklist: {
        done: 2,
        total: 4,
        items: [
          { text: "Audit screens", status: "done" },
          { text: "Run tests", status: "active" },
        ],
      },
      summary: null,
      snags: [],
      nextSteps: [],
    };
    const html = renderToStaticMarkup(createElement(TaskOverviewCardBody, { overview }));
    expect(html).toContain("Running npm test");
    expect(html).toContain("codex · gpt-6-astra");
    expect(html).toContain("8 files");
    expect(html).toContain("2m 4s");
    expect(html).toContain("Progress");
    expect(html).toContain("2/4");
    expect(html).toContain("Audit screens");
  });

  test("renders completion overview with diff stats, bloat badge, plain-English snags, and next step buttons", () => {
    const overview: WebTaskOverview = {
      version: 1,
      taskId: "polish-mayhem-spire-s-visuals-and-game-feel",
      title: "Polish visuals",
      project: "mayhem-spire",
      state: "done",
      runId: 31,
      nowDoing: null,
      checklist: null,
      summary: {
        headline: "Polished combat HUD and hit-stop across 11 source files.",
        shippedBullets: ["Raised HUD contrast", "Tuned hit-stop timing"],
        verificationLine: "vitest passed (42/42)",
        sourceFilesCount: 11,
        additions: 339,
        deletions: 26,
        hiddenBloatCount: 748,
      },
      snags: [
        {
          kind: "browser",
          title: "Browser preview & screenshots blocked in sandbox",
          detail: "Headless Chrome could not bind localhost inside the sandbox.",
          rawRequirement: "c4-visual-playthrough",
        },
      ],
      nextSteps: [
        {
          id: "review-diff",
          label: "Review 11 changed files",
          description: "Inspect the source diff.",
          kind: "diff",
          primary: true,
          prefill: null,
        },
        {
          id: "send-back",
          label: "Send back with follow-up",
          description: "Request revisions.",
          kind: "send-back",
          primary: false,
          prefill: "Verify 1280x720 spacing",
        },
      ],
    };
    const html = renderToStaticMarkup(createElement(TaskOverviewCardBody, { overview }));
    expect(html).toContain("What landed");
    expect(html).toContain("11 files");
    expect(html).toContain("+339");
    expect(html).toContain("−26");
    expect(html).toContain("748 temp files hidden");
    expect(html).toContain("Snags hit");
    expect(html).toContain("Browser preview &amp; screenshots blocked in sandbox");
    expect(html).not.toContain("c4-visual-playthrough");
    expect(html).toContain("Next steps");
    expect(html).toContain("Review 11 changed files");
    expect(html).toMatch(/class="k-btn k-btn-primary k-btn-sm"[^>]*data-overview-step=/);
    expect(html).toContain("Send back with follow-up");
  });
});
