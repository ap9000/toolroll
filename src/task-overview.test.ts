import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createLiveRecorder, extractChecklistItems, parseLiveRecord } from "./live-records.js";
import { clearPreRunPhase, getPreRunPhase, recordPreRunPhase } from "./pre-run-phase.js";
import { openStore } from "./store.js";
import { taskOverviewOf } from "./task-overview.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("Wave 1: live checklists, pre-run phases, and TaskOverview", () => {
  test("extractChecklistItems parses Claude TodoWrite and Codex plan_update and preserves through parseLiveRecord", () => {
    const rec = createLiveRecorder({ base: "/repo", commands: true });
    const claudeEvents = rec.observe({
      type: "assistant",
      message: {
        content: [{
          type: "tool_use",
          id: "call_todo_1",
          name: "TodoWrite",
          input: {
            todos: [
              { content: "Audit screens", status: "completed" },
              { content: "Polish HUD contrast", activeForm: "Polishing HUD contrast", status: "in_progress" },
              { content: "Capture screenshots", status: "pending" },
            ],
          },
        }],
      },
    });
    expect(claudeEvents).toHaveLength(1);
    const step = claudeEvents[0]!;
    expect(step.k).toBe("step");
    if (step.k === "step") {
      expect(step.kind).toBe("plan");
      expect(step.target).toBe("1/3 · Polishing HUD contrast");
      expect(step.checklist).toEqual([
        { text: "Audit screens", status: "done" },
        { text: "Polishing HUD contrast", status: "active" },
        { text: "Capture screenshots", status: "todo" },
      ]);
      const roundTripped = parseLiveRecord(JSON.stringify(step));
      expect(roundTripped).toEqual(step);
    }

    const codexItems = extractChecklistItems({
      plan: [
        { step: "Run baseline tests", status: "done" },
        { step: "Fix styles", status: "in_progress" },
      ],
    });
    expect(codexItems).toEqual([
      { text: "Run baseline tests", status: "done" },
      { text: "Fix styles", status: "active" },
    ]);
  });

  test("pre-run phase tracker surfaces worktree setup phase in TaskOverview before a run row exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "tr-overview-"));
    tempDirs.push(dir);
    const store = openStore(join(dir, "orders.db"));
    const now = new Date("2026-12-02T12:00:00.000Z");
    const repo = join(dir, "demo-repo");
    store.createTask({ id: "t-start", title: "Polish demo app" }, now);
    const ref = store.refFor("built-in", "t-start");
    store.placeTask(ref.id, repo, {}, now);
    store.handle.prepare(
      "INSERT INTO task_scope (task_id, goal, touches, proposed_at, digest, approved_at, approved_by, approved_digest) VALUES (?, ?, '[]', ?, ?, ?, ?, ?)",
    ).run("t-start", "Polish UI", now.toISOString(), "a".repeat(64), now.toISOString(), "alex", "a".repeat(64));

    recordPreRunPhase("t-start", "preparing-worktree", "Preparing git worktree (demo-repo)", "Checking out branch", now);
    expect(getPreRunPhase("t-start", now)?.phase).toBe("preparing-worktree");

    const overview = taskOverviewOf(store, "t-start", {
      evidenceRoot: join(dir, "evidence"),
      now: new Date(now.getTime() + 12_000),
      access: { principal: "operator", repos: [repo], includeUnplaced: true, viewer: "alex" },
    });
    expect(overview).not.toBeNull();
    expect(overview!.nowDoing).toMatchObject({
      phase: "preparing-worktree",
      label: "Preparing git worktree (demo-repo)",
      detail: "Checking out branch",
      elapsedSec: 12,
    });

    clearPreRunPhase("t-start");
    store.close();
  });
});
