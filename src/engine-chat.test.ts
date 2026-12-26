import { describe, expect, test } from "vitest";
import { leadChatSchema } from "./contracts/engine-api.js";
import { leadChatOf, parseLeadLink } from "./engine-chat.js";
import type { LeadMessage, LeadProposal } from "./store.js";

describe("parseLeadLink", () => {
  test("maps fixed internal task routes to task id and preferred Peek tab", () => {
    expect(parseLeadLink("Inspect diff", "/t/t-review/diff")).toEqual({
      label: "Inspect diff",
      href: "/t/t-review/diff",
      task: "t-review",
      tab: "diff",
    });
    expect(parseLeadLink("Open steps", "/t/t-1/steps#plan")).toEqual({
      label: "Open steps",
      href: "/t/t-1/steps#plan",
      task: "t-1",
      tab: "steps",
    });
    expect(parseLeadLink("Open task", "/t/t-1")).toEqual({
      label: "Open task",
      href: "/t/t-1",
      task: "t-1",
      tab: null,
    });
    expect(parseLeadLink("Result in chat", "/chat?task=t-done&result=2")).toEqual({
      label: "Result in chat",
      href: "/chat?task=t-done&result=2",
      task: "t-done",
      tab: "diff",
    });
    expect(parseLeadLink("Settings", "/settings/lead")).toEqual({
      label: "Settings",
      href: "/settings/lead",
      task: null,
      tab: null,
    });
  });
});

describe("leadChatOf", () => {
  test("an automatic reply keeps its own id and stays above a waiting person", () => {
    const row = { thread: 1, createdAt: "2026-04-12T10:00:00.000Z", activity: null };
    const messages: LeadMessage[] = [
      { ...row, id: 1, turn: 10, role: "operator", text: "Internal", activity: "Automatic update" },
      { ...row, id: 2, turn: null, role: "operator", text: "My question", pending: true },
      { ...row, id: 3, turn: 10, role: "assistant", text: "Needs attention" },
    ];
    const out = leadChatOf({ room: "chat", session: 1, leadName: "Lead", canSend: true, problem: null, project: null,
      messages, proposals: [], decisions: new Map(), pending: null, ask: null, asks: new Map() });
    expect(out.messages).toMatchObject([{ id: 3, automatic: true }, { id: 2, text: "My question" }]);
  });

  test("projects structured ChatCard and confirmable proposals with zero raw HTML", () => {
    const messages: LeadMessage[] = [
      { id: 1, thread: 1, turn: 10, role: "operator", text: "What needs my attention?", activity: null, createdAt: "2026-04-12T10:00:00.000Z" },
      { id: 2, thread: 1, turn: 10, role: "assistant", text: "One task is ready to review.", activity: "read tasks (2s)", createdAt: "2026-04-12T10:00:02.000Z" },
    ];
    const proposals: LeadProposal[] = [
      {
        id: 11,
        thread: 1,
        turn: 10,
        kind: "control",
        payload: {
          control: "card",
          card: {
            version: 1,
            title: "Fleet status",
            asOf: "2026-04-12T10:00:02.000Z",
            repos: ["/projects/shop"],
            blocks: [{ kind: "facts", heading: "Counts", items: [{ label: "Ready", value: "1" }] }],
            buttons: [{ label: "Inspect diff", path: "/t/t-done/diff" }],
            actions: [],
          },
          plain: "Fleet status",
        },
        state: "pending",
        outcome: null,
        ceilingDigest: "c".repeat(64),
        createdAt: "2026-04-12T10:00:02.000Z",
        resolvedAt: null,
        resolvedBy: null,
      },
      {
        id: 12,
        thread: 1,
        turn: 10,
        kind: "task",
        payload: { title: "Add retry tests", goal: "Cover backoff behavior.", repoId: "r1", repo: "/path/shop", checks: "quick" },
        state: "pending",
        outcome: null,
        ceilingDigest: "c".repeat(64),
        createdAt: "2026-04-12T10:00:02.000Z",
        resolvedAt: null,
        resolvedBy: null,
      },
    ];

    const out = leadChatOf({
      room: "chat",
      session: 7,
      repos: ["/projects/shop"],
      leadName: "Lead",
      canSend: true,
      problem: null,
      project: null,
      messages,
      proposals,
      decisions: new Map(),
      pending: null,
      ask: null,
      staleAsk: null,
      asks: new Map(),
      queue: new Map(),
    });

    const parsed = leadChatSchema.safeParse(out);
    expect(parsed.success).toBe(true);
    expect(out.pendingProposals).toBe(1);
    const assistant = out.messages[1]!;
    expect(assistant.cards).toHaveLength(2);
    expect(assistant.cards[0]!.data).toBe(true);
    expect(assistant.cards[0]!.card?.blocks).toEqual([{ kind: "facts", heading: "Counts", items: [{ label: "Ready", value: "1" }] }]);
    expect(JSON.stringify(assistant.cards[0])).not.toContain("/projects/shop");
    expect(assistant.cards[0]!.links[0]).toMatchObject({ task: "t-done", tab: "diff" });
    expect(assistant.cards[1]!.lines.join(" ")).toContain("shop");
    expect(assistant.cards[1]!.data).toBe(false);
    expect(assistant.cards[1]!.primary).toMatchObject({ kind: "confirm", label: "File task", irreversible: false });
    expect(assistant.cards[1]!.lines).toContain("Add retry tests");
  });
});

test("a shortcut reads the current task even outside the visible list and a finished build is not Done", async () => {
  const { flowTaskFixture } = await import("../test/flow-card-task.js");
  const { openStore } = await import("./store.js");
  const store = openStore(":memory:"), now = new Date("2026-10-07T17:00:00Z");
  try {
    const task = flowTaskFixture(store, now);
    const { replyTaskStatus, taskHeadlines } = await import("./lead-reply-status.js");
    const { projectLeadCard } = await import("./engine-chat.js");
    const read = () => {
      const proposal: LeadProposal = { id: 1, thread: 1, turn: 1, kind: "control", state: "pending", payload: { task: task.id, control: "task" },
        outcome: null, createdAt: now.toISOString(), ceilingDigest: "", resolvedBy: null, resolvedAt: null };
      taskHeadlines([proposal], replyTaskStatus(store, [task.repo], now));
      return projectLeadCard(proposal, false, null).taskHeadline;
    };
    expect(read()).toBe("Building");
    task.finish();
    expect(read()).toBe("Ready");
    expect(replyTaskStatus(store, [], now)(task.id)).toBeUndefined();
    store.recordRunCheck(task.run, { status: "failed", exitCode: 1, suites: [] }, now);
    expect(read()).toBe("Failed");
  } finally { store.close(); }

  const { tmpdir } = await import("node:os");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { provableCandidate } = await import("../test/deploy-candidate-fixture.js");
  const { replyTaskStatus } = await import("./lead-reply-status.js");
  const dir = mkdtempSync(join(tmpdir(), "reply-status-"));
  try {
    const file = join(dir, "store.db");
    const { now } = provableCandidate(file, "checkout", "person", undefined, dir);
    const completed = openStore(file);
    try {
      expect(replyTaskStatus(completed, [dir], now, join(dir, "evidence"))("checkout")).toBe("Done");
    } finally { completed.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
