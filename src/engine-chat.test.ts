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
    const { replyTaskStatus, taskHeadlines, REPLY_TASK_FINGERPRINT } = await import("./lead-reply-status.js");
    const { projectLeadCard } = await import("./engine-chat.js");
    const { approve, propose } = await import("./scope.js");
    const fingerprint = store.handle.prepare(`WITH cards AS (SELECT NULL AS outcome_json, 'control' AS kind,
      json_object('task', ?) AS payload_json) SELECT ${REPLY_TASK_FINGERPRINT} AS tasks`);
    const stamp = (id = task.id) => fingerprint.get(id, null, null, JSON.stringify([task.repo]))?.["tasks"];
    const read = (id = task.id, repos = [task.repo], root?: string) => {
      const proposal: LeadProposal = { id: 1, thread: 1, turn: 1, kind: "control", state: "pending", payload: { task: id, control: "task" },
        outcome: null, createdAt: now.toISOString(), ceilingDigest: "", resolvedBy: null, resolvedAt: null };
      taskHeadlines([proposal], replyTaskStatus(store, repos, now, root));
      return projectLeadCard(proposal, false, null);
    };
    expect(read().taskHeadline).toBe("Building");
    expect(read()).not.toHaveProperty("taskNeed");
    const { leadChatVersion } = await import("./server/chat-projection.js");
    const { WorkspaceDeltaTracker } = await import("./server/live-deltas.js");
    const tracker = new WorkspaceDeltaTracker(store);
    const working = stamp();
    const question = task.question();
    store.handle.prepare("UPDATE decision SET options=json_set(options,'$[1].reversible',json('false')) WHERE id=?").run(question);
    store.handle.prepare("INSERT INTO run(task_ref,lease_id,runner,role,started_at,finished_at,outcome) VALUES (?, 'review', 'builder','reviewer',?,?,'built')")
      .run(task.ref, now.toISOString(), now.toISOString());
    const asking = stamp();
    expect(asking).not.toBe(working);
    expect(read()).toMatchObject({ taskHeadline: "Needs you", taskNeed: {
      sentence: "Use banker's rounding for refunds too?", action: "Answer the question",
    } });
    const receipt: LeadProposal = { id: 2, thread: 1, turn: 1, kind: "task", state: "confirmed", payload: { title: "Checkout" },
      outcome: { taskId: task.id }, createdAt: now.toISOString(), ceilingDigest: "", resolvedBy: "alex", resolvedAt: now.toISOString() };
    taskHeadlines([receipt], replyTaskStatus(store, [task.repo], now));
    expect(projectLeadCard(receipt, false, null)).toMatchObject({ label: "Fix checkout rounding", taskNeed: read().taskNeed });
    const version = () => leadChatVersion({ messages: [], proposals: [receipt], coordinatorProposals: [], decisions: new Map(),
      pending: null, recent: [], focusTask: null });
    const { stepCardsOf } = await import("./engine-reads.js");
    const steps = { store, family: store.taskFamilyOf(task.id, [task.repo], false)!, now, evidenceRoot: task.repo,
      access: { principal: "operator" as const, repos: [task.repo] } };
    expect(stepCardsOf(steps)).not.toHaveProperty("question");
    expect(stepCardsOf({ ...steps, includeQuestion: true }).question).toMatchObject({ id: question,
      options: [{ id: "yes", reversible: true }, { id: "no", reversible: false }] });
    const initial = version();
    const shortcut: LeadProposal = { ...receipt, kind: "control", state: "pending", payload: { control: "task", task: task.id }, outcome: null };
    expect(projectLeadCard(shortcut, true, null)).toMatchObject({ label: "Fix checkout rounding", taskCurrent: task.id,
      taskNeed: { destination: "answer-decision", decision: question } });
    store.handle.prepare("UPDATE task SET title=? WHERE id=?").run("Round refunds", task.id);
    taskHeadlines([receipt], replyTaskStatus(store, [task.repo], now));
    expect(version()).not.toBe(initial);
    expect(stamp()).not.toBe(asking);
    for (const words of ["password=hunter", "API_key: example", "Authorization: Bearer private", "curl -H example", '{"command":"internal"}', "token: private"]) {
      store.handle.prepare("UPDATE decision SET question=? WHERE id=?").run(words, question);
      expect(read().taskNeed?.sentence).toBe("Answer the question so the work can continue.");
    }
    taskHeadlines([receipt], replyTaskStatus(store, [], now));
    expect(projectLeadCard(receipt, false, null)).not.toHaveProperty("taskNeed");
    expect(receipt.taskHeadline).toBeUndefined();
    expect(read(task.id, [])).not.toHaveProperty("taskNeed");
    const beforeAnswer = stamp();
    expect(store.answerDecision({ id: question, choice: "yes", by: "alex", via: "web" }, now).ok).toBe(true);
    expect(stamp()).not.toBe(beforeAnswer);
    expect(read()).not.toHaveProperty("taskNeed");
    expect(stepCardsOf({ ...steps, includeQuestion: true })).not.toHaveProperty("question");
    const settled: LeadProposal = { ...receipt, kind: "hold", payload: { task: task.id } };
    taskHeadlines([settled], replyTaskStatus(store, [task.repo], now));
    expect(projectLeadCard(settled, true, null).label).toBe("Round refunds");
    task.finish();
    expect(read().taskHeadline).toBe("Ready");
    expect(read()).not.toHaveProperty("taskNeed");
    const changed = (write: () => void) => {
      const before = stamp();
      tracker.chatChanged(null, now);
      write();
      expect(tracker.chatChanged(null, now)).toBe(true);
      expect(stamp()).not.toBe(before);
    };
    changed(() => store.saveProofVerdict(task.run, "verified", [], now));
    expect(read(task.id, [task.repo], task.repo)).toMatchObject({ taskHeadline: "Needs you", taskNeed: {
      sentence: "The check result couldn't be read. Run checks on it, or open the result to see why.", action: "Open result",
    } });
    changed(() => store.acceptProof(task.run, "alex", null, now));
    changed(() => store.handle.prepare(`INSERT INTO finding(family_root,task_id,repo,source,summary,action,state,sent_by,sent_at)
      VALUES (?,?,?,'person','Rounding','Check totals','with-person','alex',?)`).run(task.id, task.id, task.repo, now.toISOString()));
    changed(() => store.handle.prepare(`INSERT INTO finding_answer(finding,round,run,answer,detail,at)
      VALUES (1,1,?,'accepted','Checked',?)`).run(task.run, now.toISOString()));
    changed(() => store.handle.prepare("UPDATE finding SET state='closed' WHERE id=1").run());
    store.recordRunCheck(task.run, { status: "failed", exitCode: 1, suites: [] }, now);
    expect(read().taskHeadline).toBe("Failed");
    expect(read()).not.toHaveProperty("taskNeed");

    const id = "refunds";
    store.createTask({ id, title: "Round refunds" }, now);
    const ref = store.refFor("built-in", id).id;
    store.placeTask(ref, task.repo, {}, now);
    const plan = propose(store, { taskId: id, goal: "Round refunds", now });
    const waiting = stamp(id);
    expect(read(id)).toMatchObject({ taskHeadline: "Needs you", taskNeed: {
      sentence: "Review the plan and approve it to start.", action: "Review plan",
    } });
    expect(approve(store, id, "alex", now, plan.digest, task.password).ok).toBe(true);
    expect(stamp(id)).not.toBe(waiting);
    expect(read(id)).not.toHaveProperty("taskNeed");
    const hold = { taskRef: ref, ownerKind: "backoff" as const, ownerId: "fixture", until: null };
    const approved = stamp(id);
    store.holdOwned({ ...hold, reason: "Retry later" }, now);
    const held = stamp(id);
    expect(held).not.toBe(approved);
    store.holdOwned({ ...hold, reason: "Check the connection" }, now);
    expect(stamp(id)).not.toBe(held);
    store.releaseOwnedHold(hold.ownerKind, hold.ownerId);
    expect(stamp(id)).toBe(approved);

    const brief = store.saveArtifact({ run: task.run, kind: "revision-brief", key: "revision.md", bytesOriginal: 1,
      bytesStored: 1, truncated: false, sha256: "b".repeat(64), capture: "revision" }, now);
    changed(() => store.markRevision(ref, task.id, brief));
    expect(read().taskCurrent).toBe(id);
    expect(read(id).taskCurrent).toBe(id);
    changed(() => store.setTaskState(id, "running", now));
    const child = stamp(id);
    store.handle.prepare("UPDATE task SET title='Refund policy' WHERE id=?").run(task.id);
    expect(stamp(id)).not.toBe(child);
    store.handle.prepare("UPDATE task_ref SET repo='/other' WHERE id=?").run(ref);
    const hidden = stamp(id), visible = stamp();
    store.setTaskState(id, "cancelled", now);
    expect(stamp(id)).toBe(hidden);
    expect(stamp()).toBe(visible);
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
      expect(replyTaskStatus(completed, [dir], now, join(dir, "evidence"))("checkout")?.taskHeadline).toBe("Done");
    } finally { completed.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
