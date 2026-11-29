/**
 * `toolroll release --new` sets the earlier release task aside (release-supersede.ts), in a real plane database: a
 * queued task is stopped, cancelled, put away and loses its approval and release; a live attempt is asked to stop and
 * nothing else happens until it is quiescent; a release that began merging is refused; every step is safe to repeat,
 * and the task's history stays.
 */
import { afterEach, describe, expect, test } from "vitest";
import { acquire, finalize } from "./claim.js";
import { register } from "./runner.js";
import { archiveOf as taskArchiveOf, releaseAuthorityOfTask, type Store } from "./store.js";
import { supersedeReleaseTask } from "./release-supersede.js";
import { taskControlOf } from "./task-control.js";
import { RELEASE_NOW, releaseFixture, type ReleaseFixture } from "../test/release-fixture.js";

let f: ReleaseFixture | null = null;
afterEach(() => { f?.close(); f = null; });
const BY = "toolroll release --new";
/** The binding a journal records for the fixture's task: its scope digest and its release's id and generation. */
const bound = (f: ReleaseFixture) => {
  const authority = releaseAuthorityOfTask(f.store, f.taskId)?.authority ?? null;
  return { taskId: f.taskId, scopeDigest: f.store.getScope(f.taskId)?.digest ?? null, authority: authority === null ? null : { id: authority.id, generation: authority.generation }, by: BY };
};
const approvedBy = (store: Store, taskId: string) => store.handle.prepare("SELECT approved_by FROM task_scope WHERE task_id = ?").get(taskId)?.["approved_by"] ?? null;

