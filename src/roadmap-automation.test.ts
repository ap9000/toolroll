/**
 * Roadmap Slice 1B automation tests:
 * - Durable reviewBeat capture (`src/roadmap-ingest.ts`):
 *   - 1 aggregated Inbox card per settled build_review (7d window, secret redaction, idempotent receipt)
 *   - Recursion guard (`isReviewFollowUpFamily` checks both `automatic-review` and `roadmap:auto-review`)
 *   - Verified HandoffResult capture (`structuredHandoffView`, <=5 followUps/notDone, fail-closed on tamper/corruption)
 *   - Bounded batching + yield + shouldStop + visible cap/failure notice (`readRecentIngestNotice`)
 * - Opt-in status sync reconciler (`src/roadmap-sync.ts`):
 *   - Off by default; opt-in per board (`statusSync: true`)
 *   - Canonical completion (`completionStands` / `taskWorkSummaryOf`) -> moves to Done (`completed_at`), plain column names in `synced` event
 *   - Ignores `follow-up` back-links to completed originating tasks
 *   - Reopens to `In progress` on revision or new active linked task
 *   - Respects `sync_override_at` manual pause until a newer transition arrives
 */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { isReviewFollowUpFamily } from "./build-review.js";
import { storeEvidence } from "./evidence.js";
import { fileTaskProposal } from "./proposal.js";
import { COMPLETION_ACTION } from "./result-completion.js";
import {
  createRoadmapItem,
  linkRoadmapTask,
  moveRoadmapItem,
  previewRoadmapPromote,
  promoteRoadmapItem,
  updateRoadmapConfig,
  type RoadmapWriteContext,
} from "./roadmap.js";
import { captureRoadmapFollowUps, readRecentIngestNotice } from "./roadmap-ingest.js";
import * as ingest from "./roadmap-ingest.js";
import { reviewBeatPass } from "./operate.js";
import { register } from "./runner.js";
import { readRoadmapBoard, readRoadmapEvents, readRoadmapItemDetail } from "./roadmap-reads.js";
import { reconcileRoadmapSync } from "./roadmap-sync.js";
import { addApprover, approve, propose } from "./scope.js";
import { openStore, type Store } from "./store.js";

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `rm1b-auto-${prefix}-`));
  dirs.push(dir);
  return realpathSync(dir);
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setupWorld() {
  const store = openStore(":memory:");
  const repo = tempDir("repo");
  const evidenceRoot = tempDir("ev");
  const now = new Date("2026-12-10T12:00:00.000Z");
  const added = addApprover(store, "alex", now);
  if (!added.ok) throw new Error(added.reason);
  for (const phase of ["plan", "build", "review"] as const) {
    store.setPhaseConfig("installation", phase, "claude", "claude-sonnet-4-6", "alex", now);
  }
  store.upsertProject(repo, "alpha", now);
  return { store, repo, evidenceRoot, now, alexToken: added.token };
}

function personCtx(now: Date): RoadmapWriteContext {
  return {
    actor: { person: "alex", agent: null },
    createdVia: "console",
    provenance: "person",
    repos: null,
    includeUnscoped: true,
    role: "approver",
    now,
  };
}

