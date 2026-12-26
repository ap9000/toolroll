/**
 * Follow-ups never loop on an unmerged or superseded parent: a follow-up whose
 * parent isn't on main waits on it with no question and starts when it lands
 * (only on trusted landing records); a parent put away or cancelled closes it;
 * a replaced parent moves the wait to its replacement. Isolated stores only.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openStore, archiveTaskFamily, type Store } from "./store.js";
import { acquire, acquireIfReady } from "./claim.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import { diagnoseTaskDispatch, taskReadinessBlocker } from "./dispatch.js";
import { workIndexPage, workIndexTask } from "./work-index.js";
import { taskWorkSummaryOf } from "./work-summary.js";
import { buildTaskView } from "./server/task-view-data.js";
import { createTaskViews, type TaskViewsRuntime } from "./server/task-views.js";
import { presented } from "../test/route-fixture.js";
import { fileReviewFollowUp } from "./build-review.js";
import { fileAddTestsTask } from "./result-follow-ups.js";
import { COMPLETION_ACTION } from "./result-completion.js";
import { landedResults, recordLandedIntent, type Git } from "./landed-cleanup.js";
import type { RemoteMains } from "./remote-main.js";
import { PARENT_WAIT_ACTION, parentWaitOf, reconcileFollowUpParents, reconcileFollowUpParentsAsync, replacementOf, waitOnParent } from "./follow-up-parent.js";

const T0 = new Date("2026-12-07T10:00:00.000Z");
const REPO = resolve("/repo/main");
const ALL = { principal: "operator" as const, repos: null, includeUnplaced: true };
const HEAD = "a".repeat(40);
const MEDIUM = { severity: "MEDIUM" as const, file: "src/a.ts", line: 1, scenario: "A negative amount passes." };

let store: Store, token: string, dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "toolroll-follow-up-parent-"));
  store = openStore(":memory:");
  for (const phase of ["build", "plan", "review"]) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", T0);
  const added = addApprover(store, "alex", T0);
  if (!added.ok) throw new Error("bootstrap failed");
  token = added.token;
  register(store, { name: "builder-1", host: "here", capacity: 4, repos: [REPO], now: T0, newToken: () => "tok-builder-1" });
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

function seed(id: string): number {
  store.createTask({ id, title: `Fix ${id}` }, T0);
  const ref = store.refFor("built-in", id, "ours").id;
  store.placeTask(ref, REPO);
  propose(store, { taskId: id, goal: `fix ${id}`, now: T0 });
  const agreed = approve(store, id, "alex", T0, store.getScope(id)!.digest, token);
  if (!agreed.ok) throw new Error(`approval refused: ${agreed.reason}`);
  return ref;
}

function finishedBuild(ref: number, outcome: "built" | "no-change" = "built"): number {
  const taken = acquire(store, ref, "builder-1", { token: "tok-builder-1", now: T0, ttlMs: 3_600_000 });
  if (!taken.ok) throw new Error(`claim refused: ${taken.reason}`);
  const run = store.startRun({ taskRef: ref, leaseId: taken.claim.leaseId, runner: "builder-1", provider: "claude", branch: "b", worktree: dir, now: T0, ...presented(store, ref) });
  store.handle.prepare("UPDATE run SET outcome = ?, finished_at = ?, head_revision = ? WHERE id = ?").run(outcome, T0.toISOString(), HEAD, run);
  store.handle.prepare("UPDATE claim SET released_at = ? WHERE task_ref = ?").run(T0.toISOString(), ref);
  store.setTaskState(store.refById(ref)!.externalId, "done", T0);
  return run;
}

function landed(taskId: string, run: number, trusted = 1): void {
  store.handle.prepare(`INSERT INTO landed_cleanup (repo, task_id, run_id, receipt, head, how, reason, completed, actor, created_at, trusted)
    VALUES (?, ?, ?, 'r', ?, ?, ?, ?, 'landed', ?, ?)`).run(
    REPO,
    taskId,
    run,
    HEAD,
    trusted === 1 ? "merged" : "in-main",
    trusted === 1 ? "its pull request merged" : "its commit is on local main",
    trusted,
    T0.toISOString(),
    trusted,
  );
}

function merged(ref: number, run: number): void {
  store.handle.prepare("INSERT INTO publication (run, task_ref, github_repo, remote, base, head, head_sha, body_hash, draft, state, created_at, updated_at) VALUES (?, ?, 'o/r', 'origin', 'main', 'b', ?, 'h', 0, 'opened', ?, ?)")
    .run(run, ref, HEAD, T0.toISOString(), T0.toISOString());
  const publication = Number(store.handle.prepare("SELECT id FROM publication WHERE run = ?").get(run)!["id"]);
  store.handle.prepare("INSERT INTO merge_intent (publication, grant_terms_hash, head_sha, method, state, claimed_by, claimed_until, generation, created_at) VALUES (?, 'g', ?, 'squash', 'merged', 'w', ?, 1, ?)")
    .run(publication, HEAD, T0.toISOString(), T0.toISOString());
}

const wake = () => Number(store.handle.prepare("SELECT seq FROM wake WHERE id = 1").get()!["seq"]);
const refOf = (id: string) => store.lookupRef(id)!.id;
const pass = () => reconcileFollowUpParents(store, REPO, T0);

function reviewFollowUp(parent: string, run: number): string {
  const id = fileReviewFollowUp(store, { run, taskId: parent, repo: REPO, findings: [MEDIUM] }, T0);
  if (id === null) throw new Error("no follow-up filed");
  return id;
}

describe("a follow-up whose parent isn't on main waits on it, with no question", () => {
  test("a review follow-up waits: nothing can claim it, and every surface says it waits for its parent, never a retry", () => {
    const parentRun = finishedBuild(seed("work"));
    const follow = reviewFollowUp("work", parentRun);
    expect(parentWaitOf(store, refOf(follow))).toBe("work");
    expect(taskReadinessBlocker(store, refOf(follow), T0)).toMatchObject({ code: "hold", ownerKind: "backoff" });
    for (const dispatchRole of ["planner", "builder"] as const) {
      expect(acquireIfReady(store, refOf(follow), "builder-1", { token: "tok-builder-1", now: T0, ttlMs: 60_000, dispatchRole })).toMatchObject({ ok: false, reason: "not-ready" });
    }
    const diagnosis = diagnoseTaskDispatch(store, follow, T0)!;
    expect(diagnosis).toMatchObject({ code: "waiting-dependency", blockerTaskId: "work" });
    expect(diagnosis.code).not.toBe("retry-scheduled");
    expect(diagnosis.detail).toContain("work to land on main");
    expect(workIndexTask(store, follow, T0, ALL)!.status.detail).toContain("work to land on main");
    expect(store.runsFor(refOf(follow))).toEqual([]);
  });

  test("Add tests on a result that hasn't landed waits too; on a landed result it doesn't", () => {
    const run = finishedBuild(seed("work"));
    const filed = fileAddTestsTask(store, null, { runId: run, actor: "alex", filedVia: "cli" }, T0);
    if (!filed.ok) throw new Error(filed.message);
    expect(parentWaitOf(store, refOf(filed.id))).toBe("work");

    const doneRun = finishedBuild(seed("shipped"));
    landed("shipped", doneRun);
    const free = fileAddTestsTask(store, null, { runId: doneRun, actor: "alex", filedVia: "cli" }, T0);
    if (!free.ok) throw new Error(free.message);
    expect(parentWaitOf(store, refOf(free.id))).toBeNull();
  });
});

describe("it starts on its own when the parent lands", () => {
  const cases: [string, (ref: number, run: number) => void][] = [
    ["its result was torn down as landed (trusted)", (_ref, run) => landed("work", run, 1)],
    ["its pull request merged at its head", (ref, run) => merged(ref, run)],
    ["it ended with no change and was completed", (_ref, run) => {
      store.handle.prepare("UPDATE run SET outcome = 'no-change' WHERE id = ?").run(run);
      store.recordAction({ at: T0.toISOString(), actor: "alex", repo: REPO, taskId: "work", runId: run, action: COMPLETION_ACTION, outcome: "r", source: "work" });
    }],
  ];
  for (const [name, land] of cases) {
    test(name, () => {
      const parentRef = seed("work");
      const run = finishedBuild(parentRef);
      const follow = reviewFollowUp("work", run);
      expect(pass()).toEqual([]);
      land(parentRef, run);
      const before = wake();
      expect(pass()).toEqual([{ followUp: follow, parent: "work", change: "lifted" }]);
      expect(wake()).toBeGreaterThan(before);
      expect(parentWaitOf(store, refOf(follow))).toBeNull();
      expect(taskReadinessBlocker(store, refOf(follow), T0)).toBeNull();
      expect(pass()).toEqual([]);
    });
  }

  test("an untrusted local-main teardown does not lift the wait until promoted to trusted", () => {
    const parentRef = seed("work");
    const run = finishedBuild(parentRef);
    const follow = reviewFollowUp("work", run);
    landed("work", run, 0);
    expect(pass()).toEqual([]);
    expect(parentWaitOf(store, refOf(follow))).toBe("work");
    store.handle.prepare("UPDATE landed_cleanup SET trusted = 1 WHERE run_id = ?").run(run);
    expect(pass()).toEqual([{ followUp: follow, parent: "work", change: "lifted" }]);
    expect(parentWaitOf(store, refOf(follow))).toBeNull();
  });

  test("landedResults discovers follow-up parent holds on untrusted teardowns and branchless completed parents, promotes trusted proof, and lifts the wait", async () => {
    const BASE = "b".repeat(40);
    const diskRepo = realpathSync(dir);
    register(store, { name: "disk-builder", host: "here", capacity: 4, repos: [diskRepo], now: T0, newToken: () => "tok-disk" });
    const seedOnDisk = (id: string): number => {
      store.createTask({ id, title: `Fix ${id}` }, T0);
      const ref = store.refFor("built-in", id, "ours").id;
      store.placeTask(ref, diskRepo);
      propose(store, { taskId: id, goal: `fix ${id}`, now: T0 });
      const agreed = approve(store, id, "alex", T0, store.getScope(id)!.digest, token);
      if (!agreed.ok) throw new Error(`approval refused: ${agreed.reason}`);
      return ref;
    };
    const buildOnDisk = (id: string, ref: number): number => {
      const taken = acquire(store, ref, "disk-builder", { token: "tok-disk", now: T0, ttlMs: 3_600_000 });
      if (!taken.ok) throw new Error(`claim refused: ${taken.reason}`);
      const run = store.startRun({ taskRef: ref, leaseId: taken.claim.leaseId, runner: "disk-builder", provider: "claude", branch: `toolroll/${id}`, worktree: diskRepo, now: T0, ...presented(store, ref) });
      store.stampRun(run, { scopeDigest: store.getScope(id)!.digest, baseRevision: BASE });
      store.handle.prepare("UPDATE run SET outcome = 'built', finished_at = ?, head_revision = ? WHERE id = ?").run(T0.toISOString(), HEAD, run);
      store.handle.prepare("UPDATE claim SET released_at = ? WHERE task_ref = ?").run(T0.toISOString(), ref);
      store.setTaskState(id, "done", T0);
      // Manually completed with its branches already gone (the case local-main teardown and branchless completion share).
      store.recordAction({ at: T0.toISOString(), actor: "operator:alex", repo: diskRepo, taskId: id, runId: run, action: COMPLETION_ACTION, outcome: "0".repeat(64), source: "work" });
      return run;
    };
    const okExec = (stdout = "") => ({ code: 0, stdout, stderr: "", timedOut: false, notFound: false });
    const fakeGit: Git = async (_cwd, args) => {
      if (args[0] === "for-each-ref") return okExec(`refs/heads/main\0${HEAD}\n`);
      if (args[0] === "worktree") return okExec();
      if (args[0] === "rev-parse") return okExec(`${HEAD}\n`);
      return okExec();
    };
    let remoteReads = 0;
    const fakeRemotes = {
      read: async () => {
        remoteReads++;
        return {
          ok: true as const,
          remote: {
            url: "https://trusted.example/repo.git",
            main: HEAD,
            bring: async () => true,
            git: async () => ({ code: 0, stdout: "", stderr: "" }),
          },
        };
      },
      close: async () => {},
    } as unknown as RemoteMains;

    // Case 1: parent already had an untrusted local-main teardown (trusted = 0) and a follow-up waits on it.
    const untrustedRef = seedOnDisk("work-untrusted");
    const untrustedRun = buildOnDisk("work-untrusted", untrustedRef);
    const untrustedFollow = fileReviewFollowUp(store, { run: untrustedRun, taskId: "work-untrusted", repo: diskRepo, findings: [MEDIUM] }, T0)!;
    store.handle.prepare(`INSERT INTO landed_cleanup (repo, task_id, run_id, receipt, head, how, reason, completed, actor, created_at, trusted)
      VALUES (?, 'work-untrusted', ?, 'r', ?, 'in-main', 'its commits are in main', 0, 'landed', ?, 0)`).run(diskRepo, untrustedRun, HEAD, T0.toISOString());

    // Case 2: parent was manually completed with its branches already gone and no landed_cleanup row yet.
    const branchlessRef = seedOnDisk("work-branchless");
    const branchlessRun = buildOnDisk("work-branchless", branchlessRef);
    const branchlessFollow = fileReviewFollowUp(store, { run: branchlessRun, taskId: "work-branchless", repo: diskRepo, findings: [MEDIUM] }, T0)!;

    const { found } = await landedResults(store, fakeGit, fakeRemotes, diskRepo, diskRepo, T0);
    expect(remoteReads).toBe(1);
    expect(found.map(one => ({ taskId: one.taskId, trusted: one.trusted }))).toEqual(
      expect.arrayContaining([
        { taskId: "work-untrusted", trusted: true },
        { taskId: "work-branchless", trusted: true },
      ]),
    );

    for (const candidate of found) {
      expect(recordLandedIntent(store, candidate, T0, diskRepo).ok).toBe(true);
    }
    expect(store.handle.prepare("SELECT trusted FROM landed_cleanup WHERE run_id = ?").get(untrustedRun)?.["trusted"]).toBe(1);
    expect(store.handle.prepare("SELECT trusted FROM landed_cleanup WHERE run_id = ?").get(branchlessRun)?.["trusted"]).toBe(1);

    const lifted = reconcileFollowUpParents(store, diskRepo, T0);
    expect(lifted).toEqual(
      expect.arrayContaining([
        { followUp: untrustedFollow, parent: "work-untrusted", change: "lifted" },
        { followUp: branchlessFollow, parent: "work-branchless", change: "lifted" },
      ]),
    );
    expect(parentWaitOf(store, refOf(untrustedFollow))).toBeNull();
    expect(parentWaitOf(store, refOf(branchlessFollow))).toBeNull();
  });

  test("a parent a person completed that never lands keeps it waiting; Start now releases it and it is never held again", () => {
    const run = finishedBuild(seed("work"));
    const follow = reviewFollowUp("work", run);
    store.recordAction({ at: T0.toISOString(), actor: "alex", repo: REPO, taskId: "work", runId: run, action: COMPLETION_ACTION, outcome: "r", source: "work" });
    expect(pass()).toEqual([]);
    expect(parentWaitOf(store, refOf(follow))).toBe("work");
    expect(store.unhold(refOf(follow))).toBe(true);
    expect(parentWaitOf(store, refOf(follow))).toBeNull();
    expect(waitOnParent(store, follow, "work", T0)).toBe(false);
    pass();
    expect(parentWaitOf(store, refOf(follow))).toBeNull();
  });
});

describe("older follow-ups are backfilled once", () => {
  test("a queued follow-up a filing row names waits; a second pass places nothing more", () => {
    const run = finishedBuild(seed("work"));
    seed("older");
    store.recordAction({ at: T0.toISOString(), actor: "automatic review", repo: REPO, taskId: "work", runId: run, action: "review-follow-up", outcome: "older", source: "work" });
    expect(parentWaitOf(store, refOf("older"))).toBeNull();
    pass();
    expect(parentWaitOf(store, refOf("older"))).toBe("work");
    pass();
    expect(store.handle.prepare("SELECT COUNT(*) AS n FROM action_ledger WHERE task_id = 'older' AND action = ?").get(PARENT_WAIT_ACTION)!["n"]).toBe(1);
  });

  test("the question it already asked closes unanswered when the wait starts, so it starts on its own once the parent lands", () => {
    const parentRef = seed("work");
    const run = finishedBuild(parentRef);
    const olderRef = seed("older");
    const taken = acquire(store, olderRef, "builder-1", { token: "tok-builder-1", now: T0, ttlMs: 3_600_000 });
    if (!taken.ok) throw new Error(`claim refused: ${taken.reason}`);
    const asking = store.startRun({ taskRef: olderRef, leaseId: taken.claim.leaseId, runner: "builder-1", provider: "claude", branch: "b", worktree: dir, now: T0, ...presented(store, olderRef) });
    const options = [{ id: "wait", label: "Wait", consequence: "It waits", reversible: true }, { id: "go", label: "Go", consequence: "It goes", reversible: true }];
    const asked = store.saveDecision({ run: asking, urgency: "blocking", recap: "The parent is not on main yet.", question: "Is work on main?", options, recommendation: "wait" }, T0);
    store.holdOwned({ taskRef: olderRef, ownerKind: "decision", ownerId: String(asked), reason: "Is work on main?", until: null }, T0);
    store.handle.prepare("UPDATE run SET outcome = 'parked', finished_at = ? WHERE id = ?").run(T0.toISOString(), asking);
    store.handle.prepare("UPDATE claim SET released_at = ? WHERE task_ref = ?").run(T0.toISOString(), olderRef);
    store.recordAction({ at: T0.toISOString(), actor: "automatic review", repo: REPO, taskId: "work", runId: run, action: "review-follow-up", outcome: "older", source: "work" });

    expect(pass()).toEqual([]);
    expect(parentWaitOf(store, olderRef)).toBe("work");
    expect(store.getDecision(asked)).toMatchObject({ state: "answered", choice: null, supersededReason: "scope-changed" });
    expect(store.activeHolds(olderRef, T0).map(hold => hold.ownerKind)).toEqual(["backoff"]);
    expect(String(store.handle.prepare("SELECT detail FROM action_ledger WHERE task_id = 'older' AND action = ?").get(PARENT_WAIT_ACTION)!["detail"])).toContain("1 open question closed unanswered");

    landed("work", run);
    expect(pass()).toEqual([{ followUp: "older", parent: "work", change: "lifted" }]);
    expect(store.activeHolds(olderRef, T0)).toEqual([]);
    expect(taskReadinessBlocker(store, olderRef, T0)).toBeNull();
    expect(diagnoseTaskDispatch(store, "older", T0)!.code).not.toMatch(/decision|question|hold|waiting/);
  });

  test("a follow-up filed with the wait records no closed questions", () => {
    const run = finishedBuild(seed("work"));
    const follow = reviewFollowUp("work", run);
    expect(pass()).toEqual([]);
    expect(String(store.handle.prepare("SELECT detail FROM action_ledger WHERE task_id = ? AND action = ?").get(follow, PARENT_WAIT_ACTION)!["detail"])).toBe("Waits for work to land on main");
  });

  test("backfill processes older follow-ups in bounded batches and yields asynchronously without dropping any rows", async () => {
    const run = finishedBuild(seed("work"));
    const total = 120;
    const ids: string[] = [];
    store.transact(() => {
      for (let i = 0; i < total; i++) {
        const id = `older-batch-${i}`;
        ids.push(id);
        store.createTask({ id, title: `Older ${i}` }, T0);
        const ref = store.refFor("built-in", id, "ours").id;
        store.placeTask(ref, REPO);
        store.recordAction({
          at: T0.toISOString(),
          actor: "automatic review",
          repo: REPO,
          taskId: "work",
          runId: run,
          action: "review-follow-up",
          outcome: id,
          source: "work",
        });
      }
    });

    // A single pass must bound synchronous backfill work instead of processing all 120 in one shot.
    pass();
    const heldAfterOne = ids.filter(id => parentWaitOf(store, refOf(id)) === "work").length;
    expect(heldAfterOne).toBeGreaterThan(0);
    expect(heldAfterOne).toBeLessThan(total);

    // Subsequent async passes yield to the event loop and finish every remaining older follow-up without dropping any.
    let timerRanDuringAsyncPass = false;
    setImmediate(() => { timerRanDuringAsyncPass = true; });
    await reconcileFollowUpParentsAsync(store, REPO, T0, { sliceMs: 0 });
    expect(timerRanDuringAsyncPass).toBe(true);
    for (let round = 0; round < 10 && ids.some(id => parentWaitOf(store, refOf(id)) !== "work"); round++) {
      await reconcileFollowUpParentsAsync(store, REPO, T0, { sliceMs: 0 });
    }
    expect(ids.filter(id => parentWaitOf(store, refOf(id)) === "work")).toHaveLength(total);
  });
});

describe("a person's own Resume keeps the parent wait", () => {
  test("releasing their pause on a waiting follow-up leaves it waiting for its parent; the parent landing then starts it", () => {
    const parentRef = seed("work");
    const run = finishedBuild(parentRef);
    const follow = reviewFollowUp("work", run);
    store.hold(refOf(follow), "Not now", null, T0);
    expect(store.unhold(refOf(follow))).toBe(true);
    expect(store.activeHolds(refOf(follow), T0).map(hold => hold.ownerKind)).toEqual(["backoff"]);
    expect(parentWaitOf(store, refOf(follow))).toBe("work");
    expect(diagnoseTaskDispatch(store, follow, T0)).toMatchObject({ code: "waiting-dependency", blockerTaskId: "work" });

    store.hold(refOf(follow), "Not now", null, T0);
    const shown = store.activeHolds(refOf(follow), T0).find(hold => hold.ownerKind === "operator")!.id;
    expect(store.unhold(refOf(follow), {}, T0, shown)).toBe(true);
    expect(store.activeHolds(refOf(follow), T0).map(hold => hold.ownerKind)).toEqual(["backoff"]);
    expect(parentWaitOf(store, refOf(follow))).toBe("work");
    expect(diagnoseTaskDispatch(store, follow, T0)).toMatchObject({ code: "waiting-dependency", blockerTaskId: "work" });

    landed("work", run);
    expect(pass()).toEqual([{ followUp: follow, parent: "work", change: "lifted" }]);
    expect(taskReadinessBlocker(store, refOf(follow), T0)).toBeNull();
  });
});

describe("a parent put away, cancelled or replaced settles the follow-up by itself", () => {
  test("an idle project's pass writes no settle cursor, so it never waits on the writer lock for nothing (#656)", async () => {
    const settle = () => store.handle.prepare("SELECT key, value, updated_at FROM service_cursor WHERE key LIKE 'follow-up-parent-settle%' ORDER BY key").all();
    pass();
    await reconcileFollowUpParentsAsync(store, REPO, T0, { sliceMs: 0 });
    reconcileFollowUpParents(store, null, T0);
    expect(settle()).toEqual([]);
  });

  test("a parent put away closes the follow-up with its reason", () => {
    const run = finishedBuild(seed("work"));
    const follow = reviewFollowUp("work", run);
    expect(archiveTaskFamily(store, "work", { by: "alex", byKind: "person", rule: null, reason: "Not needed" }, T0).ok).toBe(true);
    expect(pass()).toEqual([{ followUp: follow, parent: "work", change: "cancelled" }]);
    expect(store.getTask(follow)!.state).toBe("cancelled");
    expect(parentWaitOf(store, refOf(follow))).toBeNull();
    expect(store.handle.prepare("SELECT detail FROM action_ledger WHERE task_id = ? AND action = 'follow-up closed with parent'").get(follow)!["detail"]).toContain("was put away");
  });

  test("a parent cancelled with nothing replacing it closes the follow-up", () => {
    const run = finishedBuild(seed("work"));
    const follow = reviewFollowUp("work", run);
    expect(store.setTaskState("work", "cancelled", T0, {}, "Dropped").ok).toBe(true);
    expect(pass()).toEqual([{ followUp: follow, parent: "work", change: "cancelled" }]);
    expect(store.getTask(follow)!.state).toBe("cancelled");
  });

  test("a failed parent keeps the wait", () => {
    const run = finishedBuild(seed("work"));
    const follow = reviewFollowUp("work", run);
    store.setTaskState("work", "failed", T0);
    expect(pass()).toEqual([]);
    expect(store.getTask(follow)!.state).toBe("queued");
    expect(parentWaitOf(store, refOf(follow))).toBe("work");
  });

  test("a replaced parent moves the wait to its replacement, which releases it when it lands", () => {
    const run = finishedBuild(seed("work"));
    const follow = reviewFollowUp("work", run);
    const nextRef = seed("work-2");
    expect(store.setTaskState("work", "cancelled", T0, {}, "Redone", "work-2").ok).toBe(true);
    expect(pass()).toEqual([{ followUp: follow, parent: "work", change: "moved", to: "work-2" }]);
    expect(parentWaitOf(store, refOf(follow))).toBe("work-2");
    expect(diagnoseTaskDispatch(store, follow, T0)).toMatchObject({ code: "waiting-dependency", blockerTaskId: "work-2" });
    expect(pass()).toEqual([]);
    landed("work-2", finishedBuild(nextRef));
    expect(pass()).toEqual([{ followUp: follow, parent: "work-2", change: "lifted" }]);
    expect(store.getTask(follow)!.state).toBe("queued");
  });

  test("a replacement chain that cycles is left waiting, never cancelled", () => {
    const run = finishedBuild(seed("work"));
    const follow = reviewFollowUp("work", run);
    seed("work-2");
    store.setTaskState("work", "cancelled", T0, {}, "Redone", "work-2");
    store.setTaskState("work-2", "cancelled", T0, {}, "Redone", "work");
    expect(replacementOf(store, "work")).toBeNull();
    expect(pass()).toEqual([]);
    expect(store.getTask(follow)!.state).toBe("queued");
    expect(parentWaitOf(store, refOf(follow))).toBe("work");
  });

  test("a landed parent cancelled with an unlanded replacement moves the wait instead of lifting it", () => {
    const run = finishedBuild(seed("work"));
    const follow = reviewFollowUp("work", run);
    landed("work", run, 1);
    seed("work-2");
    expect(store.setTaskState("work", "cancelled", T0, {}, "Redone", "work-2").ok).toBe(true);

    expect(pass()).toEqual([{ followUp: follow, parent: "work", change: "moved", to: "work-2" }]);
    expect(parentWaitOf(store, refOf(follow))).toBe("work-2");
    expect(taskReadinessBlocker(store, refOf(follow), T0)).toMatchObject({ code: "hold", ownerKind: "backoff" });
  });

  test("a landed parent cancelled with nothing replacing it closes the follow-up instead of lifting it", () => {
    const run = finishedBuild(seed("work"));
    const follow = reviewFollowUp("work", run);
    landed("work", run, 1);
    expect(store.setTaskState("work", "cancelled", T0, {}, "Dropped").ok).toBe(true);

    expect(pass()).toEqual([{ followUp: follow, parent: "work", change: "cancelled" }]);
    expect(store.getTask(follow)!.state).toBe("cancelled");
    expect(parentWaitOf(store, refOf(follow))).toBeNull();
  });

  test("a follow-up whose wait was lifted is blocked at claim admission and reinstated if its parent is later superseded", () => {
    const run = finishedBuild(seed("work"));
    const follow = reviewFollowUp("work", run);
    const followRef = refOf(follow);
    // Approve the follow-up so only its parent's standing decides builder claim admission.
    expect(approve(store, follow, "alex", T0, store.getScope(follow)!.digest, token).ok).toBe(true);
    landed("work", run, 1);
    expect(pass()).toEqual([{ followUp: follow, parent: "work", change: "lifted" }]);
    expect(parentWaitOf(store, followRef)).toBeNull();

    // Parent is later cancelled with an unlanded replacement BEFORE the follow-up is claimed or reconciled.
    const nextRef = seed("work-2");
    expect(store.setTaskState("work", "cancelled", T0, {}, "Redone", "work-2").ok).toBe(true);

    // Claim admission rechecks the retained parent relationship immediately (even before reconcile runs).
    expect(acquireIfReady(store, followRef, "builder-1", { token: "tok-builder-1", now: T0, ttlMs: 60_000, dispatchRole: "builder" }))
      .toMatchObject({ ok: false, reason: "not-ready" });
    expect(diagnoseTaskDispatch(store, follow, T0)).toMatchObject({ code: "waiting-dependency", blockerTaskId: "work-2" });

    // Reconcile reinstates the wait on the replacement (waitedBefore does not block reinstatement).
    expect(pass()).toEqual([{ followUp: follow, parent: "work", change: "moved", to: "work-2" }]);
    expect(parentWaitOf(store, followRef)).toBe("work-2");

    // Once the replacement actually lands, reconcile lifts the wait and claim admission succeeds.
    landed("work-2", finishedBuild(nextRef), 1);
    expect(pass()).toEqual([{ followUp: follow, parent: "work-2", change: "lifted" }]);
    expect(parentWaitOf(store, followRef)).toBeNull();
    // Re-approve because repointing updated the goal to name work-2's build.
    expect(approve(store, follow, "alex", T0, store.getScope(follow)!.digest, token).ok).toBe(true);
    expect(acquireIfReady(store, followRef, "builder-1", { token: "tok-builder-1", now: T0, ttlMs: 60_000, dispatchRole: "builder" }).ok).toBe(true);
  });

  test("Add tests filed on an already-landed parent is blocked at claim admission and held if that parent is later superseded", () => {
    const run = finishedBuild(seed("work"));
    landed("work", run, 1);
    const filed = fileAddTestsTask(store, null, { runId: run, actor: "alex", filedVia: "cli" }, T0);
    if (!filed.ok) throw new Error(filed.message);
    const followRef = refOf(filed.id);
    expect(approve(store, filed.id, "alex", T0, store.getScope(filed.id)!.digest, token).ok).toBe(true);
    expect(parentWaitOf(store, followRef)).toBeNull();

    seed("work-2");
    expect(store.setTaskState("work", "cancelled", T0, {}, "Redone", "work-2").ok).toBe(true);
    expect(acquireIfReady(store, followRef, "builder-1", { token: "tok-builder-1", now: T0, ttlMs: 60_000, dispatchRole: "builder" }))
      .toMatchObject({ ok: false, reason: "not-ready" });
    expect(pass()).toEqual([{ followUp: filed.id, parent: "work", change: "moved", to: "work-2" }]);
    expect(parentWaitOf(store, followRef)).toBe("work-2");
  });

  test("an explicit human Start now override is preserved separately even if the parent is superseded later", () => {
    const run = finishedBuild(seed("work"));
    const follow = reviewFollowUp("work", run);
    const followRef = refOf(follow);
    expect(approve(store, follow, "alex", T0, store.getScope(follow)!.digest, token).ok).toBe(true);
    expect(store.unhold(followRef, {}, T0)).toBe(true);
    expect(parentWaitOf(store, followRef)).toBeNull();

    seed("work-2");
    expect(store.setTaskState("work", "cancelled", T0, {}, "Redone", "work-2").ok).toBe(true);
    expect(pass()).toEqual([]);
    expect(parentWaitOf(store, followRef)).toBeNull();
    expect(store.getTask(follow)!.state).toBe("queued");
    expect(acquireIfReady(store, followRef, "builder-1", { token: "tok-builder-1", now: T0, ttlMs: 60_000, dispatchRole: "builder" }).ok).toBe(true);
  });
});

describe("every wait is reached, however many older ones still wait", () => {
  test("with a pass of two, a newer follow-up whose parent landed is lifted within two passes; the older two still wait", () => {
    const runs = ["one", "two", "three"].map(id => ({ id, run: finishedBuild(seed(id)) }));
    const follows = runs.map(one => reviewFollowUp(one.id, one.run));
    landed("three", runs[2]!.run);
    const twoAtATime = () => reconcileFollowUpParents(store, REPO, T0, { limit: 2 });
    const seen = [...twoAtATime(), ...twoAtATime()];
    expect(seen).toEqual([{ followUp: follows[2], parent: "three", change: "lifted" }]);
    expect(parentWaitOf(store, refOf(follows[2]!))).toBeNull();
    expect(parentWaitOf(store, refOf(follows[0]!))).toBe("one");
    expect(parentWaitOf(store, refOf(follows[1]!))).toBe("two");
    landed("one", runs[0]!.run);
    expect([...twoAtATime(), ...twoAtATime()]).toEqual([{ followUp: follows[0], parent: "one", change: "lifted" }]);
  });

  test("released follow-ups are all revisited in turn: a superseded parent behind earlier released ones is still reached", () => {
    const runs = ["p1", "p2", "p3"].map(id => ({ id, run: finishedBuild(seed(id)) }));
    const follows = runs.map(one => reviewFollowUp(one.id, one.run));
    for (const one of runs) landed(one.id, one.run);
    expect(pass().map(change => change.change)).toEqual(["lifted", "lifted", "lifted"]);
    // The newest follow-up's parent is replaced by work that hasn't landed: its wait must come back.
    seed("p3-redo");
    expect(store.setTaskState("p3", "cancelled", T0, {}, "Redone", "p3-redo").ok).toBe(true);
    const oneAtATime = () => reconcileFollowUpParents(store, REPO, T0, { limit: 1 });
    const seen = [oneAtATime(), oneAtATime(), oneAtATime()].flat();
    expect(seen).toEqual([{ followUp: follows[2], parent: "p3", change: "moved", to: "p3-redo" }]);
    expect(parentWaitOf(store, refOf(follows[2]!))).toBe("p3-redo");
  });
});

describe("a parent put away closes its unstarted follow-ups, waiting or not", () => {
  const closedRows = (id: string) => store.handle.prepare("SELECT outcome, detail FROM action_ledger WHERE task_id = ? AND action = 'follow-up closed with parent'").all(id)
    .map(row => ({ outcome: row["outcome"], detail: row["detail"] }));
  const putAway = (id: string) => expect(archiveTaskFamily(store, id, { by: "alex", byKind: "person", rule: null, reason: "Not needed" }, T0).ok).toBe(true);

  test("Add tests on a landed result never waited; putting the result away closes it, once", () => {
    const run = finishedBuild(seed("work"));
    landed("work", run);
    const filed = fileAddTestsTask(store, null, { runId: run, actor: "alex", filedVia: "cli" }, T0);
    if (!filed.ok) throw new Error(filed.message);
    expect(parentWaitOf(store, refOf(filed.id))).toBeNull();
    expect(pass()).toEqual([]);
    putAway("work");
    expect(pass()).toEqual([{ followUp: filed.id, parent: "work", change: "cancelled" }]);
    expect(store.getTask(filed.id)!.state).toBe("cancelled");
    expect(closedRows(filed.id)).toEqual([{ outcome: "work", detail: "work was put away, so this follow-up closed by itself." }]);
    expect(pass()).toEqual([]);
    expect(closedRows(filed.id)).toHaveLength(1);
  });

  test("a follow-up that waited and was lifted closes the same way when its parent is put away", () => {
    const run = finishedBuild(seed("work"));
    const follow = reviewFollowUp("work", run);
    landed("work", run);
    expect(pass()).toEqual([{ followUp: follow, parent: "work", change: "lifted" }]);
    putAway("work");
    expect(pass()).toEqual([{ followUp: follow, parent: "work", change: "cancelled" }]);
    expect(store.getTask(follow)!.state).toBe("cancelled");
    expect(closedRows(follow)).toHaveLength(1);
  });

  test("a waiting follow-up whose parent landed and was then put away closes rather than starts", () => {
    const run = finishedBuild(seed("work"));
    const follow = reviewFollowUp("work", run);
    landed("work", run);
    putAway("work");
    const last = Number(store.handle.prepare("SELECT MAX(id) AS id FROM action_ledger").get()!["id"]);
    store.setServiceCursor("follow-up-parent-backfill", last, T0);
    expect(pass()).toEqual([{ followUp: follow, parent: "work", change: "cancelled" }]);
    expect(parentWaitOf(store, refOf(follow))).toBeNull();
  });

  test("a follow-up that has started is left alone", () => {
    const run = finishedBuild(seed("work"));
    landed("work", run);
    const filed = fileAddTestsTask(store, null, { runId: run, actor: "alex", filedVia: "cli" }, T0);
    if (!filed.ok) throw new Error(filed.message);
    expect(approve(store, filed.id, "alex", T0, store.getScope(filed.id)!.digest, token).ok).toBe(true);
    const taken = acquire(store, refOf(filed.id), "builder-1", { token: "tok-builder-1", now: T0, ttlMs: 3_600_000 });
    expect(taken.ok).toBe(true);
    putAway("work");
    expect(pass()).toEqual([]);
    expect(store.getTask(filed.id)!.state).not.toBe("cancelled");
    expect(closedRows(filed.id)).toEqual([]);
  });
});

describe("a moved wait points the follow-up's goal at the replacement", () => {
  const WORK_FINDING = { severity: "MEDIUM" as const, file: "src/b.ts", line: 2, scenario: "The work queue drops a job." };

  test("a review follow-up's goal, title and build follow the replacement; its findings and other terms stay as they were", () => {
    const run = finishedBuild(seed("work"));
    const follow = fileReviewFollowUp(store, { run, taskId: "work", repo: REPO, findings: [MEDIUM, WORK_FINDING] }, T0)!;
    const before = store.getScope(follow)!;
    expect(before.goal).toContain(`work (build #${run})`);
    const nextRef = seed("work-2");
    store.setTaskState("work", "cancelled", T0, {}, "Redone", "work-2");
    expect(pass()).toEqual([{ followUp: follow, parent: "work", change: "moved", to: "work-2" }]);
    const moved = store.getScope(follow)!;
    expect(moved.goal).toContain("work-2 (its latest build)");
    expect(moved.goal).not.toContain(`build #${run}`);
    expect(moved.goal.split("\n")[0]).not.toMatch(/(?<![\w-])work(?![\w-])/);
    expect(moved.goal).toContain("- MEDIUM src/b.ts:2 — The work queue drops a job.");
    expect(moved.goal).toContain(`- MEDIUM src/a.ts:1 — ${MEDIUM.scenario}`);
    expect({ acceptance: moved.acceptance, outOfScope: moved.outOfScope, touches: moved.touches, budget: moved.budgetMicrousd })
      .toEqual({ acceptance: before.acceptance, outOfScope: before.outOfScope, touches: before.touches, budget: before.budgetMicrousd });
    expect(store.getTask(follow)!.title).toBe("Follow up review findings on Fix work-2");
    expect(store.handle.prepare("SELECT detail FROM action_ledger WHERE task_id = ? AND action = 'follow-up parent moved'").get(follow)!["detail"]).toContain("work was replaced by work-2");

    const nextRun = finishedBuild(nextRef);
    landed("work-2", nextRun);
    expect(pass()).toEqual([{ followUp: follow, parent: "work-2", change: "lifted" }]);
    const lifted = store.getScope(follow)!;
    expect(lifted.goal).toContain(`work-2 (build #${nextRun})`);
    expect(lifted.goal).not.toContain("its latest build");
    expect(lifted.acceptance).toEqual(before.acceptance);
  });

  test("an Add tests follow-up names the replacement and its commit", () => {
    const run = finishedBuild(seed("work"));
    const filed = fileAddTestsTask(store, null, { runId: run, actor: "alex", filedVia: "cli" }, T0);
    if (!filed.ok) throw new Error(filed.message);
    const before = store.getScope(filed.id)!;
    expect(before.goal).toContain(`work (commit ${HEAD.slice(0, 7)})`);
    const nextRef = seed("work-2");
    finishedBuild(nextRef);
    store.setTaskState("work-2", "queued", T0);
    store.setTaskState("work", "cancelled", T0, {}, "Redone", "work-2");
    expect(pass()).toEqual([{ followUp: filed.id, parent: "work", change: "moved", to: "work-2" }]);
    const moved = store.getScope(filed.id)!;
    expect(moved.goal).toContain(`made by work-2 (commit ${HEAD.slice(0, 7)})`);
    expect(moved.goal).not.toMatch(/(?<![\w-])work(?![\w-])/);
    expect(moved.acceptance).toEqual(before.acceptance);
    expect(store.getTask(filed.id)!.title).toBe("Add tests for Fix work-2");
  });

  test("a cross-project replacement never leaks its id or title into restricted Work, task views, or follow-up goal/title", async () => {
    const PRIVATE_REPO = resolve("/repo/private");
    const run = finishedBuild(seed("work"));
    const follow = fileReviewFollowUp(store, { run, taskId: "work", repo: REPO, findings: [MEDIUM] }, T0)!;
    const beforeScope = store.getScope(follow)!;
    const beforeTitle = store.getTask(follow)!.title;

    // Replacement lives in a different project with a sensitive id and title.
    store.createTask({ id: "private-merger", title: "Secret private merger plan" }, T0);
    const privRef = store.refFor("built-in", "private-merger", "ours").id;
    store.placeTask(privRef, PRIVATE_REPO);
    propose(store, { taskId: "private-merger", goal: "secret work", now: T0 });
    expect(store.setTaskState("work", "cancelled", T0, {}, "Redone elsewhere", "private-merger").ok).toBe(true);

    expect(pass()).toEqual([{ followUp: follow, parent: "work", change: "moved", to: "private-merger" }]);
    expect(parentWaitOf(store, refOf(follow))).toBe("private-merger");

    // 1. Goal, title, and public-project ledger detail must NOT copy restricted details into REPO.
    expect(store.getScope(follow)!.goal).toBe(beforeScope.goal);
    expect(store.getScope(follow)!.goal).not.toContain("private-merger");
    expect(store.getTask(follow)!.title).toBe(beforeTitle);
    expect(store.getTask(follow)!.title).not.toContain("Secret private merger plan");
    const movedLedger = store.handle
      .prepare("SELECT detail FROM action_ledger WHERE task_id = ? AND action = 'follow-up parent moved' ORDER BY id DESC LIMIT 1")
      .get(follow);
    expect(String(movedLedger?.["detail"] ?? "")).not.toContain("private-merger");

    // 2. Dispatch diagnosis redacts for a reader limited to REPO.
    const diagnosis = diagnoseTaskDispatch(store, follow, T0, [REPO])!;
    expect(diagnosis.detail).toContain("a task in another project");
    expect(diagnosis.detail).not.toContain("private-merger");
    expect(diagnosis.blockerTaskId).toBeNull();

    // 3. Work index (single item and page) redacts for a restricted reader, while unrestricted still sees it.
    const restrictedAccess = { principal: "operator" as const, repos: [REPO] };
    const workItem = workIndexTask(store, follow, T0, restrictedAccess)!;
    expect(workItem.status.detail).toContain("a task in another project");
    expect(workItem.status.detail).not.toContain("private-merger");
    const pageItem = workIndexPage(store, T0, restrictedAccess, { view: "all", limit: 20 }).items.find(one => one.activeTaskId === follow)!;
    expect(pageItem.status.detail).toContain("a task in another project");
    expect(pageItem.status.detail).not.toContain("private-merger");
    expect(workIndexTask(store, follow, T0, ALL)!.status.detail).toContain("private-merger");

    // 4. Coordinator work summary also redacts against its admitted repos.
    const coordSummary = taskWorkSummaryOf(store, follow, T0, { principal: "coordinator", repos: [REPO] })!;
    expect(JSON.stringify(coordSummary)).not.toContain("private-merger");

    // 5. Task view data + rendered browser task view under a restricted project ceiling redacts both holds and dispatch.
    const views = createTaskViews({
      store,
      projectCounts: () => [],
      admissionList: () => [REPO],
      visible: repo => repo === REPO,
      familyOf: id => store.taskFamilyOf(id, [REPO], false),
      clock: () => T0,
      reviewFactsFor: () => null,
      evidenceRoot: dir,
      workAccess: () => ({ principal: "operator", repos: [REPO], includeUnplaced: false, viewer: "alex" }),
      mintApprovalNonce: () => "nonce",
      restricted: () => true,
      options: { store, evidenceRoot: dir } as TaskViewsRuntime["options"],
      sendScreen: () => {},
      chromeFor: () => ({} as ReturnType<TaskViewsRuntime["chromeFor"]>),
      unscopedMode: false,
      dockedConversation: () => null,
      liveRefreshSeconds: () => 5,
    });
    const viewInput = views.taskViewData(follow, { name: "alex", via: "bearer", role: "approver", generation: 1 }, null, { mintNonce: false })!;
    expect(viewInput).not.toBeNull();
    expect(JSON.stringify(viewInput.holds)).toContain("a task in another project");
    expect(JSON.stringify(viewInput.holds)).not.toContain("private-merger");
    expect(JSON.stringify(viewInput.dispatch)).toContain("a task in another project");
    expect(JSON.stringify(viewInput.dispatch)).not.toContain("private-merger");

    const rendered = buildTaskView(viewInput);
    expect(JSON.stringify(rendered)).toContain("a task in another project");
    expect(JSON.stringify(rendered)).not.toContain("private-merger");
    expect(JSON.stringify(rendered)).not.toContain("Secret private merger plan");
  });
});
