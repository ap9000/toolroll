/**
 * The one-time clean-up of finished tasks' leftover folders on an installation that already has them: the service's
 * first pass after a deploy runs it (a recent sweep and running work don't hold it back), `toolroll storage clean
 * --finished [--yes]` runs the same pass by hand, and either way it runs once, keeps branches and unsaved work, and
 * saves what it removed and what it kept with why.
 */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveTaskFamily, openStore, type Store } from "./store.js";
import { register } from "./runner.js";
import { addApprover } from "./scope.js";
import { runOperate } from "./operate.js";
import { run } from "./exec.js";
import { COMPLETION_ACTION } from "./result-completion.js";
import { WorktreePool } from "./worktree.js";
import { ONCE_ACTION, ONCE_ATTEMPTS, onceDatabase, onceFileFor, readOnceInventory } from "./checkout-cleanup.js";
import { acquireDeploymentLock } from "./deploy-lock.js";
import { executeSweep, saveSweep, SWEEP_CURSOR } from "./storage-sweep.js";
import type { SweepSupervisor } from "./storage-sweep-process.js";
import { idleStorageSweep, sweepSchedule } from "./storage-sweep-schedule.js";

const DAY = 86_400_000;
const NOW = new Date(Date.now() - 60_000);
const at = (ms: number) => new Date(NOW.getTime() + ms);
let dir: string, file: string, repo: string, store: Store, pool: WorktreePool, onceFile: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "so-once-install-"));
  // The installation's own state folder, home and config folders: nothing reaches the person's.
  for (const one of ["home", "xdg-config", "xdg-data", "state"]) mkdirSync(join(dir, one));
  vi.stubEnv("HOME", join(dir, "home"));
  vi.stubEnv("XDG_CONFIG_HOME", join(dir, "xdg-config"));
  vi.stubEnv("XDG_DATA_HOME", join(dir, "xdg-data"));
  vi.stubEnv("TOOLROLL_STORAGE_SWEEP", "");
  file = join(dir, "state", "orders.db");
  onceFile = onceFileFor(file);
  // Installed long ago.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW.getTime() - 400 * DAY));
  store = openStore(file);
  vi.useRealTimers();
  repo = join(dir, "repo");
  mkdirSync(repo);
  register(store, { name: "builder-1", host: "test", now: NOW });
  const git = (args: string[]) => run("git", args, { cwd: repo });
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "test@example.com"]);
  await git(["config", "user.name", "Test"]);
  writeFileSync(join(repo, "README.md"), "hello\n");
  await git(["add", "."]);
  await git(["commit", "-qm", "first"]);
  pool = new WorktreePool(store, { root: join(dir, "state", "worktrees") });
});
afterEach(() => {
  vi.unstubAllEnvs();
  try { store.close(); } catch { /* closed by the test */ }
  rmSync(dir, { recursive: true, force: true });
});