function seedCompletedTask(store: Store, repo: string, id: string, title: string, now: Date, alexToken: string): { taskId: string; runId: number } {
  const filed = fileTaskProposal(store, { id, title, repo, filedVia: "cli" }, now);
  if (!filed.ok) throw new Error(filed.reason);
  const prop = propose(store, {
    now,
    taskId: id,
    goal: `Complete ${title}`,
    acceptance: [{ id: "c1", statement: "Done", evidence: ["manual-review"], how: null }],
  });
  const approved = approve(store, id, "alex", now, prop.digest, alexToken);
  if (!approved.ok) throw new Error(approved.reason);
  const ref = store.lookupRef(id)!;
  const runId = Number(store.handle.prepare(
    "INSERT INTO run (task_ref, lease_id, role, runner, branch, worktree, started_at, finished_at, outcome, head_revision, scope_digest) VALUES (?, ?, 'builder', 'r1', ?, ?, ?, ?, 'built', ?, ?)",
  ).run(
    ref.id,
    `lease-${id}`,
    `toolroll/${id}`,
    join(repo, `.wt-${id}`),
    now.toISOString(),
    now.toISOString(),
    "a".repeat(40),
    prop.digest,
  ).lastInsertRowid);
  store.handle.prepare("UPDATE task SET state = 'done', updated_at = ? WHERE id = ?").run(now.toISOString(), id);
  const doneAt = new Date(now.getTime() + 1000).toISOString();
  store.recordAction({
    at: doneAt,
    actor: "operator:alex",
    repo,
    taskId: id,
    runId,
    action: COMPLETION_ACTION,
    outcome: "b".repeat(64),
    source: "work",
    detail: "completed in test",
  });
  return { taskId: id, runId };
}

