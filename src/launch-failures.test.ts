import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { resolve } from "node:path";
import { openStore, type Store } from "./store.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import { acquire } from "./claim.js";
import { diagnoseTaskDispatch, taskReadinessBlocker } from "./dispatch.js";
import { workIndexPage } from "./work-index.js";
import { CODE_READING, NEEDS, hasInternalWords } from "./needs-you.js";
import {
  CONTENTION_FREE_TRIES, CONTENTION_SURFACE_AT, LAUNCH_BACKOFF_BASE_MS, LAUNCH_BACKOFF_CAP_MS, PERSISTENT_SURFACE_AT,
  clearLaunchFailures, failLaunch, launchBackoffMs, launchHoldOwner, launchStreakOf, noteLaunchFailure,
} from "./launch-failures.js";

// The live 0.9.152 worker: one task's launch failed "(git)" thousands of times, every pass, while its page said
// "Building" and nobody was told. A failed launch now backs off, says why, and asks a person once.
const T0 = new Date("2026-12-08T06:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const REPO = resolve("/repo/launch");
const NESTED = "/pool/standing-orders/toolroll-t-a-0123abcd has a nested repository at evidence/tmp/demo, so git won't run there (Toolroll won't run git here: the checkout contains a nested repository)";

describe("launch failures never loop", () => {
  let store: Store;
  let taskRef: number;
  const notes = () => store.handle.prepare("SELECT subject, body FROM notification WHERE kind = 'launch-blocked'").all();
  const fail = (reason: string, now: Date, message = NESTED) => noteLaunchFailure(store, { taskRef, taskId: "t-a", reason, message }, now);
  const claim = (runner: string, now: Date, lease: string) => acquire(store, taskRef, runner, { token: `tok-${runner}`, now, newLeaseId: () => lease });

  beforeEach(() => {
    store = openStore(":memory:");
    for (const name of ["runner-a", "runner-b"]) register(store, { name, host: "test", capacity: 2, repos: [REPO], now: T0, newToken: () => `tok-${name}` });
    store.createTask({ id: "t-a", title: "a task whose checkout git refuses" }, T0);
    taskRef = store.refFor("built-in", "t-a").id;
    store.placeTask(taskRef, REPO);
  });
  afterEach(() => store.close());

  const approveTask = () => {
    for (const phase of ["plan", "build", "review"]) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", T0);
    const added = addApprover(store, "alex", T0);
    if (!added.ok) throw new Error("approver");
    propose(store, { taskId: "t-a", goal: "the work", now: T0 });
    const approved = approve(store, "t-a", "alex", T0, store.getScope("t-a")!.digest, added.token);
    if (!approved.ok) throw new Error(approved.reason);
  };

  test("persistent failures back off, doubling, then wait on a person once, with their words and Try again", () => {
    let now = T0;
    for (let count = 1; count < PERSISTENT_SURFACE_AT; count++) {
      expect(fail("git", now)).toEqual({ kind: "backoff", count, until: new Date(now.getTime() + launchBackoffMs(count)) });
      expect(store.activeHolds(taskRef, now)).toMatchObject([{ ownerKind: "backoff", ownerId: launchHoldOwner(taskRef) }]);
      const read = diagnoseTaskDispatch(store, "t-a", now);
      expect(read).toMatchObject({ code: "retry-scheduled", condition: "retrying" });
      expect(read?.detail).toContain("evidence/tmp/demo");
      now = new Date(now.getTime() + launchBackoffMs(count));
      expect(store.activeHolds(taskRef, now)).toEqual([]);
    }
    expect(notes()).toEqual([]);

    expect(fail("git", now)).toEqual({ kind: "needs-you", count: PERSISTENT_SURFACE_AT, paged: true });
    expect(store.activeHolds(taskRef, at(365 * 86_400_000))).toMatchObject([{ ownerId: launchHoldOwner(taskRef), until: null }]);
    expect(notes()).toHaveLength(1);
    expect(String(notes()[0]?.["body"])).toContain("nested repository at evidence/tmp/demo");
    const read = diagnoseTaskDispatch(store, "t-a", now);
    expect(read).toMatchObject({ code: "launch-blocked", condition: "waiting", action: "unhold", summary: "Can't start" });
    expect(read?.detail).toContain("Remove that folder");
    expect(CODE_READING["launch-blocked"]).toMatchObject({ stage: "needs-you", need: "launch", act: "unhold" });
    expect(NEEDS.launch.action).toEqual({ code: "unhold", label: "Try again" });
    const row = workIndexPage(store, now, { principal: "operator", repos: [REPO] }).items.find(one => one.rootId === "t-a")!;
    expect(row.status).toMatchObject({ label: "Needs you", views: expect.arrayContaining(["needs-you"]) });
    // The list keeps to plain words: a path naming the "evidence" folder reads there as the need's own sentence.
    expect(row.status.detail).toBe(NEEDS.launch.sentence({}));
    expect(hasInternalWords(row.status.detail ?? "")).toBe(false);
    expect(row.primaryAction).toMatchObject({ code: "unhold", label: "Try again" });

    // A later report (another lane) says nothing new, and nothing but a person lifts the hold.
    expect(fail("git", at(3_600_000))).toMatchObject({ kind: "needs-you", paged: false });
    clearLaunchFailures(store, taskRef, at(3_650_000));
    expect(store.activeHolds(taskRef, at(3_650_000))).toHaveLength(1);
    expect(notes()).toHaveLength(1);

    // Try again: the hold goes, and the streak starts over.
    expect(store.unhold(taskRef, {}, at(3_700_000))).toBe(true);
    expect(store.activeHolds(taskRef, at(3_700_000))).toEqual([]);
    expect(launchStreakOf(store, taskRef)).toBeNull();
    expect(fail("git", at(3_800_000))).toMatchObject({ kind: "backoff", count: 1 });
  });

  test("the wait doubles from its base and never passes its cap", () => {
    expect([1, 2, 3, 4].map(launchBackoffMs)).toEqual([1, 2, 4, 8].map(times => times * LAUNCH_BACKOFF_BASE_MS));
    expect(launchBackoffMs(40)).toBe(LAUNCH_BACKOFF_CAP_MS);
  });

  // Codex review: alternating persistent reasons reset the count to one each time, so they retried forever.
  test("different persistent failures in a row count together and still stop the retries", () => {
    let now = T0;
    const reasons = ["git", "dirty", "reservation", "git"];
    reasons.forEach((reason, index) => {
      const verdict = fail(reason, now, `${reason} went wrong`);
      if (index < reasons.length - 1) {
        expect(verdict).toMatchObject({ kind: "backoff", count: index + 1 });
        if (verdict.kind === "backoff") now = verdict.until;
      } else expect(verdict).toMatchObject({ kind: "needs-you", count: PERSISTENT_SURFACE_AT, paged: true });
    });
  });

  test("contention is retried at once a few times, then backs off, and only a long run of it asks a person", () => {
    let now = T0;
    for (let count = 1; count <= CONTENTION_FREE_TRIES; count++) {
      expect(fail("in-use", now, "busy")).toEqual({ kind: "retry", count });
      expect(store.activeHolds(taskRef, now)).toEqual([]);
    }
    for (let count = CONTENTION_FREE_TRIES + 1; count < CONTENTION_SURFACE_AT; count++) {
      const verdict = fail("in-use", now, "busy");
      expect(verdict).toMatchObject({ kind: "backoff", count });
      if (verdict.kind === "backoff") now = verdict.until;
    }
    expect(fail("in-use", now, "busy")).toMatchObject({ kind: "needs-you", count: CONTENTION_SURFACE_AT, paged: true });
  });

  // Codex review: after one persistent failure, every later "in use" was ignored, so it retried forever unseen.
  test("contention after a persistent failure is still counted, keeps the real failure's words, and never shortens its wait", () => {
    expect(fail("git", T0)).toMatchObject({ kind: "backoff", count: 1 });
    // Another lane's contention while that hold stands: counted, and the hold keeps its own end.
    expect(fail("in-use", at(1_000), "busy")).toMatchObject({ kind: "backoff", count: 1, until: at(LAUNCH_BACKOFF_BASE_MS) });
    let now = at(LAUNCH_BACKOFF_BASE_MS);
    let last = fail("in-use", now, "busy");
    for (let count = 3; count <= CONTENTION_SURFACE_AT; count++) {
      if (last.kind === "backoff") now = last.until;
      last = fail("in-use", now, "busy");
    }
    expect(last).toMatchObject({ kind: "needs-you", paged: true });
    expect(diagnoseTaskDispatch(store, "t-a", now)?.detail).toContain("evidence/tmp/demo");
  });

  // Codex review: the claim was handed back before the hold was written, so another builder could take the task,
  // finish it, and leave a hold behind.
  test("the hold is written before the claim goes back, in one transaction; a task someone else took or finished gets none", () => {
    approveTask();
    expect(claim("runner-a", T0, "lease-a").ok).toBe(true);
    let heldWhenReleased: number | null = null;
    const verdict = failLaunch(store, { taskRef, taskId: "t-a", reason: "git", message: NESTED, lease: "lease-a" }, () => {
      heldWhenReleased = store.activeHolds(taskRef, T0).length;
      store.handle.prepare("UPDATE claim SET released_at = ? WHERE lease_id = ?").run(T0.toISOString(), "lease-a");
    }, T0);
    expect(verdict).toMatchObject({ kind: "backoff", count: 1 });
    expect(heldWhenReleased).toBe(1);
    // No other builder can take it while it backs off (the claim re-proves readiness: acquireIfReady).
    expect(taskReadinessBlocker(store, taskRef, at(1_000))).toMatchObject({ code: "hold" });

    // A slow builder's report arrives after someone else took the task: nothing is written; nor once it finished.
    const later = at(LAUNCH_BACKOFF_BASE_MS + 1_000);
    expect(claim("runner-b", later, "lease-b2").ok).toBe(true);
    expect(failLaunch(store, { taskRef, taskId: "t-a", reason: "dirty", message: "late", lease: "lease-a" }, () => undefined, later)).toEqual({ kind: "ignored" });
    expect(store.setTaskState("t-a", "done", at(LAUNCH_BACKOFF_BASE_MS + 2_000))).toEqual({ ok: true });
    expect(failLaunch(store, { taskRef, taskId: "t-a", reason: "git", message: NESTED, lease: "lease-a" }, () => undefined, at(LAUNCH_BACKOFF_BASE_MS + 3_000))).toEqual({ kind: "ignored" });
    expect(store.ownedHold("backoff", launchHoldOwner(taskRef))).toBeNull();
  });

  test("a task that finishes or is cancelled drops its launch hold, even one waiting on a person", () => {
    for (let count = 0; count < PERSISTENT_SURFACE_AT; count++) fail("git", at(count * 3_600_000));
    expect(store.activeHolds(taskRef, at(10 * 3_600_000))).toHaveLength(1);
    expect(store.setTaskState("t-a", "done", at(11 * 3_600_000))).toEqual({ ok: true });
    expect(store.ownedHold("backoff", launchHoldOwner(taskRef))).toBeNull();

    store.createTask({ id: "t-b", title: "cancelled while held" }, T0);
    const other = store.refFor("built-in", "t-b").id;
    noteLaunchFailure(store, { taskRef: other, taskId: "t-b", reason: "git", message: NESTED }, T0);
    expect(store.setTaskState("t-b", "cancelled", at(1_000))).toEqual({ ok: true });
    expect(store.ownedHold("backoff", launchHoldOwner(other))).toBeNull();
  });

  // Codex review: cleanup read a lapsed row and then deleted by owner, so a hold written in between was deleted.
  test("a launch that reached its agent clears only the exact lapsed row it read", () => {
    fail("git", T0);
    clearLaunchFailures(store, taskRef, at(1_000));
    expect(store.activeHolds(taskRef, at(1_000))).toHaveLength(1);
    const stale = store.ownedHold("backoff", launchHoldOwner(taskRef))!;
    // Rewritten between the read and the delete (another lane's failure, now with no end).
    store.holdOwned({ taskRef, ownerKind: "backoff", ownerId: launchHoldOwner(taskRef), reason: stale.reason, until: null }, at(60_000));
    expect(store.releaseLapsedHold(stale, at(120_000))).toBe(false);
    expect(store.activeHolds(taskRef, at(120_000))).toHaveLength(1);
    // A lapsed row nobody touched goes.
    store.unhold(taskRef, {}, at(130_000));
    fail("git", at(140_000));
    clearLaunchFailures(store, taskRef, at(140_000 + LAUNCH_BACKOFF_BASE_MS));
    expect(launchStreakOf(store, taskRef)).toBeNull();
  });
});
