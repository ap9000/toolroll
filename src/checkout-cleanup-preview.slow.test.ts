import { expect, test } from "vitest";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { archiveTaskFamily } from "./store.js";
import { addApprover } from "./scope.js";
import { runOperate } from "./operate.js";
import { run } from "./exec.js";
import { COMPLETION_ACTION } from "./result-completion.js";
import { checkoutPlan, cleanCheckouts, cleanFinishedOnce, onceFileFor, readOnceInventory, type OnceInventory } from "./checkout-cleanup.js";
import { executeSweep } from "./storage-sweep.js";
import { file, repo, store, pool, T0, at, task, branchExists, removals, reopenStore, onceRuns, sweepDeps } from "../test/checkout-cleanup-fixture.js";

test("the one-time clean-up of finished tasks' leftovers: storage clean previews what goes and what stays and why, then --yes removes exactly that through the same rule", async () => {
  const alex = addApprover(store, "alex", T0);
  if (!alex.ok) throw new Error("alex");
  // Left behind before the fix: a revised task's earlier version (left Ready) beside its completed current version, a
  // put-away task that had failed, and one put away while still Ready.
  const earlier = await task("shop", "ready");
  const current = await task("shop-r2", "ready");
  store.handle.prepare("UPDATE task_ref SET revision_of = 'shop' WHERE external_id = 'shop-r2'").run();
  const result = store.handle.prepare("SELECT id FROM run WHERE branch = 'toolroll/shop-r2'").get()!["id"];
  store.recordAction({ at: T0.toISOString(), actor: "operator:alex", repo, taskId: "shop", runId: Number(result), action: COMPLETION_ACTION, outcome: "a".repeat(64), source: "work" });
  const failed = await task("shelved-failed", "queued");
  store.setTaskState("shelved-failed", "failed", T0);
  const shelved = await task("shelved-ready", "ready");
  // Put away with a person's unsaved file in it: never removed, and the preview says why.
  const unsaved = await task("shelved-unsaved", "ready");
  writeFileSync(join(unsaved, "half-done.md"), "a person's unsaved work\n");
  for (const id of ["shelved-failed", "shelved-ready", "shelved-unsaved"]) {
    expect(archiveTaskFamily(store, id, { by: "alex", byKind: "person", rule: null, reason: "Done with it" }, T0).ok).toBe(true);
  }
  const reviewing = await task("still-in-review", "ready");
  store.close();
  let lines: string[] = [];
  const cli = async (argv: string[]) => { lines = []; const code = await runOperate("storage", argv, line => { lines.push(line); }, { databaseFile: file, tempRoots: [] }); return { code, out: lines.join("\n") }; };
  try {
    const preview = await cli(["clean"]);
    expect(preview.code).toBe(0);
    expect(preview.out).toContain("Would remove 4 task folders");
    for (const path of [earlier, current, failed, shelved]) expect(preview.out).toContain(path);
    expect(preview.out).toContain(`${unsaved}  (has changes)`);
    expect(preview.out).toContain(`${reviewing}  (its result is waiting for review)`);
    for (const path of [earlier, current, failed, shelved, unsaved, reviewing]) expect(existsSync(path)).toBe(true);
    const json = JSON.parse((await cli(["clean", "--json"])).out) as { go: { path: string }[]; stay: { path: string; why: string }[] };
    expect(json.go.map(one => one.path).sort()).toEqual([earlier, current, failed, shelved].sort());
    expect(Object.fromEntries(json.stay.map(one => [one.path, one.why]))).toEqual({ [unsaved]: "has changes", [reviewing]: "waiting for review" });

    expect((await cli(["clean", "--yes", "--as", "alex", "--token", alex.token])).code).toBe(0);
    for (const path of [earlier, current, failed, shelved]) expect(existsSync(path)).toBe(false);
    expect(existsSync(join(unsaved, "half-done.md"))).toBe(true);
    expect(existsSync(reviewing)).toBe(true);
    // Once is enough: nothing more goes on a second look.
    expect((await cli(["clean"])).out).toContain("Nothing to clean up.\nStays (2):");
  } finally {
    reopenStore();
  }
  expect(removals().map(one => one.taskId).sort((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0))).toEqual(["shelved-failed", "shelved-ready", "shop", "shop-r2"]);
  for (const branch of ["toolroll/shop", "toolroll/shop-r2", "toolroll/shelved-failed", "toolroll/shelved-ready"]) expect(await branchExists(branch)).toBe(true);
});