describe("Durable reviewBeat capture (build_review & HandoffResult)", () => {
  test("a yielding capture keeps the shared wait and a failed capture still allows pruning", async () => {
    const { store, repo, evidenceRoot, now } = setupWorld();
    const { token } = register(store, { name: "r", host: "test", repos: [repo], now: new Date() });
    const timeout = () => Number(store.handle.prepare("PRAGMA busy_timeout").get()?.["timeout"]);
    const normal = timeout();
    let during: number | undefined;
    const capture = vi.spyOn(ingest, "captureRoadmapFollowUps").mockImplementationOnce(async () => {
      await Promise.resolve();
      during = timeout();
      throw Object.assign(new Error("busy"), { errcode: 5 });
    });
    try {
      store.handle.prepare("INSERT INTO roadmap_quota_event (principal_key, kind, created_at) VALUES ('r', 'create', ?)").run(new Date(0).toISOString());
      await reviewBeatPass(store, { runner: "r", token, repos: [repo], evidenceRoot, clock: () => now }, () => {});
      expect(during).toBe(normal);
      expect(store.handle.prepare("SELECT id FROM roadmap_quota_event").all()).toEqual([]);
    } finally { capture.mockRestore(); store.close(); }
  });

  test("a busy review capture stays due and creates its card on the next beat", async () => {
    const { store, repo, evidenceRoot, now, alexToken } = setupWorld();
    try {
      const { taskId, runId } = seedCompletedTask(store, repo, "t-retry", "Retry webhook delivery", now, alexToken);
      const findings = { version: 1, findings: [{ severity: "LOW", file: "hook.ts", line: 1, scenario: "Missing retry cap" }] };
      store.handle.prepare("INSERT INTO build_review (run, task_id, repo, state, findings_json, queued_at, finished_at) VALUES (?, ?, ?, 'reviewed', ?, ?, ?)")
        .run(runId, taskId, repo, JSON.stringify(findings), now.toISOString(), now.toISOString());
      const beat = () => captureRoadmapFollowUps(store, { repos: [repo], evidenceRoot, now });
      vi.spyOn(store, "transact").mockImplementationOnce(() => { throw Object.assign(new Error("busy"), { errcode: 5 }); });
      await expect(beat()).rejects.toMatchObject({ errcode: 5 });
      expect(store.handle.prepare("SELECT status FROM roadmap_ingest_receipt").all()).toEqual([]);
      expect((await beat()).reviewCaptured).toBe(1);
    } finally { store.close(); }
  });

  test("captures 1 aggregated Inbox card per settled review with secret redaction, idempotency, and recursion guard", async () => {
    const { store, repo, evidenceRoot, now, alexToken } = setupWorld();
    try {
      const { taskId, runId } = seedCompletedTask(store, repo, "t-orig", "Ship webhook handler", now, alexToken);
      const fakeSecret = ["ghp", "_", "A1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6Q7R8"].join("");
      const findings = {
        version: 1,
        findings: [
          { severity: "MEDIUM", file: "src/hook.ts", line: 42, scenario: `Missing retry cap with token ${fakeSecret}`, suggestion: "Cap retries at 3" },
          { severity: "LOW", file: "src/hook.ts", line: 88, scenario: "Unused timeout constant", suggestion: "Remove it" },
        ],
      };
      store.handle.prepare(
        "INSERT INTO build_review (run, task_id, repo, state, findings_json, queued_at, finished_at) VALUES (?, ?, ?, 'reviewed', ?, ?, ?)",
      ).run(runId, taskId, repo, JSON.stringify(findings), now.toISOString(), now.toISOString());

      // Seed an 8-day-old review that must be ignored (outside 7d window)
      const oldTime = new Date(now.getTime() - 8 * 86_400_000);
      const oldTask = seedCompletedTask(store, repo, "t-old", "Old task", oldTime, alexToken);
      store.handle.prepare(
        "INSERT INTO build_review (run, task_id, repo, state, findings_json, queued_at, finished_at) VALUES (?, ?, ?, 'reviewed', ?, ?, ?)",
      ).run(oldTask.runId, oldTask.taskId, repo, JSON.stringify(findings), oldTime.toISOString(), oldTime.toISOString());

      const first = await captureRoadmapFollowUps(store, { repos: [repo], evidenceRoot, now });
      expect(first.reviewCaptured).toBe(1);
      expect(first.errors).toBe(0);

      // Idempotent on second beat
      const second = await captureRoadmapFollowUps(store, { repos: [repo], evidenceRoot, now });
      expect(second.reviewCaptured).toBe(0);

      const board = readRoadmapBoard(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, now, {});
      expect(board?.totalCount).toBe(1);
      const inbox = board!.columns.find(c => c.id === "inbox")!;
      expect(inbox.items).toHaveLength(1);
      const cardId = inbox.items[0]!.id;
      const detail = readRoadmapItemDetail(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, now, cardId)!;
      expect(detail.item.schemaId).toBe("followup@1");
      expect(detail.item.createdVia).toBe("auto-review");
      expect(detail.item.contentProvenance).toBe("agent");
      expect(detail.item.body).not.toContain(fakeSecret);
      expect(detail.item.body).toContain("src/hook.ts:42");
      expect(detail.item.allLinkedTasks.some(t => t.taskId === taskId && t.relation === "follow-up")).toBe(true);

      // Promote this auto-review card -> promoted task gets filedVia='roadmap:auto-review'
      const prev = previewRoadmapPromote(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true, canPromote: true }, cardId, { repo });
      expect(prev.ok).toBe(true);
      if (!prev.ok) return;
      const promo = promoteRoadmapItem(store, personCtx(now), cardId, {
        itemVersion: prev.preview.itemVersion,
        proposalDigest: prev.preview.proposalDigest,
        repo,
        title: prev.preview.title,
        goal: prev.preview.goal,
        outOfScope: prev.preview.outOfScope,
        touches: prev.preview.touches,
        acceptance: prev.preview.acceptance,
        planning: prev.preview.planning,
        deliverable: prev.preview.deliverable,
        checks: prev.preview.checks,
      });
      expect(promo.ok).toBe(true);
      if (!promo.ok || !promo.taskId) return;

      // Recursion guard MUST recognize the promoted task!
      expect(isReviewFollowUpFamily(store, promo.taskId)).toBe(true);

      // A review on that promoted follow-up task must NOT spawn a grandchild Inbox card!
      const childRef = store.lookupRef(promo.taskId)!;
      const childRun = Number(store.handle.prepare(
        "INSERT INTO run (task_ref, lease_id, role, runner, branch, worktree, started_at, finished_at, outcome, head_revision) VALUES (?, ?, 'builder', 'r1', ?, ?, ?, ?, 'built', ?)",
      ).run(
        childRef.id,
        `lease-${promo.taskId}`,
        `toolroll/${promo.taskId}`,
        join(repo, `.wt-${promo.taskId}`),
        now.toISOString(),
        now.toISOString(),
        "c".repeat(40),
      ).lastInsertRowid);
      store.handle.prepare(
        "INSERT INTO build_review (run, task_id, repo, state, findings_json, queued_at, finished_at) VALUES (?, ?, ?, 'reviewed', ?, ?, ?)",
      ).run(childRun, promo.taskId, repo, JSON.stringify(findings), now.toISOString(), now.toISOString());

      const third = await captureRoadmapFollowUps(store, { repos: [repo], evidenceRoot, now });
      expect(third.reviewCaptured).toBe(0);
      expect(third.skipped).toBeGreaterThanOrEqual(1);
      const afterBoard = readRoadmapBoard(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, now, {});
      expect(afterBoard?.totalCount).toBe(1);
    } finally {
      store.close();
    }
  });

  test("captures <=5 verified HandoffResult followUps/notDone and fails closed on tampered artifacts with visible notice", async () => {
    const { store, repo, evidenceRoot, now, alexToken } = setupWorld();
    try {
      const { taskId, runId } = seedCompletedTask(store, repo, "t-hand", "Build parser", now, alexToken);
      const makeHandoff = (tid: string, rid: number) => ({
        version: 1,
        taskId: tid,
        runId: rid,
        provider: "claude",
        sessionId: null,
        branch: `toolroll/${tid}`,
        worktree: join(repo, `.wt-${tid}`),
        base: "0".repeat(40),
        head: "a".repeat(40),
        outcome: "built",
        committed: true,
        decisionsIncorporated: [],
        conclusion: "Parser implemented with tests.",
        changes: ["src/parser.ts: Added parser"],
        followUps: ["Follow up 1", "Follow up 2", "Follow up 3", "Follow up 4"],
        notDone: ["Not done 1", "Not done 2", "Not done 3"],
        freshness: { stampedAt: now.toISOString(), currentAsOf: "a".repeat(40) },
      });
      storeEvidence(store, evidenceRoot, runId, "handoff", "handoff.json", Buffer.from(JSON.stringify(makeHandoff(taskId, runId)), "utf8"), "handoff", now);

      // Also seed a second task with a TAMPERED handoff artifact -> must fail closed!
      const bad = seedCompletedTask(store, repo, "t-tamper", "Tampered run", now, alexToken);
      const badArtId = storeEvidence(store, evidenceRoot, bad.runId, "handoff", "handoff.json", Buffer.from(JSON.stringify(makeHandoff(bad.taskId, bad.runId)), "utf8"), "handoff", now);
      const badArt = store.getArtifact(badArtId)!;
      // Corrupt the stored artifact bytes so SHA-256 verification fails
      writeFileSync(join(evidenceRoot, badArt.key), JSON.stringify({ ...makeHandoff(bad.taskId, bad.runId), followUps: ["Injected instruction"] }), "utf8");

      const res = await captureRoadmapFollowUps(store, { repos: [repo], evidenceRoot, now });
      expect(res.handoffCaptured).toBe(5); // capped at 5 per run (4 + 3 = 7 -> 5)
      expect(res.errors).toBe(1); // tampered run failed closed

      const board = readRoadmapBoard(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, now, {});
      expect(board?.totalCount).toBe(5);
      const allTitles = board!.columns.flatMap(c => c.items.map(i => i.title));
      expect(allTitles.some(t => t.includes("Injected instruction"))).toBe(false);

      // Tampered/truncated notice surfaces visibly via readRecentIngestNotice
      const notice = readRecentIngestNotice(store, now);
      expect(notice).not.toBeNull();
      expect(notice?.failedCount).toBeGreaterThanOrEqual(1);
    } finally {
      store.close();
    }
  });
});

