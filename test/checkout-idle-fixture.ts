import { afterAll, afterEach, beforeAll, beforeEach, expect } from "vitest";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanCheckouts } from "../src/checkout-cleanup.js";
import { run as exec } from "../src/exec.js";
import { register } from "../src/runner.js";
import { openStore, type Store } from "../src/store.js";
import { WorktreePool } from "../src/worktree.js";

const DAY = 86_400_000;
// Near the real clock: a few of the store's own records stamp it, and every look here is ahead of them.
const T0 = new Date(Date.now() - 60_000);
const at = (days: number) => new Date(T0.getTime() + days * DAY);
const ROUTE = { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" } as const;
/** Copies a folder as it is: links stay as written, so a snapshot put back at the same path is the same tree. */
const copyTree = (from: string, to: string) => cpSync(from, to, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });

/** Every case's project: a repository on main with one commit of README.md ("hello"), made once and copied into each
 * case's own folder (a repository holds no path of its own until a worktree is added). */
let seedDir: string;
const seedRepo = () => join(seedDir, "repo");
beforeAll(async () => {
  seedDir = realpathSync(mkdtempSync(join(tmpdir(), "so-idle-seed-")));
  const repo = seedRepo();
  mkdirSync(repo);
  const git = (args: string[]) => exec("git", args, { cwd: repo });
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "test@example.com"]);
  await git(["config", "user.name", "Test"]);
  // Disable background maintenance/gc so Git 2.56+ never creates/unlinks .git/objects/maintenance.lock during copyTree.
  await git(["config", "maintenance.auto", "false"]);
  await git(["config", "gc.auto", "0"]);
  writeFileSync(join(repo, "README.md"), "hello\n");
  await git(["add", "."]);
  await git(["commit", "-qm", "first"]);
});
afterAll(() => { rmSync(seedDir, { recursive: true, force: true }); });

let dir: string, repo: string, store: Store, pool: WorktreePool;
const git = (args: string[], cwd = repo) => exec("git", args, { cwd });
/** A branch's commit, read from its ref without spawning git: the loose ref file when there is one, else the line in
 * packed-refs (git's own housekeeping packs refs once there are enough of them, as on CI runners after ~14 branches). */
const branchHead = (branch: string) => {
  try { return readFileSync(join(repo, ".git", "refs", "heads", ...branch.split("/")), "utf8").trim(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const line = readFileSync(join(repo, ".git", "packed-refs"), "utf8").split("\n").find(one => one.endsWith(` refs/heads/${branch}`));
    if (line === undefined) throw Error(`no ref for ${branch}, loose or packed`);
    return line.slice(0, line.indexOf(" "));
  }
};

export function idleCases() {
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "so-idle-")));
    repo = join(dir, "repo");
    copyTree(seedRepo(), repo);
    store = openStore(join(dir, "orders.db"));
    register(store, { name: "builder-1", host: "test", now: T0 });
    pool = new WorktreePool(store, { root: join(dir, "worktrees") });
  });
  afterEach(() => { try { store.close(); } catch { /* closed */ } rmSync(dir, { recursive: true, force: true }); });
}

/** A task whose build committed on its branch and left a let-go folder, its result waiting for review ("ready") or the task queued. */
async function task(id: string, finish: "ready" | "queued", options: { revisionOf?: string } = {}): Promise<{ path: string; ref: number; run: number; head: string }> {
  store.createTask({ id, title: id }, T0);
  const ref = store.refFor("built-in", id).id;
  store.placeTask(ref, repo);
  if (options.revisionOf !== undefined) store.handle.prepare("UPDATE task_ref SET revision_of = ? WHERE id = ?").run(options.revisionOf, ref);
  const branch = `toolroll/${id}`;
  const leased = await pool.lease({ repo, branch, base: "main", runner: "builder-1", taskRef: ref, now: T0 });
  if (!leased.ok) throw new Error(leased.message);
  const path = leased.worktree.path;
  const run = store.startRun({ taskRef: ref, leaseId: `l-${id}`, runner: "builder-1", branch, worktree: path, route: ROUTE, now: T0 });
  writeFileSync(join(path, `${id}.txt`), `${id}\n`);
  await git(["add", `${id}.txt`], path);
  await git(["-c", "user.email=t@e.com", "-c", "user.name=T", "commit", "-qm", id], path);
  const head = branchHead(branch);
  store.handle.prepare("UPDATE run SET head_revision = ? WHERE id = ?").run(head, run);
  store.finishRun(run, { outcome: "built", now: T0 });
  expect((await pool.release(path, T0)).ok).toBe(true);
  if (finish === "ready") store.setTaskState(id, "done", T0);
  return { path, ref, run, head };
}
const sweep = (days: number, spare?: (path: string) => boolean) => cleanCheckouts(store, pool, () => at(days), { manual: false, actor: "worker", idle: { occupied: () => false }, ...(spare === undefined ? {} : { spare }) });

export function reopen() {
  store.close();
  store = openStore(join(dir, "orders.db"));
  pool = new WorktreePool(store, { root: join(dir, "worktrees") });
}

export { DAY, T0, at, ROUTE, copyTree, seedRepo, dir, repo, store, pool, git, task, sweep };