/** One build of task `id` on its branch (made again from the branch if its checkout went): commits `file`, records its
 * head, finishes Ready and lets the checkout go. */
async function build(id: string, file: string, when: Date): Promise<{ path: string; runId: number; head: string }> {
  const ref = store.refFor("built-in", id).id;
  const leased = await pool.lease({ repo, branch: `toolroll/${id}`, base: "main", reuseBranch: true, runner: "builder-1", taskRef: ref, now: when });
  if (!leased.ok) throw new Error(leased.message);
  const path = leased.worktree.path;
  writeFileSync(join(path, file), `${file}\n`);
  await run("git", ["add", file], { cwd: path });
  await run("git", ["commit", "-qm", file], { cwd: path });
  const head = (await run("git", ["rev-parse", "HEAD"], { cwd: path })).stdout.trim();
  const runId = store.startRun({ taskRef: ref, leaseId: `l-${id}-${when.getTime()}`, runner: "builder-1", branch: `toolroll/${id}`, worktree: path,
    route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" }, now: when });
  store.recordOutcomeFacts(runId, { headRevision: head });
  store.finishRun(runId, { outcome: "built", now: when });
  expect((await pool.release(path, when)).ok).toBe(true);
  store.setTaskState(id, "done", when);
  return { path, runId, head };
}
/** The run's pull request, merged through Toolroll at exactly `head`. */
function mergedThroughToolroll(id: string, runId: number, head: string, when: Date): void {
  const publication = store.createPublicationIntent({ run: runId, taskRef: store.refFor("built-in", id).id, githubRepo: "alex/shop", remote: "origin", base: "main", head: `toolroll/${id}`, headSha: head, bodyHash: "x", draft: false }, when);
  store.markPublicationPushed(publication, when);
  store.markPublicationOpened(publication, runId, `https://github.com/alex/shop/pull/${runId}`, when);
  store.handle.prepare("INSERT INTO merge_intent (publication, grant_terms_hash, head_sha, method, state, created_at, settled_at) VALUES (?, 'h', ?, 'squash', 'merged', ?, ?)")
    .run(publication, head, when.toISOString(), when.toISOString());
}

test("a task rebuilt after its result merged keeps the new checkout for review in the worker's pass, a clean-up by hand and the one-time pass, until the new result merges", async () => {
  store.createTask({ id: "shop", title: "shop" }, T0);
  store.placeTask(store.refFor("built-in", "shop").id, repo);
  const first = await build("shop", "first.txt", T0);
  mergedThroughToolroll("shop", first.runId, first.head, at(1000));
  // The merged result's checkout goes; its branch stays.
  expect((await cleanCheckouts(store, pool, () => at(2000), { manual: false, actor: "worker", repo })).removed.map(one => one.path)).toEqual([first.path]);

  // Built again under the same task: the same branch, a new checkout, a new commit waiting for review.
  const again = await build("shop", "second.txt", at(3000));
  expect(again.path).toBe(first.path);
  expect(existsSync(join(again.path, "first.txt"))).toBe(true);
  expect((await cleanCheckouts(store, pool, () => at(4000), { manual: false, actor: "worker", repo })).removed).toEqual([]);
  expect((await checkoutPlan(store, pool, at(4000), { manual: true })).stay.map(one => [one.path, one.why])).toEqual([[again.path, "waiting for review"]]);
  const onceFile = onceFileFor(file);
  const once = await cleanFinishedOnce(store, pool, () => at(4000), { actor: "worker", file: onceFile });
  expect(once.removed).toEqual([]);
  expect(once.kept.map(one => [one.path, one.why])).toEqual([[again.path, "waiting for review"]]);
  expect(existsSync(join(again.path, "second.txt"))).toBe(true);

  // The new result merges at its own head: now it goes, and the branch holds both commits.
  mergedThroughToolroll("shop", again.runId, again.head, at(5000));
  expect((await cleanCheckouts(store, pool, () => at(6000), { manual: false, actor: "worker", repo })).removed.map(one => one.path)).toEqual([again.path]);
  expect(existsSync(again.path)).toBe(false);
  expect(await branchExists("toolroll/shop")).toBe(true);
  expect((await run("git", ["rev-parse", "toolroll/shop"], { cwd: repo })).stdout.trim()).toBe(again.head);
});

test("the storage sweep cleans every finished task's checkout once, past the worker's cap: preview saved first, unsaved work and results in review kept with why, branches kept, never again", async () => {
  const finished: string[] = [];
  for (let at0 = 0; at0 < 22; at0++) finished.push(await task(`done-${at0}`, "completed"));
  const unsaved = await task("done-unsaved", "completed");
  writeFileSync(join(unsaved, "half-done.md"), "a person's unsaved work\n");
  const reviewing = await task("in-review", "ready");
  const onceFile = onceFileFor(file);

  // The preview is on disk, naming every checkout that goes, before the first one goes.
  const seen: (OnceInventory | null)[] = [];
  // A person starts editing one of them after the preview: it is looked at again right before it goes, and stays.
  const edited = finished.shift()!;
  const done = await cleanFinishedOnce(store, pool, () => at(1000), { actor: "worker", file: onceFile, spare: () => {
    if (seen.length === 0) writeFileSync(join(edited, "started.md"), "a person's edit after the preview\n");
    seen.push(readOnceInventory(onceFile, file));
    return false;
  } });
  expect(seen.length).toBeGreaterThan(0);
  expect(seen[0]!.doneAt).toBeUndefined();
  expect(seen[0]!.go.map(one => one.path).sort()).toEqual([...finished, edited].sort());
  expect(Object.fromEntries(seen[0]!.stay.map(one => [one.path, one.words]))).toEqual({ [unsaved]: "has changes", [reviewing]: "its result is waiting for review" });

  expect(done.ran).toBe(true);
  expect(done.removed.map(one => one.path).sort()).toEqual([...finished].sort());
  for (const path of finished) expect(existsSync(path)).toBe(false);
  expect(existsSync(join(edited, "started.md"))).toBe(true);
  for (const id of ["done-1", "done-21"]) expect(await branchExists(`toolroll/${id}`)).toBe(true);
  expect(existsSync(join(unsaved, "half-done.md"))).toBe(true);
  expect(existsSync(reviewing)).toBe(true);
  const saved = readOnceInventory(onceFile, file)!;
  expect(saved.removed!.map(one => [one.path, one.taskId]).sort((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0))).toEqual(finished.map((path, n) => [path, `done-${n + 1}`]).sort((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0)));
  expect(saved.kept!.map(one => [one.path, one.taskId, one.why, one.words]).sort((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0))).toEqual([[edited, "done-0", "has changes", "has changes"],
    [unsaved, "done-unsaved", "has changes", "has changes"], [reviewing, "in-review", "waiting for review", "its result is waiting for review"]].sort((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0)));
  expect(removals()).toHaveLength(21);
  expect(onceRuns()).toHaveLength(1);
  expect(onceRuns()[0]!.detail).toContain(`Removed 21 finished task folders`);
  expect(onceRuns()[0]!.detail).toContain(onceFile);

  // A second sweep does nothing of the kind: no one-time part, nothing more removed, the inventory unchanged.
  const again = await executeSweep(store, sweepDeps(), () => at(2000));
  expect(again.parts.map(one => one.kind)).not.toContain("finished checkouts");
  expect(again.parts.find(one => one.kind === "checkouts")?.count).toBe(0);
  expect(removals()).toHaveLength(21);
  expect(onceRuns()).toHaveLength(1);
  expect(readOnceInventory(onceFile, file)).toEqual(saved);

  // `toolroll storage` says it happened and where the full list is.
  store.close();
  const lines: string[] = [];
  try { expect(await runOperate("storage", [], line => { lines.push(line); }, { databaseFile: file, tempRoots: [] })).toBe(0); } finally { reopenStore(); }
  expect(lines.join("\n")).toContain(`removed 21, kept 3; the full list with why each stayed: ${onceFile}`);
});