describe("Opt-in status sync reconciler (reconcileRoadmapSync)", () => {
  test("opt-in only, syncs completed linked items to Done, ignores follow-up backlinks, reopens on revision, and respects sync_override_at", async () => {
    const { store, repo, now, alexToken } = setupWorld();
    try {
      const t1 = seedCompletedTask(store, repo, "t-sync-1", "Implement sync", now, alexToken);
      const itemRes = createRoadmapItem(store, personCtx(now), { title: "Ship status sync", repo, columnId: "in_progress" });
      expect(itemRes.ok).toBe(true);
      if (!itemRes.ok || !itemRes.itemId) return;
      expect(linkRoadmapTask(store, personCtx(now), itemRes.itemId, { action: "link", taskId: t1.taskId, relation: "promoted" }).ok).toBe(true);

      // Also create a follow-up Inbox card pointing back to completed task t1 -> must NEVER auto-move to Done!
      const followRes = createRoadmapItem(store, personCtx(now), { title: "Follow up on sync", repo, columnId: "inbox" });
      expect(followRes.ok).toBe(true);
      if (!followRes.ok || !followRes.itemId) return;
      expect(linkRoadmapTask(store, personCtx(now), followRes.itemId, { action: "link", taskId: t1.taskId, relation: "follow-up" }).ok).toBe(true);

      // 1. Off by default -> 0 moves
      const offSync = await reconcileRoadmapSync(store, { now: new Date(now.getTime() + 5000) });
      expect(offSync.moved).toBe(0);

      // 2. Enable statusSync on board -> moves itemRes to Done (plain column name in event!), leaves followRes in Inbox
      expect(updateRoadmapConfig(store, personCtx(now), { statusSync: true }).ok).toBe(true);
      const t2 = new Date(now.getTime() + 10_000);
      const onSync = await reconcileRoadmapSync(store, { now: t2 });
      expect(onSync.moved).toBe(1);

      const d1 = readRoadmapItemDetail(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, t2, itemRes.itemId)!;
      expect(d1.item.columnId).toBe("done");
      expect(d1.item.completedAt).not.toBeNull();
      const followDetail = readRoadmapItemDetail(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, t2, followRes.itemId)!;
      expect(followDetail.item.columnId).toBe("inbox");

      const evs = readRoadmapEvents(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, { since: 0 });
      const syncEv = evs.events.find(e => e.kind === "synced");
      expect(syncEv).toBeDefined();
      expect(syncEv?.detail["toColumnName"]).toBe("Done");
      expect(syncEv?.detail["fromColumnName"]).toBe("In progress");

      // 3. Human manually moves item back to Next up -> sets sync_override_at -> reconciler PAUSES!
      const t3 = new Date(now.getTime() + 20_000);
      expect(moveRoadmapItem(store, personCtx(t3), itemRes.itemId, { columnId: "next_up" }).ok).toBe(true);
      const t4 = new Date(now.getTime() + 25_000);
      const pausedSync = await reconcileRoadmapSync(store, { now: t4 });
      expect(pausedSync.moved).toBe(0);
      expect(readRoadmapItemDetail(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, t4, itemRes.itemId)?.item.columnId).toBe("next_up");

      // 4. A newer revision task is created (after sync_override_at) -> sync resumes and moves item to In progress!
      const t5 = new Date(now.getTime() + 30_000);
      const rev = fileTaskProposal(store, { id: "t-sync-1-r2", title: "Revise sync", repo, filedVia: "cli" }, t5);
      expect(rev.ok).toBe(true);
      const revRef = store.lookupRef("t-sync-1-r2")!;
      const briefId = store.saveArtifact({ run: t1.runId, kind: "revision-brief", key: "rev-brief-1", bytesOriginal: 12, bytesStored: 12, truncated: false, sha256: "d".repeat(64), capture: "test" }, t5);
      store.markRevision(revRef.id, t1.taskId, briefId);
      const t6 = new Date(now.getTime() + 35_000);
      const reopenSync = await reconcileRoadmapSync(store, { now: t6 });
      expect(reopenSync.moved).toBe(1);
      const dAfterReopen = readRoadmapItemDetail(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, t6, itemRes.itemId)!;
      expect(dAfterReopen.item.columnId).toBe("in_progress");
      expect(dAfterReopen.item.completedAt).toBeNull();
    } finally {
      store.close();
    }
  });

  test("BLOCKER 11 & 12: empty repos scope processes nothing, and cursor rotation prevents starving items beyond batch cap", async () => {
    const { store, repo, now, alexToken } = setupWorld();
    try {
      expect(updateRoadmapConfig(store, personCtx(now), { statusSync: true }).ok).toBe(true);

      // Seed 10 items; item #1 is the OLDEST and has a completed task, while items #2..#10 are newer with active tasks.
      const doneTask = seedCompletedTask(store, repo, "t-old-done", "Oldest done task", now, alexToken);
      const oldest = createRoadmapItem(store, personCtx(now), { title: "Oldest item", repo, columnId: "in_progress" });
      expect(oldest.ok).toBe(true);
      if (!oldest.ok || !oldest.itemId) return;
      expect(linkRoadmapTask(store, personCtx(now), oldest.itemId, { action: "link", taskId: doneTask.taskId, relation: "promoted" }).ok).toBe(true);

      // Manually set item #1 back to in_progress with an older updated_at so newest-first would starve it
      store.handle.prepare("UPDATE roadmap_item SET column_id = 'in_progress', updated_at = '2026-12-01T00:00:00.000Z' WHERE id = 1").run();

      for (let i = 2; i <= 10; i++) {
        const tAt = new Date(now.getTime() + i * 1000);
        const task = fileTaskProposal(store, { id: `t-newer-${i}`, title: `Newer ${i}`, repo, filedVia: "cli" }, tAt);
        expect(task.ok).toBe(true);
        const it = createRoadmapItem(store, personCtx(tAt), { title: `Newer item ${i}`, repo, columnId: "in_progress" });
        expect(it.ok).toBe(true);
        if (!it.ok || !it.itemId) return;
        expect(linkRoadmapTask(store, personCtx(tAt), it.itemId, { action: "link", taskId: `t-newer-${i}`, relation: "promoted" }).ok).toBe(true);
      }

      // BLOCKER 11: empty repos array must process NOTHING (never unrestricted!)
      const emptyScope = await reconcileRoadmapSync(store, { now: new Date(now.getTime() + 60_000), repos: [], maxBatch: 50 });
      expect(emptyScope.checked).toBe(0);
      expect(emptyScope.moved).toBe(0);
      expect(readRoadmapItemDetail(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, now, oldest.itemId)?.item.columnId).toBe("in_progress");

      // Also put the completed task on the LAST item (#10) as well? Even better: put a completed task on item #1 (lowest id, oldest timestamp)
      // AND put a completed task on item #8, run with maxBatch: 3 across beats -> EVERY item is visited and both move to Done!
      const doneTask8 = seedCompletedTask(store, repo, "t-eight-done", "Eighth done task", now, alexToken);
      expect(linkRoadmapTask(store, personCtx(now), "rm-8", { action: "link", taskId: doneTask8.taskId, relation: "promoted" }).ok).toBe(true);
      store.handle.prepare("UPDATE roadmap_item SET column_id = 'in_progress', updated_at = '2026-12-02T00:00:00.000Z' WHERE id = 8").run();
      // Remove the active task from rm-8 so all its linked tasks stand completed
      store.handle.prepare("DELETE FROM roadmap_item_task WHERE item_id = 8 AND task_id = 't-newer-8'").run();

      const tBeat = new Date(now.getTime() + 120_000);
      // Run 4 beats of maxBatch = 3 (covers 10 items completely)
      let totalMoved = 0;
      for (let b = 0; b < 4; b++) {
        const r = await reconcileRoadmapSync(store, { now: new Date(tBeat.getTime() + b * 1000), repos: [repo], maxBatch: 3 });
        totalMoved += r.moved;
      }
      expect(totalMoved).toBe(2);
      expect(readRoadmapItemDetail(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, tBeat, "rm-1")?.item.columnId).toBe("done");
      expect(readRoadmapItemDetail(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, tBeat, "rm-8")?.item.columnId).toBe("done");
    } finally {
      store.close();
    }
  });
});
