/**
 * Which finished tasks let their checkout go (`taskStatuses`, the rule every clean-up reads): complete, merged,
 * cancelled or put away, and every earlier version of a revised task once its current version is finished. A task
 * still under way, or a result still waiting for review, keeps its checkout and its family's.
 */
import { afterEach, beforeEach, expect, test } from "vitest";
import { archiveTaskFamily, openStore, type Store } from "./store.js";
import { register } from "./runner.js";
import { COMPLETION_ACTION, MERGED_ACTION } from "./result-completion.js";
import { taskStatuses } from "./checkout-cleanup.js";

const T0 = new Date("2026-11-01T10:00:00.000Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const repo = "/tmp/checkout-cleanup-rule-repo";
let store: Store;

beforeEach(() => {
  store = openStore(":memory:");
  register(store, { name: "builder-1", host: "test", now: T0 });
});
afterEach(() => store.close());

type End = "ready" | "failed" | "queued" | "cancelled";
/** A task with one finished build on `toolroll/<id>`, left as `end` says; its run id. */
function task(id: string, end: End, when: Date, revisionOf?: string): number {
  store.createTask({ id, title: id }, when);
  const ref = store.refFor("built-in", id).id;
  store.placeTask(ref, repo);
  if (revisionOf !== undefined) store.handle.prepare("UPDATE task_ref SET revision_of = ? WHERE id = ?").run(revisionOf, ref);
  const runId = store.startRun({ taskRef: ref, leaseId: `l-${id}`, runner: "builder-1", branch: `toolroll/${revisionOf ?? id}`, worktree: `/tmp/wt/${id}`,
    route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" }, now: when });
  store.handle.prepare("UPDATE run SET head_revision = ? WHERE id = ?").run(`head-${id}`, runId);
  store.finishRun(runId, { outcome: end === "failed" ? "failed" : "built", now: when });
  if (end === "ready") store.setTaskState(id, "done", when);
  if (end === "failed") store.setTaskState(id, "failed", when);
  if (end === "cancelled") store.setTaskState(id, "cancelled", when);
  return runId;
}
/** A person completes the family: recorded on its root, against the current version's result. */
const complete = (root: string, runId: number, when: Date) =>
  store.recordAction({ at: when.toISOString(), actor: "operator:alex", repo, taskId: root, runId, action: COMPLETION_ACTION, outcome: "a".repeat(64), source: "work" });
const keepOf = (id: string, now = at(60)) => taskStatuses(store, now, null).byRef.get(store.refFor("built-in", id).id)?.keep;
const branchKeep = (branch: string, now = at(60)) => taskStatuses(store, now, null).byBranch.get(branch)?.keep;
const archive = (id: string, when: Date) => {
  const done = archiveTaskFamily(store, id, { by: "alex", byKind: "person", rule: null, reason: "Done with it" }, when);
  if (!done.ok) throw new Error(done.message);
};

test("superseded earlier versions of a revised task drop their own clean folders at once; the current version stays until complete", () => {
  task("shop", "ready", at(0));
  task("shop-r2", "failed", at(1), "shop");
  const latest = task("shop-r3", "ready", at(2), "shop-r2");
  // Earlier superseded versions drop their own clean folders right away; only the current version waits for review.
  expect([keepOf("shop"), keepOf("shop-r2"), keepOf("shop-r3")]).toEqual([null, null, "waiting for review"]);

  complete("shop", latest, at(3));
  expect([keepOf("shop"), keepOf("shop-r2"), keepOf("shop-r3")]).toEqual([null, null, null]);
  expect(branchKeep("toolroll/shop")).toBeNull();
});

test("a revision under way drops its superseded parent's own ref, while a branch shared by the revision stays protected", () => {
  const first = task("cart", "ready", at(0));
  complete("cart", first, at(1));
  // `task(...)` puts cart-r2's run on `toolroll/cart`, so the shared branch stays protected while cart-r2 is unfinished.
  task("cart-r2", "queued", at(2), "cart");
  expect([keepOf("cart"), keepOf("cart-r2")]).toEqual([null, "task not finished"]);
  expect(branchKeep("toolroll/cart")).toBe("task not finished");
  expect(branchKeep("toolroll/cart-r2")).toBe("task not finished");

  // Once cart-r2 runs on its own branch, a superseded parent on its own branch drops immediately.
  task("solo", "ready", at(0));
  store.createTask({ id: "solo-r2", title: "solo-r2" }, at(2));
  const soloChildRef = store.refFor("built-in", "solo-r2").id;
  store.placeTask(soloChildRef, repo);
  store.handle.prepare("UPDATE task_ref SET revision_of = 'solo' WHERE id = ?").run(soloChildRef);
  expect([keepOf("solo"), keepOf("solo-r2")]).toEqual([null, "task not finished"]);
  expect(branchKeep("toolroll/solo")).toBeNull();
});

test("a put-away task's checkout goes whatever state it was left in, even if a later revision exists on its own branch", () => {
  task("ready-shelved", "ready", at(0));
  task("failed-shelved", "failed", at(0));
  task("queued-shelved", "queued", at(0));
  task("still-ready", "ready", at(0));
  for (const id of ["ready-shelved", "failed-shelved", "queued-shelved"]) archive(id, at(5));
  expect([keepOf("ready-shelved"), keepOf("failed-shelved"), keepOf("queued-shelved"), keepOf("still-ready")]).toEqual([null, null, null, "waiting for review"]);
  expect(taskStatuses(store, at(60), null).byRef.get(store.refFor("built-in", "failed-shelved").id)?.finishedAt).toBe(at(5).toISOString());

  // Restored and revised: the superseded version's own folder goes; the new revision keeps its own branch.
  store.handle.prepare("DELETE FROM task_archive WHERE task_ref = ?").run(store.refFor("built-in", "failed-shelved").id);
  archive("failed-shelved", at(6));
  task("failed-shelved-r2", "queued", at(7), "failed-shelved");
  expect(keepOf("failed-shelved")).toBeNull();
  expect(keepOf("failed-shelved-r2")).toBe("task not finished");
});

/** The run's pull request, opened at `headSha` (its run's head unless given). */
function pullRequest(id: string, runId: number, when: Date, headSha = `head-${id}`): number {
  const publication = store.createPublicationIntent({ run: runId, taskRef: store.refFor("built-in", id).id, githubRepo: "alex/shop", remote: "origin", base: "main", head: `toolroll/${id}`, headSha, bodyHash: "x", draft: false }, when);
  store.markPublicationPushed(publication, when);
  store.markPublicationOpened(publication, runId, `https://github.com/alex/shop/pull/${runId}`, when);
  return publication;
}
const mergeIntent = (publication: number, state: string, when: Date, headSha: string) =>
  store.handle.prepare("INSERT INTO merge_intent (publication, grant_terms_hash, head_sha, method, state, created_at, settled_at) VALUES (?, 'h', ?, 'squash', ?, ?, ?)")
    .run(publication, headSha, state, when.toISOString(), state === "merged" ? when.toISOString() : null);
/** The PR watch's merged observation (written as it saw MERGED): the head GitHub actually merged. */
const observeMerged = (publication: number, headSha: string, when: Date) => {
  const p = store.handle.prepare("SELECT github_repo, pr_number FROM publication WHERE id = ?").get(publication)!;
  store.handle.prepare("INSERT OR REPLACE INTO ci_observation (github_repo, pr_number, head_sha, state, generation, observed_at) VALUES (?, ?, ?, 'none', 1, ?)")
    .run(p["github_repo"], p["pr_number"], headSha, when.toISOString());
};
/** The same task built again (Approve & build again): a newer result on the same task, Ready again. */
function rebuild(id: string, when: Date): number {
  const ref = store.refFor("built-in", id).id;
  const runId = store.startRun({ taskRef: ref, leaseId: `l-${id}-again`, runner: "builder-1", branch: `toolroll/${id}`, worktree: `/tmp/wt/${id}`,
    route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" }, now: when });
  store.handle.prepare("UPDATE run SET head_revision = ? WHERE id = ?").run(`head-${id}-again`, runId);
  store.finishRun(runId, { outcome: "built", now: when });
  store.setTaskState(id, "done", when);
  return runId;
}
const finishedAtOf = (id: string) => taskStatuses(store, at(60), null).byRef.get(store.refFor("built-in", id).id)?.finishedAt;

test("a result goes once its pull request merged at its exact head, on GitHub or through Toolroll; anything short of that waits for review", () => {
  // Merged on GitHub with nothing done in Toolroll: the PR watch saw MERGED at the result's head.
  const github = pullRequest("github", task("github", "ready", at(0)), at(1));
  observeMerged(github, "head-github", at(2));
  store.recordPublicationRemoteState(github, "MERGED", at(2));
  // Merged on GitHub, its follow-up recorded the merge.
  const followed = pullRequest("followed", task("followed", "ready", at(0)), at(1));
  observeMerged(followed, "head-followed", at(3));
  store.handle.prepare("INSERT INTO pull_request_follow (publication, merged_at, created_at, updated_at) VALUES (?, ?, ?, ?)").run(followed, at(3).toISOString(), at(1).toISOString(), at(3).toISOString());
  // Merged through Toolroll.
  mergeIntent(pullRequest("toolroll", task("toolroll", "ready", at(0)), at(1)), "merged", at(4), "head-toolroll");
  // Its merge still pending; its pull request merged at another head than the result's; one never opened.
  mergeIntent(pullRequest("pending", task("pending", "ready", at(0)), at(1)), "pending", at(1), "head-pending");
  store.recordPublicationRemoteState(pullRequest("elsewhere", task("elsewhere", "ready", at(0)), at(1), "some-other-head"), "MERGED", at(2));
  const unopened = store.createPublicationIntent({ run: task("unopened", "ready", at(0)), taskRef: store.refFor("built-in", "unopened").id, githubRepo: "alex/shop", remote: "origin", base: "main", head: "toolroll/unopened", headSha: "head-unopened", bodyHash: "x", draft: false }, at(1));
  store.recordPublicationRemoteState(unopened, "MERGED", at(2));

  expect(["github", "followed", "toolroll", "pending", "elsewhere", "unopened"].map(id => keepOf(id))).toEqual([null, null, null, "waiting for review", "waiting for review", "waiting for review"]);
  expect(["github", "followed", "toolroll"].map(finishedAtOf)).toEqual([at(2), at(3), at(4)].map(one => one.toISOString()));
});

test("a GitHub merge counts only at the head GitHub actually merged: commits pushed on top of the result keep it waiting for review", () => {
  // Someone pushed another commit to the open pull request and merged it on GitHub: the watch saw the other head.
  const pushedOnTop = pullRequest("pushed-on-top", task("pushed-on-top", "ready", at(0)), at(1));
  observeMerged(pushedOnTop, "someone-elses-head", at(2));
  store.recordPublicationRemoteState(pushedOnTop, "MERGED", at(2));
  store.handle.prepare("INSERT INTO pull_request_follow (publication, merged_at, merged_by, created_at, updated_at) VALUES (?, ?, 'GitHub', ?, ?)").run(pushedOnTop, at(2).toISOString(), at(1).toISOString(), at(2).toISOString());
  // Marked merged with no observation of which head merged: unproven.
  store.recordPublicationRemoteState(pullRequest("unseen-head", task("unseen-head", "ready", at(0)), at(1)), "MERGED", at(2));
  // Merged through Toolroll's own pull request merge (its ledger row): it goes, unless the watch saw another head merge.
  const ledger = (id: string) => {
    const runId = task(id, "ready", at(0));
    const publication = pullRequest(id, runId, at(1));
    store.handle.prepare("INSERT INTO pull_request_follow (publication, merged_at, merged_by, created_at, updated_at) VALUES (?, ?, 'alex', ?, ?)").run(publication, at(3).toISOString(), at(1).toISOString(), at(3).toISOString());
    store.recordPublicationRemoteState(publication, "MERGED", at(3));
    store.recordAction({ at: at(3).toISOString(), actor: "alex", repo, taskId: id, runId, action: MERGED_ACTION, outcome: "merged", source: "work" });
    return publication;
  };
  ledger("toolroll-merged");
  observeMerged(ledger("toolroll-merged-elsewhere"), "someone-elses-head", at(4));

  expect(["pushed-on-top", "unseen-head", "toolroll-merged", "toolroll-merged-elsewhere"].map(id => keepOf(id)))
    .toEqual(["waiting for review", "waiting for review", null, "waiting for review"]);
  expect(finishedAtOf("toolroll-merged")).toBe(at(3).toISOString());
});

test("a completion counts only for the result it names: an older result completed after a rebuild leaves the newer one waiting for review", () => {
  const older = task("rebuilt", "ready", at(0));
  const newer = rebuild("rebuilt", at(2));
  complete("rebuilt", older, at(4));
  expect(keepOf("rebuilt")).toBe("waiting for review");
  expect(branchKeep("toolroll/rebuilt")).toBe("waiting for review");

  complete("rebuilt", newer, at(5));
  expect(keepOf("rebuilt")).toBeNull();
});

test("a task built again after its result merged or was completed waits for review: only its current result counts", () => {
  mergeIntent(pullRequest("merged-then-rebuilt", task("merged-then-rebuilt", "ready", at(0)), at(1)), "merged", at(2), "head-merged-then-rebuilt");
  const githubThenRebuilt = pullRequest("github-then-rebuilt", task("github-then-rebuilt", "ready", at(0)), at(1));
  observeMerged(githubThenRebuilt, "head-github-then-rebuilt", at(2));
  store.recordPublicationRemoteState(githubThenRebuilt, "MERGED", at(2));
  complete("completed-then-rebuilt", task("completed-then-rebuilt", "ready", at(0)), at(2));
  // A completion recorded by task id alone counts for the result it came after.
  const byId = (id: string, when: Date) => store.recordAction({ at: when.toISOString(), actor: "operator:alex", repo, taskId: id, runId: null, action: COMPLETION_ACTION, outcome: "a".repeat(64), source: "work" });
  task("id-completed", "ready", at(0));
  byId("id-completed", at(2));
  task("id-completed-then-rebuilt", "ready", at(0));
  byId("id-completed-then-rebuilt", at(2));
  expect(["merged-then-rebuilt", "github-then-rebuilt", "completed-then-rebuilt", "id-completed", "id-completed-then-rebuilt"].map(id => keepOf(id))).toEqual([null, null, null, null, null]);

  for (const id of ["merged-then-rebuilt", "github-then-rebuilt", "completed-then-rebuilt", "id-completed-then-rebuilt"]) rebuild(id, at(5));
  expect(["merged-then-rebuilt", "github-then-rebuilt", "completed-then-rebuilt", "id-completed", "id-completed-then-rebuilt"].map(id => keepOf(id)))
    .toEqual(["waiting for review", "waiting for review", "waiting for review", null, "waiting for review"]);
  expect(branchKeep("toolroll/merged-then-rebuilt")).toBe("waiting for review");

  // The new result completed (by its run) or merged: it goes again.
  complete("completed-then-rebuilt", Number(store.handle.prepare("SELECT MAX(id) AS id FROM run WHERE branch = 'toolroll/completed-then-rebuilt'").get()!["id"]), at(6));
  expect(keepOf("completed-then-rebuilt")).toBeNull();
  const newest = (id: string) => Number(store.handle.prepare("SELECT MAX(id) AS id FROM run WHERE branch = ?").get(`toolroll/${id}`)!["id"]);
  mergeIntent(pullRequest("merged-then-rebuilt", newest("merged-then-rebuilt"), at(6), "head-merged-then-rebuilt-again"), "merged", at(7), "head-merged-then-rebuilt-again");
  expect([keepOf("merged-then-rebuilt"), branchKeep("toolroll/merged-then-rebuilt")]).toEqual([null, null]);
  expect(taskStatuses(store, at(60), null).byRef.get(store.refFor("built-in", "merged-then-rebuilt").id)?.mergedRun).toBe(newest("merged-then-rebuilt"));
});

/** A repair run on the task that finished at `when` with `head` (null: none recorded): work after its result. */
function repairRun(id: string, when: Date, head: string | null): void {
  const ref = store.refFor("built-in", id).id;
  const parent = store.handle.prepare("SELECT MAX(id) AS id FROM run WHERE task_ref = ? AND role = 'builder'").get(ref)!["id"];
  store.handle.prepare(`INSERT INTO run (task_ref, lease_id, runner, role, parent_run, branch, worktree, started_at, finished_at, head_revision)
    VALUES (?, ?, 'builder-1', 'repair', ?, ?, ?, ?, ?, ?)`).run(ref, `l-${id}-repair-${when.getTime()}`, parent, `toolroll/${id}`, `/tmp/wt/${id}`, when.toISOString(), when.toISOString(), head);
}

test("a merge counts only while its run is still the newest work at that head: a repair after it with another head waits for review", () => {
  const merged = (id: string) => mergeIntent(pullRequest(id, task(id, "ready", at(0)), at(1)), "merged", at(2), `head-${id}`);
  const github = (id: string) => {
    const publication = pullRequest(id, task(id, "ready", at(0)), at(1));
    observeMerged(publication, `head-${id}`, at(2));
    store.recordPublicationRemoteState(publication, "MERGED", at(2));
  };
  merged("toolroll-then-repaired");
  github("github-then-repaired");
  merged("repaired-at-same-head");
  merged("repaired-unknown-head");
  merged("repaired-before-it-finished");
  expect(["toolroll-then-repaired", "github-then-repaired", "repaired-at-same-head", "repaired-unknown-head", "repaired-before-it-finished"].map(id => keepOf(id))).toEqual([null, null, null, null, null]);

  repairRun("toolroll-then-repaired", at(5), "head-toolroll-then-repaired-fixed");
  repairRun("github-then-repaired", at(5), "head-github-then-repaired-fixed");
  repairRun("repaired-at-same-head", at(5), "head-repaired-at-same-head");
  repairRun("repaired-unknown-head", at(5), null);
  // A repair of the build itself finishes before the build does: part of the merged result.
  repairRun("repaired-before-it-finished", new Date(at(0).getTime() - 1000), "head-mid-build");
  expect(["toolroll-then-repaired", "github-then-repaired", "repaired-at-same-head", "repaired-unknown-head", "repaired-before-it-finished"].map(id => keepOf(id)))
    .toEqual(["waiting for review", "waiting for review", null, "waiting for review", null]);
  expect(["toolroll-then-repaired", "github-then-repaired", "repaired-at-same-head"].map(id => branchKeep(`toolroll/${id}`))).toEqual(["waiting for review", "waiting for review", null]);
  expect(taskStatuses(store, at(60), null).byRef.get(store.refFor("built-in", "repaired-at-same-head").id)?.mergedRun)
    .toBe(Number(store.handle.prepare("SELECT MIN(id) AS id FROM run WHERE branch = 'toolroll/repaired-at-same-head'").get()!["id"]));
});

test("a cancelled current version finishes the versions before it too", () => {
  task("dropped", "ready", at(0));
  task("dropped-r2", "cancelled", at(1), "dropped");
  expect([keepOf("dropped"), keepOf("dropped-r2"), branchKeep("toolroll/dropped")]).toEqual([null, null, null]);
});