describe("setting an earlier release task aside", () => {
  test("a task with no live attempt: stopped, cancelled, put away, no approval and no release left; again is a no-op", () => {
    f = releaseFixture();
    const authority = releaseAuthorityOfTask(f.store, f.taskId)?.authority.id ?? null;
    const binding = bound(f);
    const answer = supersedeReleaseTask(f.store, binding, RELEASE_NOW);
    expect(answer).toEqual({ state: "done", steps: ["held", "cancelled", "approval-withdrawn", ...(authority === null ? [] : ["authority-revoked"]), "archived"] });
    expect(f.store.getTask(f.taskId)?.state).toBe("cancelled");
    expect(approvedBy(f.store, f.taskId)).toBeNull();
    expect(taskArchiveOf(f.store, f.taskId)).not.toBeNull();
    if (authority !== null) expect(releaseAuthorityOfTask(f.store, f.taskId)?.authority.state).toBe("revoked");
    // Its scope (the evidence of what was asked) stays; the ledger says what was done, once.
    expect(f.store.getScope(f.taskId)?.digest).toBeTruthy();
    expect(supersedeReleaseTask(f.store, binding, RELEASE_NOW)).toEqual({ state: "done", steps: [] });
    expect(f.store.handle.prepare("SELECT COUNT(*) AS n FROM action_ledger WHERE task_id = ? AND action = 'release superseded'").get(f.taskId)?.["n"]).toBe(1);
  });

  test("a live attempt is asked to stop, exactly that one, and nothing is cancelled, revoked or put away until it is quiescent", () => {
    f = releaseFixture();
    const store = f.store, ref = store.lookupRef(f.taskId)!;
    register(store, { name: "worker", host: "test", capacity: 1, repos: [f.repo], now: RELEASE_NOW, newToken: () => "worker-token" });
    const claim = acquire(store, ref.id, "worker", { token: "worker-token", now: RELEASE_NOW, newLeaseId: () => "lease-1" });
    if (!claim.ok) throw new Error(claim.reason);
    const route = store.routeAuthorityFor(ref.id, "builder");
    if (!route?.ok) throw new Error("route");
    const run = store.startRun({ taskRef: ref.id, leaseId: claim.claim.leaseId, runner: "worker", branch: "b", worktree: f.repo, route: route.stamp, now: RELEASE_NOW });
    const binding = bound(f);
    const first = supersedeReleaseTask(store, binding, RELEASE_NOW);
    expect(first).toMatchObject({ state: "stopping", steps: ["held", "stop-requested"] });
    expect(store.stopOf(run)).toMatchObject({ requestedBy: BY });
    expect(store.getTask(f.taskId)?.state).not.toBe("cancelled");
    expect(approvedBy(store, f.taskId)).toBe("alex");
    expect(taskArchiveOf(store, f.taskId)).toBeNull();
    // Asked again while it stops: nothing more, and the stop isn't asked twice.
    expect(supersedeReleaseTask(store, binding, RELEASE_NOW)).toMatchObject({ state: "stopping", steps: [] });
    // The worker settles the interrupted attempt; once quiescent, the rest follows.
    finalize(store, claim.claim.leaseId, { kind: "interrupted", runId: run, taskId: f.taskId, stopRun: run, now: RELEASE_NOW });
    if (taskControlOf(store, ref.id, RELEASE_NOW).kind === "stopping") store.settleRunStop(run, "interrupted", RELEASE_NOW);
    expect(supersedeReleaseTask(store, binding, RELEASE_NOW)).toMatchObject({ state: "done" });
    expect(taskArchiveOf(store, f.taskId)).not.toBeNull();
    // The attempt's own record is kept.
    expect(store.getRun(run)?.outcome).not.toBeNull();
  });

  test("refused once the release began merging, before any step", () => {
    f = releaseFixture();
    const authority = releaseAuthorityOfTask(f.store, f.taskId)?.authority;
    if (authority === undefined) throw new Error("the fixture's approval opened no release");
    f.store.handle.prepare("UPDATE release_authority SET state = 'merge-reserved' WHERE id = ?").run(authority.id);
    expect(supersedeReleaseTask(f.store, { ...bound(f), authority: { id: authority.id, generation: authority.generation } }, RELEASE_NOW)).toMatchObject({ state: "refused", merging: true });
    expect(approvedBy(f.store, f.taskId)).toBe("alex");
    expect(taskArchiveOf(f.store, f.taskId)).toBeNull();
  });

  /** Nothing about the task changed by a refused set-aside: its approval, its state, its release and no pause. */
  const untouched = (f: ReleaseFixture) => {
    expect(approvedBy(f.store, f.taskId)).toBe("alex");
    expect(f.store.getTask(f.taskId)?.state).not.toBe("cancelled");
    expect(taskArchiveOf(f.store, f.taskId)).toBeNull();
    expect(f.store.handle.prepare("SELECT COUNT(*) AS n FROM hold WHERE task_ref = ?").get(f.store.lookupRef(f.taskId)!.id)?.["n"]).toBe(0);
  };

  test("a release that moved on since the journal recorded it (a newer generation, or one the journal never knew) is refused, nothing withdrawn", () => {
    f = releaseFixture();
    const authority = releaseAuthorityOfTask(f.store, f.taskId)?.authority;
    if (authority === undefined) throw new Error("the fixture's approval opened no release");
    expect(supersedeReleaseTask(f.store, { ...bound(f), authority: null }, RELEASE_NOW)).toMatchObject({ state: "refused", merging: false });
    expect(supersedeReleaseTask(f.store, { ...bound(f), authority: { id: authority.id, generation: authority.generation - 1 } }, RELEASE_NOW)).toMatchObject({ state: "refused" });
    expect(supersedeReleaseTask(f.store, { ...bound(f), scopeDigest: "another-digest" }, RELEASE_NOW)).toMatchObject({ state: "refused" });
    untouched(f);
  });

  test("release work still in flight refuses before anything is cancelled or withdrawn", () => {
    f = releaseFixture();
    const authority = releaseAuthorityOfTask(f.store, f.taskId)!.authority;
    f.store.handle.prepare("UPDATE release_authority SET state = 'deploying' WHERE id = ?").run(authority.id);
    f.store.handle.prepare(`INSERT INTO release_operation (id, authority, kind, task_id, candidate, epoch, state, reserved_at)
      VALUES ('op-1', ?, 'deploy', ?, ?, 1, 'running', ?)`).run(authority.id, f.taskId, f.approved, RELEASE_NOW.toISOString());
    expect(supersedeReleaseTask(f.store, bound(f), RELEASE_NOW)).toMatchObject({ state: "refused", why: expect.stringContaining("in flight") });
    untouched(f);
  });
});
