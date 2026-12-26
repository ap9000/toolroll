import { afterAll, afterEach, beforeAll, beforeEach, expect } from "vitest";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store } from "../src/store.js";
import { register } from "../src/runner.js";
import { run } from "../src/exec.js";
import { COMPLETION_ACTION } from "../src/result-completion.js";
import { WorktreePool } from "../src/worktree.js";
import { ONCE_ACTION } from "../src/checkout-cleanup.js";
import { GIB } from "../src/storage.js";

const DAY = 86_400_000;
let dir: string, file: string, repo: string, store: Store, pool: WorktreePool;
const T0 = new Date(Date.now() - 60_000);
const at = (ms: number) => new Date(T0.getTime() + ms);

let template: string;
beforeAll(async () => {
  template = mkdtempSync(join(tmpdir(), "so-cleanup-template-"));
  const git = (args: string[]) => run("git", args, { cwd: template });
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "test@example.com"]);
  await git(["config", "user.name", "Test"]);
  // No background maintenance: the template is copied file by file, and Git's lock can vanish mid-copy.
  await git(["config", "maintenance.auto", "false"]);
  writeFileSync(join(template, "README.md"), "hello\n");
  await git(["add", "."]);
  await git(["commit", "-qm", "first"]);
});
afterAll(() => rmSync(template, { recursive: true, force: true }));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "so-cleanup-"));
  file = join(dir, "orders.db");
  repo = join(dir, "repo");
  cpSync(template, repo, { recursive: true });
  store = openStore(file);
  register(store, { name: "builder-1", host: "test", now: T0 });
  pool = new WorktreePool(store, { root: join(dir, "worktrees") });
});
afterEach(() => { try { store.close(); } catch { /* closed by the test */ } rmSync(dir, { recursive: true, force: true }); });

type Finish = "completed" | "ready" | "cancelled" | "queued";
/** A task whose build left a let-go checkout on `toolroll/<id>`, then finished as `finish` says. */
async function task(id: string, finish: Finish, when = T0): Promise<string> {
  store.createTask({ id, title: id }, when);
  const ref = store.refFor("built-in", id).id;
  store.placeTask(ref, repo);
  const leased = await pool.lease({ repo, branch: `toolroll/${id}`, base: "main", runner: "builder-1", taskRef: ref, now: when });
  if (!leased.ok) throw new Error(leased.message);
  const runId = store.startRun({ taskRef: ref, leaseId: `l-${id}`, runner: "builder-1", branch: `toolroll/${id}`, worktree: leased.worktree.path,
    route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" }, now: when });
  store.finishRun(runId, { outcome: "built", now: when });
  expect((await pool.release(leased.worktree.path, when)).ok).toBe(true);
  if (finish === "completed" || finish === "ready") store.setTaskState(id, "done", when);
  if (finish === "cancelled") store.setTaskState(id, "cancelled", when);
  if (finish === "completed") store.recordAction({ at: when.toISOString(), actor: "operator:alex", repo, taskId: id, runId, action: COMPLETION_ACTION, outcome: "a".repeat(64), source: "work" });
  return leased.worktree.path;
}
const branchExists = async (branch: string) => (await run("git", ["branch", "--list", branch], { cwd: repo })).stdout.includes(branch);
const removals = () => store.actionLedger({ repos: null }).filter(one => one.action === "checkout removed");

const onceRuns = () => store.actionLedger({ repos: null }).filter(one => one.action === ONCE_ACTION);
const sweepDeps = () => ({ databaseFile: file, pool, tempRoots: [], freeBytes: async () => 25 * GIB, census: () => [], locate: () => new Map(), inUse: () => [], scripts: () => [], cwds: () => new Map<string, number[]>() });
function reopenStore() { store = openStore(file); }

export { DAY, dir, file, repo, store, pool, T0, at, task, branchExists, removals, reopenStore, onceRuns, sweepDeps, type Finish };