/** A build of task `id` on `toolroll/<id>` committing `name`; released unless `open` (still running there). */
async function build(id: string, name: string, when: Date, open = false): Promise<{ path: string; runId: number; head: string }> {
  if (store.lookupRef(id) === null) { store.createTask({ id, title: id }, when); store.placeTask(store.refFor("built-in", id).id, repo); }
  const ref = store.refFor("built-in", id).id;
  const leased = await pool.lease({ repo, branch: `toolroll/${id}`, base: "main", reuseBranch: true, runner: "builder-1", taskRef: ref, now: when });
  if (!leased.ok) throw new Error(leased.message);
  const path = leased.worktree.path;
  writeFileSync(join(path, name), `${name}\n`);
  await run("git", ["add", name], { cwd: path });
  await run("git", ["commit", "-qm", name], { cwd: path });
  const head = (await run("git", ["rev-parse", "HEAD"], { cwd: path })).stdout.trim();
  const runId = store.startRun({ taskRef: ref, leaseId: `l-${id}-${when.getTime()}`, runner: "builder-1", branch: `toolroll/${id}`, worktree: path,
    route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" }, now: when });
  if (open) { store.setTaskState(id, "running", when); return { path, runId, head }; }
  store.recordOutcomeFacts(runId, { headRevision: head });
  store.finishRun(runId, { outcome: "built", now: when });
  expect((await pool.release(path, when)).ok).toBe(true);
  store.setTaskState(id, "done", when);
  return { path, runId, head };
}
const complete = (id: string, runId: number, when: Date) =>
  store.recordAction({ at: when.toISOString(), actor: "operator:alex", repo, taskId: id, runId, action: COMPLETION_ACTION, outcome: "a".repeat(64), source: "work" });
/** Its pull request merged through Toolroll at exactly `head`. */
function merged(id: string, runId: number, head: string, when: Date): void {
  const publication = store.createPublicationIntent({ run: runId, taskRef: store.refFor("built-in", id).id, githubRepo: "alex/shop", remote: "origin", base: "main", head: `toolroll/${id}`, headSha: head, bodyHash: "x", draft: false }, when);
  store.markPublicationPushed(publication, when);
  store.markPublicationOpened(publication, runId, `https://github.com/alex/shop/pull/${runId}`, when);
  store.handle.prepare("INSERT INTO merge_intent (publication, grant_terms_hash, head_sha, method, state, created_at, settled_at) VALUES (?, 'h', ?, 'squash', 'merged', ?, ?)")
    .run(publication, head, when.toISOString(), when.toISOString());
}
const branchExists = async (branch: string) => (await run("git", ["branch", "--list", branch], { cwd: repo })).stdout.includes(branch);
const onceRuns = () => store.actionLedger({ repos: null }).filter(one => one.action === ONCE_ACTION);
const removals = () => store.actionLedger({ repos: null }).filter(one => one.action === "checkout removed");

/** What an installation upgraded from before the fix has: finished tasks' folders the old rule kept, and some it must keep. */
async function existingInstall() {
  const t = (n: number) => new Date(NOW.getTime() - 30 * DAY + n * 1000);
  const archived = await build("archived", "a.txt", t(1));
  expect(archiveTaskFamily(store, "archived", { by: "alex", byKind: "person", rule: null, reason: "Done with it" }, t(2)).ok).toBe(true);
  const completed = await build("completed", "c.txt", t(3));
  complete("completed", completed.runId, t(4));
  const mergedOne = await build("merged", "m.txt", t(5));
  merged("merged", mergedOne.runId, mergedOne.head, t(6));
  // A revised task: the earlier version left Ready beside its completed current version.
  const earlier = await build("shop", "s.txt", t(7));
  const current = await build("shop-r2", "s2.txt", t(8));
  store.handle.prepare("UPDATE task_ref SET revision_of = 'shop' WHERE external_id = 'shop-r2'").run();
  complete("shop", current.runId, t(9));
  const cancelled = await build("cancelled", "x.txt", t(10));
  store.setTaskState("cancelled", "cancelled", t(10));
  const unsaved = await build("unsaved", "u.txt", t(11));
  complete("unsaved", unsaved.runId, t(12));
  writeFileSync(join(unsaved.path, "half-done.md"), "a person's unsaved work\n");
  const reviewing = await build("reviewing", "r.txt", t(13));
  // Its result merged, then it was built again: the new result waits for review.
  const first = await build("rebuilt", "one.txt", t(14));
  merged("rebuilt", first.runId, first.head, t(15));
  const rebuilt = await build("rebuilt", "two.txt", t(16));
  expect(rebuilt.path).toBe(first.path);
  // In use right now: a run is open in it.
  const inUse = await build("in-use", "i.txt", at(-1000), true);
  // Swept automatically an hour ago (the old rule removed nothing of these).
  saveSweep(store, { at: at(-3_600_000).toISOString(), source: "automatic", actor: "worker", parts: [{ kind: "checkouts", count: 0, bytes: 0, failed: 0, items: [] }] });
  store.setServiceCursor(SWEEP_CURSOR, at(-3_600_000).getTime(), at(-3_600_000));
  return {
    goes: { archived: archived.path, completed: completed.path, merged: mergedOne.path, earlier: earlier.path, current: current.path, cancelled: cancelled.path },
    stays: { unsaved: unsaved.path, reviewing: reviewing.path, rebuilt: rebuilt.path, inUse: inUse.path },
    branches: ["archived", "completed", "merged", "shop", "shop-r2", "cancelled", "rebuilt"].map(id => `toolroll/${id}`),
  };
}

/** The service's sweep flight, running the sweep's work as its child would: its own connection and pool. */
function serviceFlight() {
  const runs: Promise<void>[] = [];
  const supervisor: SweepSupervisor = { running: false, stop() {}, start: (request, complete) => {
    runs.push((async () => {
      const own = openStore(request.databaseFile);
      try {
        const record = await executeSweep(own, { databaseFile: request.databaseFile, pool: new WorktreePool(own, { root: request.poolRoot! }), tempRoots: [], actor: request.actor,
          census: () => [], locate: () => new Map(), inUse: () => [], scripts: () => [], cwds: () => new Map(),
          // Plenty of free disk, whatever this computer has: below the low-disk line (10 GB by default) the sweep may also
          // remove a checkout waiting for review by design, which isn't what this pass is about (#652).
          freeBytes: async () => 25 * 1024 ** 3 }, () => new Date(request.at));
        own.close();
        complete({ ok: true, record });
      } catch (error) { own.close(); throw error; }
    })());
    return true;
  } };
  return { supervisor, runs };
}
const service = {};
const servicePass = (supervisor: SweepSupervisor, when: Date) => {
  store.acquireWatchLease("builder-1", repo, "toolroll-service:watch-1", 10 * 60_000, when);
  return idleStorageSweep(store, { databaseFile: file, pool, tempRoots: [], owner: service }, () => when, supervisor);
};

test("an existing installation: the service's first pass runs the one-time clean-up through a recent sweep and running work, once, and saves what went and what stayed and why", async () => {
  const fixture = await existingInstall();
  const start = at(0);
  store.acquireWatchLease("builder-1", repo, "toolroll-service:watch-1", 10 * 60_000, start);
  expect(sweepSchedule(store, start, {}).state).toBe("owed");

  const flight = serviceFlight();
  servicePass(flight.supervisor, start);
  expect(flight.runs).toHaveLength(1);
  await Promise.all(flight.runs);

  for (const path of Object.values(fixture.goes)) expect(existsSync(path)).toBe(false);
  for (const path of Object.values(fixture.stays)) expect(existsSync(path)).toBe(true);
  expect(existsSync(join(fixture.stays.unsaved, "half-done.md"))).toBe(true);
  expect(existsSync(join(fixture.stays.rebuilt, "two.txt"))).toBe(true);
  for (const branch of fixture.branches) expect(await branchExists(branch)).toBe(true);

  const saved = readOnceInventory(onceFile, file)!;
  expect(saved.doneAt).toBeDefined();
  expect(saved.removed!.map(one => one.path).sort()).toEqual(Object.values(fixture.goes).sort());
  expect(saved.removed!.find(one => one.taskId === "merged")?.mergedRun).toBeGreaterThan(0);
  expect(Object.fromEntries(saved.kept!.map(one => [one.path, one.words]))).toEqual({
    [fixture.stays.unsaved]: "has changes",
    [fixture.stays.reviewing]: "its result is waiting for review",
    [fixture.stays.rebuilt]: "its result is waiting for review",
    [fixture.stays.inUse]: "in use",
  });
  expect(onceRuns()).toHaveLength(1);
  expect(onceRuns()[0]!.detail).toContain(`Removed 6 finished task folders`);
  expect(onceRuns()[0]!.detail).toContain(onceFile);
  expect(removals()).toHaveLength(6);
  const inventory = readFileSync(onceFile, "utf8");

  // A second service pass: the regular schedule again, swept just now, so nothing starts and nothing more goes.
  const later = at(60_000);
  expect(servicePass(flight.supervisor, later)).toBeNull();
  const another = serviceFlight();
  servicePass(another.supervisor, later);
  expect([flight.runs.length, another.runs.length]).toEqual([1, 0]);
  expect(sweepSchedule(store, later, {}).state).toBe("recent");

  // By hand, it reports the saved inventory and removes nothing.
  const alex = addApprover(store, "alex", NOW);
  if (!alex.ok) throw new Error("alex");
  store.close();
  const lines: string[] = [];
  try {
    expect(await runOperate("storage", ["clean", "--finished", "--yes", "--as", "alex", "--token", alex.token], line => { lines.push(line); }, { databaseFile: file, tempRoots: [] })).toBe(0);
  } finally { store = openStore(file); }
  const out = lines.join("\n");
  expect(out).toContain("removed 6 finished task folders, kept 4. Nothing was removed now.");
  expect(out).toContain(`${fixture.stays.unsaved}  (has changes)`);
  expect(out).toContain(`The full list: ${onceFile}`);
  for (const path of Object.values(fixture.stays)) expect(existsSync(path)).toBe(true);
  expect(onceRuns()).toHaveLength(1);
  expect(removals()).toHaveLength(6);
  expect(readFileSync(onceFile, "utf8")).toBe(inventory);
});

test("with the sweep off, storage clean --finished previews and saves what goes and what stays and why; --yes takes an operator and removes exactly that, once", async () => {
  vi.stubEnv("TOOLROLL_STORAGE_SWEEP", "off");
  const fixture = await existingInstall();
  const flight = serviceFlight();
  servicePass(flight.supervisor, at(0));
  expect(flight.runs).toHaveLength(0);
  const alex = addApprover(store, "alex", NOW);
  if (!alex.ok) throw new Error("alex");
  store.close();
  let lines: string[] = [];
  const cli = async (argv: string[]) => { lines = []; const code = await runOperate("storage", argv, line => { lines.push(line); }, { databaseFile: file, tempRoots: [] }); return { code, out: lines.join("\n") }; };
  try {
    const preview = await cli(["clean", "--finished"]);
    expect(preview.code).toBe(0);
    expect(preview.out).toContain("Would remove 6 finished task folders");
    for (const path of Object.values(fixture.goes)) expect(preview.out).toContain(path);
    expect(preview.out).toContain(`${fixture.stays.unsaved}  (has changes)`);
    expect(preview.out).toContain(`${fixture.stays.rebuilt}  (its result is waiting for review)`);
    expect(preview.out).toContain(`${fixture.stays.inUse}  (in use)`);
    expect(preview.out).toContain(`Saved to ${onceFile}. Nothing was removed.`);
    for (const path of [...Object.values(fixture.goes), ...Object.values(fixture.stays)]) expect(existsSync(path)).toBe(true);
    const json = JSON.parse((await cli(["clean", "--finished", "--json"])).out) as { file: string; go: { path: string }[]; stay: { path: string; why: string }[] };
    expect(json.file).toBe(onceFile);
    expect(json.go.map(one => one.path).sort()).toEqual(Object.values(fixture.goes).sort());
    expect(Object.fromEntries(json.stay.map(one => [one.path, one.why]))).toEqual({ [fixture.stays.unsaved]: "has changes", [fixture.stays.reviewing]: "waiting for review",
      [fixture.stays.rebuilt]: "waiting for review", [fixture.stays.inUse]: "in use" });
    expect(readOnceInventory(onceFile, file)!.go.map(one => one.path).sort()).toEqual(Object.values(fixture.goes).sort());

    expect((await cli(["clean", "--finished", "--yes"])).code).toBe(3);
    expect((await cli(["clean", "--finished", "--landed"])).code).toBe(2);
    for (const path of Object.values(fixture.goes)) expect(existsSync(path)).toBe(true);

    const done = await cli(["clean", "--finished", "--yes", "--as", "alex", "--token", alex.token]);
    expect(done.code).toBe(0);
    expect(done.out).toContain("Removed 6 finished task folders");
    expect(done.out).toContain(`${fixture.stays.unsaved}  (has changes)`);
    expect(done.out).toContain(`The full list: ${onceFile}`);
    for (const path of Object.values(fixture.goes)) expect(existsSync(path)).toBe(false);
    for (const path of Object.values(fixture.stays)) expect(existsSync(path)).toBe(true);
    const doneJson = JSON.parse((await cli(["clean", "--finished", "--json"])).out) as { done: boolean; removed: unknown[]; kept: unknown[] };
    expect([doneJson.done, doneJson.removed.length, doneJson.kept.length]).toEqual([true, 6, 4]);
    expect((await cli(["clean", "--finished"])).out).toContain("Nothing was removed now.");
  } finally { store = openStore(file); }
  for (const branch of fixture.branches) expect(await branchExists(branch)).toBe(true);
  expect(onceRuns()).toHaveLength(1);
  expect(onceRuns()[0]!.actor).toBe("alex");
  expect(removals()).toHaveLength(6);
});

/** Two completed tasks' folders, left behind a month ago: both go. */
async function finishedPair(): Promise<[string, string]> {
  const t = (n: number) => new Date(NOW.getTime() - 30 * DAY + n * 1000);
  const one = await build("one", "1.txt", t(1));
  complete("one", one.runId, t(2));
  const two = await build("two", "2.txt", t(3));
  complete("two", two.runId, t(4));
  return [one.path, two.path];
}
/** `toolroll storage <argv>` against `databaseFile`, this test's store closed meanwhile as the CLI opens its own. */
async function storageCli(argv: string[], databaseFile = file): Promise<{ code: number; out: string }> {
  store.close();
  const lines: string[] = [];
  try {
    const code = await runOperate("storage", argv, line => { lines.push(line); }, { databaseFile, tempRoots: [] });
    return { code, out: lines.join("\n") };
  } finally { store = openStore(file); }
}
const operatorYes = () => {
  const alex = addApprover(store, "alex", NOW);
  if (!alex.ok) throw new Error("alex");
  return ["clean", "--finished", "--yes", "--as", "alex", "--token", alex.token];
};
const sweepNow = (when: Date) => executeSweep(store, { databaseFile: file, pool, tempRoots: [], actor: "worker", freeBytes: async () => 25 * 1024 ** 3, census: () => [], locate: () => new Map(), inUse: () => [], scripts: () => [], cwds: () => new Map() }, () => when);

test("a previewed folder already gone when the pass runs (a pass removed it, then stopped before saving) is reported as removed", async () => {
  const [one, two] = await finishedPair();
  const yes = operatorYes();
  expect((await storageCli(["clean", "--finished"])).out).toContain("Would remove 2 finished task folders");
  rmSync(one, { recursive: true, force: true });
  const done = await storageCli(yes);
  expect(done.code).toBe(0);
  expect(done.out).toContain("Removed 2 finished task folders");
  expect(done.out).toContain(one);
  expect(existsSync(two)).toBe(false);
  expect(readOnceInventory(onceFile, file)!.removed!.map(item => [item.path, item.taskId]).sort((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0))).toEqual([[one, "one"], [two, "two"]]);
  expect(onceRuns()).toHaveLength(1);
  expect(onceRuns()[0]!.detail).toContain("Removed 2 finished task folders");
});

test("git refusing a previewed folder leaves no marker: a later --yes removes it and finishes", async () => {
  const [one, two] = await finishedPair();
  const yes = operatorYes();
  await run("git", ["worktree", "lock", one], { cwd: repo });
  const first = await storageCli(yes);
  expect(first.code).toBe(0);
  expect(first.out).toContain("Git wouldn't remove 1 finished task folder yet; the next sweep or storage clean --finished --yes tries again.");
  expect([existsSync(one), existsSync(two)]).toEqual([true, false]);
  expect(onceRuns()).toHaveLength(0);
  const partial = readOnceInventory(onceFile, file)!;
  expect([partial.doneAt, partial.attempts, partial.removed!.map(item => item.path)]).toEqual([undefined, 1, [two]]);
  expect((await storageCli(["clean", "--finished"])).out).toContain("Would remove 1 finished task folder");

  await run("git", ["worktree", "unlock", one], { cwd: repo });
  const again = await storageCli(yes);
  expect(again.out).toContain("Removed 2 finished task folders");
  expect(existsSync(one)).toBe(false);
  expect(onceRuns()).toHaveLength(1);
  const saved = readOnceInventory(onceFile, file)!;
  expect(saved.doneAt).toBeDefined();
  expect(saved.removed!.map(item => item.path).sort()).toEqual([one, two].sort());
  expect(removals()).toHaveLength(2);
});

test("a folder git keeps refusing is retried a fixed number of passes, then the pass finishes and keeps it, with why", async () => {
  const [one] = await finishedPair();
  await run("git", ["worktree", "lock", one], { cwd: repo });
  for (let pass = 1; pass < ONCE_ATTEMPTS; pass++) {
    const swept = await sweepNow(at(pass * 1000));
    expect(swept.parts.find(part => part.kind === "finished checkouts")?.failed).toBe(1);
    expect(onceRuns()).toHaveLength(0);
  }
  await sweepNow(at(ONCE_ATTEMPTS * 1000));
  expect(onceRuns()).toHaveLength(1);
  const saved = readOnceInventory(onceFile, file)!;
  expect([saved.attempts, saved.doneAt !== undefined]).toEqual([ONCE_ATTEMPTS, true]);
  expect(saved.kept!.find(item => item.path === one)?.words).toBe("git wouldn't remove it");
  expect(existsSync(one)).toBe(true);
});

test("two databases in one folder each keep their own inventory: one's clean-up neither reuses nor finishes the other's", async () => {
  const [one, two] = await finishedPair();
  const yes = operatorYes();
  // Another installation's database beside this one previews first: nothing of its own to remove.
  const otherFile = join(dir, "state", "other.db");
  openStore(otherFile).close();
  expect((await storageCli(["clean", "--finished"], otherFile)).out).toContain("No finished task folders to remove.");
  const otherOnce = onceFileFor(otherFile);
  expect(otherOnce).not.toBe(onceFile);
  expect(readOnceInventory(otherOnce, otherFile)!.database).toBe(onceDatabase(otherFile));
  expect(readOnceInventory(otherOnce, file)).toBeNull();
  const otherInventory = readFileSync(otherOnce, "utf8");

  const done = await storageCli(yes);
  expect(done.out).toContain("Removed 2 finished task folders");
  expect([existsSync(one), existsSync(two)]).toEqual([false, false]);
  expect(onceRuns()).toHaveLength(1);
  expect(readFileSync(otherOnce, "utf8")).toBe(otherInventory);
  const other = openStore(otherFile);
  try { expect(other.actionLedger({ repos: null }).filter(entry => entry.action === ONCE_ACTION)).toHaveLength(0); } finally { other.close(); }
});

test("while another process runs the clean-up, --yes removes nothing and says so; a later run finishes and lists every removal", async () => {
  const [one, two] = await finishedPair();
  const yes = operatorYes();
  const held = acquireDeploymentLock(onceFile, 0);
  let busy: { code: number; out: string };
  try { busy = await storageCli(yes); } finally { held.release(); }
  expect(busy.code).toBe(0);
  expect(busy.out).toBe("This clean-up is already running. Nothing was removed; try again in a minute.");
  expect([existsSync(one), existsSync(two)]).toEqual([true, true]);
  expect(existsSync(onceFile)).toBe(false);
  expect(onceRuns()).toHaveLength(0);

  const done = await storageCli(yes);
  expect(done.out).toContain("Removed 2 finished task folders");
  expect(readOnceInventory(onceFile, file)!.removed!.map(item => item.path).sort()).toEqual([one, two].sort());
  expect(onceRuns()).toHaveLength(1);
  expect(removals()).toHaveLength(2);
});

test("the sweep finds the one-time pass busy, adds no part and writes nothing; its next pass does it", async () => {
  const held = acquireDeploymentLock(onceFile, 0);
  try {
    const swept = await sweepNow(at(1000));
    expect(swept.parts.map(part => part.kind)).not.toContain("finished checkouts");
  } finally { held.release(); }
  expect(existsSync(onceFile)).toBe(false);
  expect(onceRuns()).toHaveLength(0);
  await sweepNow(at(2000));
  expect(onceRuns()).toHaveLength(1);
});
