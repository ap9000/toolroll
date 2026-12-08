/**
 * Landed work: a result whose work is already in main is marked complete automatically, with a ledger entry saying
 * why, and its clean checkout and local build and plan branches go; nothing with changes or unlanded work is touched;
 * a teardown a crash cut short finishes at the next reconcile; `storage clean --landed` previews, and acts only with
 * --yes. Completion trusts only a recorded merge or the main of the remote the project add recorded: a moved local main
 * or a repointed origin never completes a task. Real git, a real store on disk, a bare origin beside the project; no model.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store } from "./store.js";
import type { acquire, acquireIfReady } from "./claim.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import { run } from "./exec.js";
import { storeEvidence } from "./evidence.js";
import { sealVerificationReceipt } from "./verification-evidence.js";
import { assignmentOf, owedAcceptance } from "./assignment.js";
import { assignmentTaskStatusOf } from "./assignment-presentation.js";
import { workIndexTask } from "./work-index.js";
import { telegramProgressCard } from "./telegram-progress.js";
import { runOperate, EXIT } from "./operate.js";
import { WorktreePool, branchCreatedMessage } from "./worktree.js";
import { COMPLETION_ACTION, LANDED_ACTOR } from "./result-completion.js";
import { admitProject } from "./project-admission.js";
import { RemoteMains } from "./remote-main.js";
import { TEARDOWN_FLAGS, WRITE_VIEW_FLAGS } from "./teardown-git.js";
import { AUTO_ITEMS, LANDED_CLEANED_ACTION, finishLanded as finishWith, gitOf, hasLandedBacklog, landedBacklog, landedProof, landedResults as resultsWith, reconcileLanded, recordBranchIntent, recordLandedIntent, remoteLandedProof, type Git } from "./landed-cleanup.js";

const DAY = 86_400_000;
const NOW = new Date();
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const env = (date?: Date) => ({ ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
  ...(date === undefined ? {} : { GIT_AUTHOR_DATE: date.toISOString(), GIT_COMMITTER_DATE: date.toISOString() }) });
const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
const sh = (cwd: string, args: string[], date?: Date) => execFileSync(realGit, args, { cwd, encoding: "utf8", env: env(date) }).trim();
/** A branch Toolroll made, as a lease makes it: its reflog's first entry names it, dated `when`. */
const made = (name: string, base: string, when?: Date) =>
  sh(repo, ["update-ref", "--create-reflog", "-m", branchCreatedMessage(name), `refs/heads/${name}`, sh(repo, ["rev-parse", base]), "0".repeat(40)], when);

type LoggedGitCall = { cwd: string; args: string[]; env: { GIT_CONFIG_NOSYSTEM: string | null; GIT_CONFIG_GLOBAL: string | null; GIT_TERMINAL_PROMPT: string | null } };
let dir: string, file: string, repo: string, origin: string, root: string, poolRoot: string, store: Store, pool: WorktreePool, password: string;
let origPath = "", gitLog = "", gitLogOn = "", gitHook = "", gitHookResult = "";
const git: Git = gitOf();
/** Each call reads the recorded remote afresh, as one reconcile pass does. */
const trustedUrl = "https://trusted.example/shop.git";
// Transport seam: the recorded network URL maps to a real bare fixture, independent of .git/config. Production refuses
// file transport for the remote, so only this fixture opts that one fetch in.
const remoteRun: typeof run = (file, args, options) => run(file, args.includes(trustedUrl)
  ? args.map(arg => arg === trustedUrl ? origin : arg === "protocol.file.allow=never" ? "protocol.file.allow=always" : arg) : args, options);
const remotes = () => new RemoteMains(store, remoteRun, root);
const landedResults = (s: Store, g: Git, r: string, at: string, now: Date, options?: Parameters<typeof resultsWith>[6]) => resultsWith(s, g, remotes(), r, at, now, options);
const finishLanded = (s: Store, p: WorktreePool, g: Git, now: () => Date, options?: Parameters<typeof finishWith>[5]) => finishWith(s, p, g, remotes(), now, options);
const access = { principal: "operator" as const, repos: null, includeUnplaced: true };

const clearGitLog = () => { writeFileSync(gitLogOn, "1"); writeFileSync(gitLog, ""); };
const readGitLog = (): LoggedGitCall[] => {
  if (!existsSync(gitLog)) return [];
  const raw = execFileSync("cat", [gitLog], { encoding: "utf8" });
  return raw.split("\n").filter(line => line.trim() !== "").map(line => JSON.parse(line) as LoggedGitCall);
};
const setGitHook = (hook: Record<string, unknown>) => {
  rmSync(gitHookResult, { force: true });
  writeFileSync(gitHook, JSON.stringify(hook));
};
const clearGitHook = () => {
  rmSync(gitHook, { force: true });
  rmSync(gitHookResult, { force: true });
};
const readGitHookResult = <T = Record<string, unknown>>(): T | null =>
  existsSync(gitHookResult) ? JSON.parse(execFileSync("cat", [gitHookResult], { encoding: "utf8" })) as T : null;

function installGitWrapper(binDir: string): void {
  mkdirSync(binDir, { recursive: true });
  const wrapper = join(binDir, "git");
  const helper = join(binDir, "git-helper.cjs");
  const distDir = join(process.cwd(), "dist");
  const script = `const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const { pathToFileURL } = require("node:url");

const REAL_GIT = ${JSON.stringify(realGit)};
const TRUSTED_URL = ${JSON.stringify(trustedUrl)};
const ORIGIN = ${JSON.stringify(origin)};
const LOG_FILE = ${JSON.stringify(gitLog)};
const LOG_ON = ${JSON.stringify(gitLogOn)};
const HOOK_FILE = ${JSON.stringify(gitHook)};
const RESULT_FILE = ${JSON.stringify(gitHookResult)};
const DB_FILE = ${JSON.stringify(file)};
const DIST_DIR = ${JSON.stringify(distDir)};

const rawArgs = process.argv.slice(2);
if (fs.existsSync(LOG_ON)) {
  try {
    fs.appendFileSync(LOG_FILE, JSON.stringify({
      cwd: process.cwd(),
      args: rawArgs,
      env: {
        GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM ?? null,
        GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? null,
        GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT ?? null,
      },
    }) + "\\n");
  } catch { /* ignore */ }
}

async function runHook(when) {
  if (!fs.existsSync(HOOK_FILE)) return null;
  let hook;
  try { hook = JSON.parse(fs.readFileSync(HOOK_FILE, "utf8")); } catch { return null; }
  if (hook.when !== when) return null;
  if (hook.kind === "fail-all") {
    process.stderr.write("fatal\\n");
    return 128;
  }
  if (hook.kind === "invalidate-pr") {
    const match = hook.match === "rev-list"
      ? rawArgs.includes("rev-list")
      : rawArgs.includes("rev-parse") && rawArgs.includes(hook.ref);
    if (match && !hook.fired) {
      hook.fired = true;
      fs.writeFileSync(HOOK_FILE, JSON.stringify(hook));
      const db = new DatabaseSync(DB_FILE);
      db.prepare("UPDATE publication SET remote_state = 'OPEN' WHERE run = ?").run(hook.runId);
      db.close();
      fs.writeFileSync(RESULT_FILE, JSON.stringify({ fired: true }));
    }
    return null;
  }
  if (hook.kind === "race-worktree-list") {
    const isList = rawArgs.includes("worktree") && rawArgs.includes("list");
    if (!isList) return null;
    hook.count = (hook.count || 0) + 1;
    fs.writeFileSync(HOOK_FILE, JSON.stringify(hook));
    if (hook.count === hook.onCount && !hook.fired) {
      hook.fired = true;
      fs.writeFileSync(HOOK_FILE, JSON.stringify(hook));
      if (hook.race === "git-checkout") {
        spawnSync(REAL_GIT, ["worktree", "add", "-q", hook.path, hook.branch], { cwd: hook.repo, stdio: "ignore" });
      } else {
        const { openStore } = await import(pathToFileURL(DIST_DIR + "/store.js").href);
        const other = openStore(DB_FILE);
        try {
          if (hook.race === "checkout") {
            other.saveWorktree({
              path: hook.path, repo: hook.repo, branch: hook.branch, taskRef: null,
              runner: "builder-1", createdAt: hook.now, leasedAt: hook.now, releasedAt: null, verified: true,
            });
          } else if (hook.race === "run") {
            const route = other.routeAuthorityFor(hook.taskRef, "builder");
            if (!route || !route.ok) throw new Error("route");
            other.startRun({
              taskRef: hook.taskRef, leaseId: "new-run", runner: "builder-1",
              branch: hook.branch, worktree: hook.worktree, route: route.stamp, now: new Date(hook.now),
            });
          } else if (hook.race === "lease") {
            other.handle.prepare("INSERT INTO claim (lease_id, task_ref, lease_generation, runner, acquired_at, expires_at, heartbeat_at) VALUES (?, ?, 1, 'builder-1', ?, ?, ?)")
              .run(hook.leaseId || "new-lease", hook.taskRef, hook.now, hook.expires, hook.now);
          }
        } finally { other.close(); }
      }
      fs.writeFileSync(RESULT_FILE, JSON.stringify({ fired: true, count: hook.count }));
    }
    return null;
  }
  if (hook.kind === "race-acquire") {
    const match = rawArgs.includes("update-ref") && rawArgs.includes("-d") && rawArgs.includes(hook.ref);
    if (match && !hook.fired) {
      hook.fired = true;
      fs.writeFileSync(HOOK_FILE, JSON.stringify(hook));
      const { openStore } = await import(pathToFileURL(DIST_DIR + "/store.js").href);
      const claim = await import(pathToFileURL(DIST_DIR + "/claim.js").href);
      const s = openStore(DB_FILE);
      try {
        const fn = hook.method === "acquireIfReady" ? claim.acquireIfReady : claim.acquire;
        const res = fn(s, hook.taskRef, "builder-1", { now: new Date(hook.now), token: "tok-builder-1" });
        fs.writeFileSync(RESULT_FILE, JSON.stringify({ fired: true, result: res }));
      } finally { s.close(); }
    }
    return null;
  }
  return null;
}

(async () => {
  const pre = await runHook("before");
  if (pre !== null) process.exit(pre);
  const mapped = rawArgs.includes(TRUSTED_URL)
    ? rawArgs.map(a => a === TRUSTED_URL ? ORIGIN : a === "protocol.file.allow=never" ? "protocol.file.allow=always" : a)
    : rawArgs;
  const res = spawnSync(REAL_GIT, mapped, { stdio: "inherit" });
  await runHook("after");
  process.exit(res.status ?? 1);
})().catch(err => {
  process.stderr.write(String(err) + "\\n");
  process.exit(1);
});
`;
  writeFileSync(helper, script);
  // Fast POSIX shell dispatcher: only invokes Node when logging, hooking, or rewriting the fixture remote URL.
  const shWrapper = `#!/bin/sh
if [ -f ${JSON.stringify(gitHook)} ] || [ -f ${JSON.stringify(gitLogOn)} ]; then
  exec ${JSON.stringify(process.execPath)} ${JSON.stringify(helper)} "$@"
fi
for arg in "$@"; do
  if [ "$arg" = ${JSON.stringify(trustedUrl)} ]; then
    exec ${JSON.stringify(process.execPath)} ${JSON.stringify(helper)} "$@"
  fi
done
exec ${JSON.stringify(realGit)} "$@"
`;
  writeFileSync(wrapper, shWrapper);
  chmodSync(wrapper, 0o755);
}

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-landed-")));
  file = join(dir, "orders.db");
  repo = join(dir, "shop");
  origin = join(dir, "origin.git");
  root = join(dir, "evidence");
  poolRoot = join(dir, "worktrees");
  gitLog = join(dir, "git.log");
  gitLogOn = join(dir, "git.log.on");
  gitHook = join(dir, "git.hook.json");
  gitHookResult = join(dir, "git.hook.result.json");
  const binDir = join(dir, "fake-bin");
  installGitWrapper(binDir);
  origPath = process.env.PATH ?? "";
  process.env.PATH = `${binDir}:${origPath}`;
  mkdirSync(repo);
  sh(repo, ["init", "-q", "-b", "main"]);
  writeFileSync(join(repo, "README.md"), "hello\n");
  writeFileSync(join(repo, "old.txt"), "moving soon\n");
  sh(repo, ["add", "."]);
  sh(repo, ["commit", "-qm", "first"], ago(30 * DAY));
  sh(dir, ["init", "-q", "--bare", "-b", "main", origin]);
  sh(repo, ["remote", "add", "origin", origin]);
  sh(repo, ["push", "-q", "origin", "main"]);
  store = openStore(file);
  register(store, { name: "builder-1", host: "test", capacity: 4, repos: [repo], now: ago(30 * DAY), newToken: () => ["tok", "builder", "1"].join("-") });
  for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", ago(30 * DAY));
  const sam = addApprover(store, "sam", ago(30 * DAY));
  if (!sam.ok) throw new Error("approver");
  password = sam.token;
  pool = new WorktreePool(store, { root: poolRoot });
  // The owner's project add records origin's URL: the only remote completion trusts.
  const added = await admitProject(store, { registryFile: null, path: repo, actor: { label: "sam", origin: "cli" }, now: ago(30 * DAY), remoteUrl: trustedUrl });
  if (!added.ok || added.remote.url !== trustedUrl) throw new Error("admission");
});
afterEach(() => {
  process.env.PATH = origPath;
  clearGitHook();
  try { store.close(); } catch { /* closed */ }
  rmSync(dir, { recursive: true, force: true });
});

type Built = { runId: number; head: string; path: string; ref: number };
/** A finished build as the builder leaves it: an approved scope, a let-go checkout on toolroll/<id> with one commit,
 * a plan branch at its base, and the task done (Ready). `failedCheck`: its project check failed. */
async function built(id: string, files: Record<string, string | null>, at = ago(DAY), options: { failedCheck?: boolean; main?: string } = {}): Promise<Built> {
  const main = options.main ?? "main";
  store.createTask({ id, title: `Change ${id}` }, at);
  const ref = store.refFor("built-in", id).id;
  store.placeTask(ref, repo, {}, at);
  const proposed = propose(store, { taskId: id, goal: `Change ${id}`, touches: ["src/"], acceptance: [{ id: "c1", statement: `Change ${id}`, how: null, evidence: ["check"] }], now: at });
  const ok = approve(store, id, "sam", at, proposed.digest, password);
  if (!ok.ok) throw new Error(ok.reason);
  const base = sh(repo, ["rev-parse", main]);
  made(`toolroll-plan/${id}`, base, at);
  const leased = await pool.lease({ repo, branch: `toolroll/${id}`, base: main, runner: "builder-1", taskRef: ref, now: at });
  if (!leased.ok) throw new Error(leased.message);
  const path = leased.worktree.path;
  for (const [name, text] of Object.entries(files)) {
    if (text === null) sh(path, ["rm", "-q", name]);
    else { mkdirSync(join(path, name, ".."), { recursive: true }); writeFileSync(join(path, name), text); sh(path, ["add", name]); }
  }
  sh(path, ["commit", "-qm", `change ${id}`], at);
  const head = sh(path, ["rev-parse", "HEAD"]);
  const authority = store.routeAuthorityFor(ref, "builder");
  if (!authority?.ok) throw new Error("route");
  const runId = store.startRun({ taskRef: ref, leaseId: `l-${id}`, runner: "builder-1", branch: `toolroll/${id}`, worktree: path, route: authority.stamp, now: at });
  store.stampRun(runId, { scopeDigest: store.getScope(id)!.digest, baseRevision: base });
  store.recordOutcomeFacts(runId, { headRevision: head, handoff: `Changed ${id}.` });
  if (options.failedCheck === true) {
    store.setVerifyCommand({ repo, command: "npm test", timeoutMs: 60_000, approvedBy: "sam" }, at);
    storeEvidence(store, root, runId, "check-log", "checks.txt", Buffer.from("1 failed\n"), "npm test", at, { captureStatus: "ok" });
    sealVerificationReceipt(store, root, runId, head, store.liveVerifyCommand(repo)!, { configured: true, ran: true, exitCode: 1 }, at);
    store.recordRunCheck(runId, { status: "failed", exitCode: 1, suites: [] }, at);
  }
  store.finishRun(runId, { outcome: "built", committed: true, now: at });
  store.setTaskState(id, "done", at);
  expect((await pool.release(path, at)).ok).toBe(true);
  return { runId, head, path, ref };
}
const branch = (name: string) => { try { return sh(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`]); } catch { return null; } };
/** Merge into main and push it: the work is in the recorded remote's main. */
const merge = (name: string) => { sh(repo, ["merge", "-q", "--no-ff", "-m", `merge ${name}`, name]); push(); };
const push = () => sh(repo, ["push", "-q", "--force", "origin", "main"]);
const ledger = (action: string) => store.actionLedger({ repos: null }).filter(one => one.action === action);
/** The PR watch saw the pull request MERGED at the result's own head (its merged observation names that head). */
const merged = (b: Built, number: number) => {
  store.handle.prepare(`INSERT INTO publication (run, task_ref, github_repo, remote, base, head, head_sha, body_hash, draft, state, pr_number, pr_url, created_at, updated_at, remote_state)
  VALUES (?, ?, 'sam-shop/shop', 'origin', 'main', ?, ?, 'x', 0, 'opened', ?, ?, ?, ?, 'MERGED')`).run(b.runId, b.ref, `toolroll/${b.ref}`, b.head, number, `https://github.com/sam-shop/shop/pull/${number}`, NOW.toISOString(), NOW.toISOString());
  store.handle.prepare("INSERT OR REPLACE INTO ci_observation (github_repo, pr_number, head_sha, state, generation, observed_at) VALUES ('sam-shop/shop', ?, ?, 'none', 1, ?)").run(number, b.head, NOW.toISOString());
};

let out: string[] = [];
async function cli(command: string, argv: string[]): Promise<{ code: number; text: string }> {
  store.close();
  out = [];
  try {
    const code = await runOperate(command, argv, line => { out.push(line); }, { databaseFile: file, now: NOW, gitRunner: remoteRun });
    return { code, text: out.join("\n") };
  } finally { store = openStore(file); pool = new WorktreePool(store, { root: poolRoot }); }
}
const reconcile = () => cli("reconcile", ["--repo", repo, "--pool", poolRoot, "--json"]);

describe("the landing proof fails closed", () => {
  test("merged pull request, commits in main, content in main (renames and deletes on both sides), and every doubt", async () => {
    const work = await built("rename", { "new.txt": "moving soon\n", "old.txt": null, "src/a.ts": "export const a = 1;\n" });
    expect(await landedProof(git, repo, work.head)).toEqual({ landed: false, why: "its changes aren't all in main" });
    expect(await landedProof(git, repo, work.head, { merged: true, headSha: work.head, number: 7 })).toEqual({ landed: true, how: "merged", reason: "pull request #7 merged", trusted: true });
    // A merged pull request for another commit proves nothing about this one.
    expect((await landedProof(git, repo, work.head, { merged: true, headSha: "f".repeat(40), number: 7 })).landed).toBe(false);
    // Only the added side of the rename in main: the old path is still there, so it didn't land.
    sh(repo, ["checkout", "-q", "toolroll/rename", "--", "new.txt", "src/a.ts"]);
    sh(repo, ["commit", "-qm", "half"]);
    expect(await landedProof(git, repo, work.head)).toEqual({ landed: false, why: "its changes aren't all in main" });
    sh(repo, ["rm", "-q", "old.txt"]);
    sh(repo, ["commit", "-qm", "other half"]);
    expect(await landedProof(git, repo, work.head)).toEqual({ landed: true, how: "content-in-main", reason: "its changes are already in main", trusted: false });
    // A later change in main to a file it changed: no longer the same entry.
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 2;\n");
    sh(repo, ["commit", "-qam", "moved on"]);
    expect((await landedProof(git, repo, work.head)).landed).toBe(false);

    const ancestor = await built("ancestor", { "src/b.ts": "b\n" });
    merge("toolroll/ancestor");
    expect(await landedProof(git, repo, ancestor.head)).toEqual({ landed: true, how: "in-main", reason: "its commits are in main", trusted: false });

    expect(await landedProof(git, repo, null)).toEqual({ landed: false, why: "it has no saved commit" });
    expect(await landedProof(git, repo, "nope")).toEqual({ landed: false, why: "it has no saved commit" });
    expect(await landedProof(git, repo, "e".repeat(40))).toEqual({ landed: false, why: "its commit isn't in the repository" });
    setGitHook({ when: "before", kind: "fail-all" });
    try {
      expect(await landedProof(git, repo, ancestor.head)).toEqual({ landed: false, why: "git couldn't read main" });
    } finally { clearGitHook(); }
    const noMain = join(dir, "trunk");
    mkdirSync(noMain);
    sh(noMain, ["init", "-q", "-b", "trunk"]);
    writeFileSync(join(noMain, "x"), "x\n");
    sh(noMain, ["add", "."]);
    sh(noMain, ["commit", "-qm", "x"]);
    expect(await landedProof(git, noMain, sh(noMain, ["rev-parse", "HEAD"]))).toEqual({ landed: false, why: "the project has no local main branch" });
    expect((await landedProof(git, join(dir, "missing"), ancestor.head)).landed).toBe(false);
  });
});

describe("completion trusts nothing a build can write", () => {
  const ready = (id: string) => assignmentOf(store, id, NOW, access, root)!.state;

  test("c1: commits that only reach a locally moved main never complete the task, at discovery or before teardown", async () => {
    const work = await built("moved-main", { "src/moved.ts": "moved\n" });
    // What a build can do from its checkout: move the shared repository's main to include its own commits.
    sh(repo, ["update-ref", "refs/heads/main", work.head]);
    expect((await landedProof(git, repo, work.head)).landed).toBe(true);
    expect(await remoteLandedProof(() => remotes().read(repo), repo, work.head)).toEqual({ landed: false, why: "its changes aren't all in main" });
    const look = await landedResults(store, git, repo, root, NOW);
    expect(look.found).toEqual([]);
    expect(look.kept).toEqual([{ repo, what: "moved-main", why: "its changes aren't all in main" }]);
    await reconcile();
    expect(ledger(COMPLETION_ACTION)).toEqual([]);
    expect(ready("moved-main")).toBe("ready-to-check");
    expect(existsSync(work.path)).toBe(true);
    expect(branch("toolroll/moved-main")).toBe(work.head);
    // A candidate read while the local main had it can't complete it either.
    const local = { repo, taskId: "moved-main", rootId: "moved-main", runId: work.runId, receipt: assignmentOf(store, "moved-main", NOW, access, root)!.receipt!.digest,
      head: work.head, finishedAt: NOW.toISOString(), completes: true, how: "in-main" as const, reason: "its commits are in main", trusted: false, targets: [], keeps: [] };
    expect(recordLandedIntent(store, local, NOW, root)).toEqual({ ok: false, why: "its work isn't in the project's recorded remote main" });
    expect(ledger(COMPLETION_ACTION)).toEqual([]);
  });

  test("c1: commits that only reach a repointed origin never complete the task", async () => {
    const work = await built("repointed", { "src/repointed.ts": "repointed\n" });
    // A remote the build controls, with its work in main, named origin in the shared .git/config.
    const theirs = join(dir, "theirs.git");
    sh(dir, ["clone", "-q", "--bare", origin, theirs]);
    sh(repo, ["push", "-q", theirs, `${work.head}:refs/heads/main`]);
    sh(repo, ["remote", "set-url", "origin", theirs]);
    sh(repo, ["fetch", "-q", "origin"]);
    expect(sh(repo, ["config", "remote.origin.url"])).toBe(theirs);
    expect(store.projectRemote(repo)).toBe(trustedUrl);
    await reconcile();
    expect(ledger(COMPLETION_ACTION)).toEqual([]);
    expect(ready("repointed")).toBe("ready-to-check");
    expect(existsSync(work.path)).toBe(true);
    // A remote inside a project or a Toolroll checkout is never trusted, even when recorded.
    const inside = join(repo, "origin.git");
    sh(repo, ["clone", "-q", "--bare", theirs, inside]);
    store.upsertProject(repo, "shop", NOW, { remoteUrl: inside });
    expect(await remotes().read(repo)).toEqual({ ok: false, why: "its remote URL isn't one Toolroll fetches from" });
    await reconcile();
    expect(ledger(COMPLETION_ACTION)).toEqual([]);
    // No recorded remote (the project was removed and its row came back without one): nothing completes.
    store.upsertProject(repo, "shop", NOW, { remoteUrl: null });
    expect(await remotes().read(repo)).toEqual({ ok: false, why: "the project has no recorded remote" });
    await reconcile();
    expect(ledger(COMPLETION_ACTION)).toEqual([]);
    expect(ready("repointed")).toBe("ready-to-check");
  });

  test("c2: work in the recorded remote's main completes, reachable or by content, even when the local main lacks it", async () => {
    const reached = await built("reached", { "src/reached.ts": "reached\n" });
    const picked = await built("copied", { "src/copied.ts": "copied\n" });
    const local = branch("main");
    // Pushed straight to the remote's main; the local main never moves.
    sh(repo, ["push", "-q", "origin", `${reached.head}:refs/heads/main`]);
    // The same content, committed on the remote's main by someone else.
    const clone = join(dir, "clone");
    sh(dir, ["clone", "-q", origin, clone]);
    mkdirSync(join(clone, "src"), { recursive: true });
    writeFileSync(join(clone, "src", "copied.ts"), "copied\n");
    sh(clone, ["add", "."]);
    sh(clone, ["commit", "-qm", "copied by hand"]);
    sh(clone, ["push", "-q", "origin", "main"]);
    clearGitLog();
    expect((await reconcile()).code).toBe(EXIT.ok);
    expect(Object.fromEntries(ledger(COMPLETION_ACTION).map(one => [one.taskId, one.detail]))).toEqual({ reached: "its commits are in main", copied: "its changes are already in main" });
    expect(branch("main")).toBe(local);
    for (const one of [reached, picked]) expect(existsSync(one.path)).toBe(false);
    expect([branch("toolroll/reached"), branch("toolroll/copied")]).toEqual([null, null]);
    // Every fetch ran in a private directory, hardened, from the recorded URL or the project (the result's exact commit).
    const fetches = readGitLog().map(one => one.args).filter(args => args.includes("fetch"));
    expect(fetches.length).toBeGreaterThan(0);
    for (const args of fetches) {
      expect(args[0]).toBe("--git-dir");
      expect(args[1]!.startsWith(join(root, ".remote-mains") + "/")).toBe(true);
      expect(args).toEqual(expect.arrayContaining(["core.hooksPath=/dev/null", "protocol.ext.allow=never", "credential.helper="]));
      expect([trustedUrl, repo]).toContain(args[args.indexOf("--") + 1]);
      expect(args).toContain(args.includes(trustedUrl) ? "protocol.file.allow=never" : "protocol.file.allow=always");
    }
    expect(fetches.filter(args => args.includes(repo)).map(args => args.at(-1))).toEqual([`+${picked.head}:refs/toolroll/results/${picked.head}`]);
    // No per-pass folders: the project's one private directory (and its .main sidecar) is kept for the next pass, holding only remote main.
    expect(readdirSync(root).filter(name => name.startsWith(".remote-main"))).toEqual([".remote-mains"]);
    const entries = readdirSync(join(root, ".remote-mains"));
    const kept = entries.filter(name => !name.endsWith(".main")).map(name => join(root, ".remote-mains", name));
    expect(kept).toHaveLength(1);
    expect(entries.filter(name => name.endsWith(".main"))).toHaveLength(1);
    expect(sh(dir, ["--git-dir", kept[0]!, "for-each-ref", "--format=%(refname)"])).toBe("refs/toolroll/remote-main");
  });

  test("a failed re-fetch before teardown keeps every item pending", async () => {
    const work = await built("refetch", { "src/refetch.ts": "refetch\n" });
    merge("toolroll/refetch");
    const candidate = (await landedResults(store, git, repo, root, NOW)).found[0]!;
    expect(candidate).toMatchObject({ trusted: true, how: "in-main" });
    expect(recordLandedIntent(store, candidate, NOW, root)).toMatchObject({ ok: true, completed: true });
    renameSync(origin, `${origin}.away`);
    const steps = await finishLanded(store, pool, git, () => NOW);
    expect(steps.map(one => one.outcome)).toEqual(["waits", "waits", "waits"]);
    expect(steps[0]!.why).toBe("Toolroll couldn't read the project's remote main");
    renameSync(`${origin}.away`, origin);
    // The remote is there, but its fetch fails: it has no main.
    const main = sh(origin, ["rev-parse", "refs/heads/main"]);
    sh(origin, ["update-ref", "-d", "refs/heads/main"]);
    expect((await finishLanded(store, pool, git, () => NOW))[0]).toMatchObject({ outcome: "waits", why: "Toolroll couldn't read the project's remote main" });
    expect(existsSync(work.path)).toBe(true);
    expect(branch("toolroll/refetch")).toBe(work.head);
    sh(origin, ["update-ref", "refs/heads/main", main]);
    await finishLanded(store, pool, git, () => NOW);
    expect(existsSync(work.path)).toBe(false);
    expect(branch("toolroll/refetch")).toBeNull();
  });
});

describe("c1: a merged result is completed automatically and torn down", () => {
  test("a merged pull request: one completion saying why, checks unchanged, checkout and local branches gone, remotes and tags untouched", async () => {
    const work = await built("cart", { "src/cart.ts": "export const cart = [];\n" }, ago(DAY), { failedCheck: true });
    merged(work, 12);
    sh(repo, ["tag", "v1", work.head]);
    sh(repo, ["update-ref", "refs/remotes/origin/toolroll/cart", work.head]);
    const before = assignmentOf(store, "cart", NOW, access, root)!;
    expect(before.state).toBe("ready-to-check");
    expect(before.receipt!.checks.status).toBe("failed");

    clearGitLog();
    const first = await reconcile();
    expect(first.code).toBe(EXIT.ok);
    expect(JSON.parse(first.text).landed.completed).toEqual(["cart"]);
    const second = await reconcile();
    expect(JSON.parse(second.text).landed).toEqual({ completed: [], steps: [] });

    const completions = ledger(COMPLETION_ACTION);
    expect(completions).toHaveLength(1);
    expect(completions[0]).toMatchObject({ actor: LANDED_ACTOR, taskId: "cart", runId: work.runId, outcome: before.receipt!.digest, source: "work", detail: "pull request #12 merged" });
    expect(existsSync(work.path)).toBe(false);
    expect(store.getWorktree(work.path)).toBeNull();
    expect(branch("toolroll/cart")).toBeNull();
    expect(branch("toolroll-plan/cart")).toBeNull();
    expect(branch("main")).not.toBeNull();
    expect(sh(repo, ["rev-parse", "v1"])).toBe(work.head);
    expect(sh(repo, ["rev-parse", "refs/remotes/origin/toolroll/cart"])).toBe(work.head);
    expect(readGitLog().map(one => one.args).filter(args => !args.includes("symbolic-ref") && args.some(arg => ["push", "fetch", "pull", "tag", "remote"].includes(arg) || arg.startsWith("refs/tags") || arg.startsWith("refs/remotes")))).toEqual([]);
    expect(ledger("branch deleted").map(one => one.detail).sort()).toEqual([
      expect.stringMatching(/^toolroll-plan\/cart at [0-9a-f]{12}: its work landed \(pull request #12 merged\)$/),
      expect.stringMatching(/^toolroll\/cart at [0-9a-f]{12}: its work landed \(pull request #12 merged\)$/)]);
    expect(ledger("checkout removed")).toMatchObject([{ actor: LANDED_ACTOR, taskId: "cart", source: "work" }]);
    expect(ledger(LANDED_CLEANED_ACTION)).toMatchObject([{ outcome: "removed", detail: "pull request #12 merged: 3 removed" }]);

    // Every surface reads Complete, says why once, and keeps the failed check.
    const after = assignmentOf(store, "cart", NOW, access, root)!;
    expect(after.state).toBe("complete");
    expect(after.completion).toMatchObject({ actor: LANDED_ACTOR, landed: "pull request #12 merged" });
    expect(after.receipt!.checks).toEqual(before.receipt!.checks);
    expect(after.receipt!.digest).toBe(before.receipt!.digest);
    const status = assignmentTaskStatusOf(after);
    expect(status.headline).toBe("Complete");
    expect(status.sentence).toBe("Accepted automatically: pull request #12 merged.");
    const indexed = workIndexTask(store, "cart", NOW, access, root)!;
    expect(indexed.completion).toMatchObject({ actor: LANDED_ACTOR, landed: "pull request #12 merged" });
    const card = telegramProgressCard(store, store.getRun(work.runId)!, "cart", repo, NOW, root);
    expect(card.facts).toMatchObject({ landed: "pull request #12 merged", completedBy: null, checks: { status: "failed" } });
  });

  test("commits reachable from main, and content already in main, complete too", async () => {
    const ff = await built("fast", { "src/fast.ts": "fast\n" });
    const picked = await built("picked", { "src/picked.ts": "picked\n" });
    merge("toolroll/fast");
    sh(repo, ["cherry-pick", picked.head]);
    push();
    expect((await reconcile()).code).toBe(EXIT.ok);
    expect(Object.fromEntries(ledger(COMPLETION_ACTION).map(one => [one.taskId, one.detail]))).toEqual({ fast: "its commits are in main", picked: "its changes are already in main" });
    for (const one of [ff, picked]) expect(existsSync(one.path)).toBe(false);
    expect([branch("toolroll/fast"), branch("toolroll/picked"), branch("toolroll-plan/picked")]).toEqual([null, null, null]);
  });
});

describe("c2: changes, unlanded work and anything in doubt stay", () => {
  test("modified and untracked files, unlanded work, a live lease and a branch another unfinished task uses are never removed", async () => {
    const tracked = await built("tracked", { "src/t.ts": "t\n" });
    const untracked = await built("untracked", { "src/u.ts": "u\n" });
    const unlanded = await built("unlanded", { "src/n.ts": "n\n" });
    const leased = await built("leased", { "src/l.ts": "l\n" });
    const shared = await built("shared", { "src/s.ts": "s\n" });
    for (const name of ["tracked", "untracked", "leased", "shared"]) merge(`toolroll/${name}`);
    writeFileSync(join(tracked.path, "src", "t.ts"), "edited by hand\n");
    writeFileSync(join(untracked.path, "notes.txt"), "a person's note\n");
    const again = await pool.lease({ repo, branch: "toolroll/leased", runner: "builder-1", now: NOW });
    expect(again.ok).toBe(true);
    // Another task, still running, uses the shared result's plan branch.
    store.createTask({ id: "other", title: "Other" }, NOW);
    const otherRef = store.refFor("built-in", "other").id;
    store.placeTask(otherRef, repo, {}, NOW);
    store.startRun({ taskRef: otherRef, leaseId: "l-other", runner: "builder-1", branch: "toolroll-plan/shared", worktree: join(poolRoot, "other"), route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" }, now: NOW });

    await reconcile();
    const steps = JSON.parse((await reconcile()).text);
    expect(steps.ok).toBe(true);
    // Landed results are complete; unlanded work is not.
    expect(ledger(COMPLETION_ACTION).map(one => one.taskId).sort()).toEqual(["leased", "shared", "tracked", "untracked"]);
    expect(assignmentOf(store, "unlanded", NOW, access, root)!.state).toBe("ready-to-check");
    for (const one of [tracked, untracked, unlanded, leased]) expect(existsSync(one.path)).toBe(true);
    expect(existsSync(join(untracked.path, "notes.txt"))).toBe(true);
    expect(sh(tracked.path, ["status", "--porcelain"])).toContain("src/t.ts");
    for (const name of ["tracked", "untracked", "unlanded", "leased"]) expect(branch(`toolroll/${name}`)).not.toBeNull();
    expect(branch("toolroll-plan/shared")).not.toBeNull();
    const why = (target: string) => store.handle.prepare("SELECT state, why FROM landed_cleanup_item WHERE target = ?").get(target);
    expect(why(tracked.path)).toMatchObject({ state: "pending", why: "has changes" });
    expect(why(untracked.path)).toMatchObject({ state: "pending", why: "has changes" });
    expect(why(leased.path)).toMatchObject({ state: "pending", why: "in use" });
    expect(why("toolroll/tracked")).toMatchObject({ state: "pending", why: "its checkout goes first" });
    expect(why("toolroll-plan/shared")).toMatchObject({ state: "pending", why: "other uses it (its task isn't finished)" });
    // The shared result's own checkout and build branch, used by no one else, went.
    expect(existsSync(shared.path)).toBe(false);
    expect(branch("toolroll/shared")).toBeNull();
  });

  test("a branch that moved after its teardown was recorded is kept, and so is a project with no local main", async () => {
    const work = await built("moved", { "src/m.ts": "m\n" });
    merge("toolroll/moved");
    const found = await landedResults(store, git, repo, root, NOW);
    expect(found.found.map(one => one.taskId)).toEqual(["moved"]);
    expect(recordLandedIntent(store, found.found[0]!, NOW, root)).toMatchObject({ ok: true, completed: true });
    const lease = await pool.lease({ repo, branch: "toolroll/moved", runner: "builder-1", now: NOW });
    if (!lease.ok) throw new Error(lease.message);
    writeFileSync(join(work.path, "src", "late.ts"), "late\n");
    sh(work.path, ["add", "."]);
    sh(work.path, ["commit", "-qm", "after it landed"]);
    expect((await pool.release(work.path, NOW)).ok).toBe(true);
    const steps = await finishLanded(store, pool, git, () => NOW);
    expect(steps.map(one => [one.target.replace(dir, ""), one.outcome, one.why])).toEqual([
      ["/worktrees/shop/toolroll-moved-" + work.path.split("-").at(-1), "kept", "it has commits that didn't land"],
      ["toolroll/moved", "kept", "it moved since"],
      ["toolroll-plan/moved", "removed", null]]);
    expect(existsSync(join(work.path, "src", "late.ts"))).toBe(true);
    expect(branch("toolroll/moved")).not.toBeNull();
    expect(ledger(LANDED_CLEANED_ACTION)).toMatchObject([{ outcome: "partial", detail: "its commits are in main: 1 removed, 2 kept" }]);

    sh(repo, ["branch", "-m", "main", "trunk"]);
    await built("trunkless", { "src/x.ts": "x\n" }, ago(DAY), { main: "trunk" });
    expect((await landedResults(store, git, repo, root, NOW)).kept).toEqual([{ repo, what: "trunkless", why: "its changes aren't all in main" }]);
    // The local trunk landing it proves nothing: only the recorded remote's main does.
    sh(repo, ["merge", "-q", "--ff-only", "toolroll/trunkless"]);
    expect((await landedResults(store, git, repo, root, NOW)).found).toEqual([]);
    sh(repo, ["push", "-q", "origin", "trunk:main"]);
    expect((await landedResults(store, git, repo, root, NOW)).found.map(one => [one.taskId, one.how])).toEqual([["trunkless", "in-main"]]);
  });
});

describe("review regressions: eligibility and teardown fences", () => {
  test.each(["no-change", "base-equal"])("%s results are never landed, including when recording an intent", async (kind) => {
    const work = await built("empty", { "src/empty.ts": "empty\n" });
    merge("toolroll/empty");
    const candidate = (await landedResults(store, git, repo, root, NOW)).found[0]!;
    if (kind === "no-change") store.handle.prepare("UPDATE run SET outcome = 'no-change' WHERE id = ?").run(work.runId);
    else store.handle.prepare("UPDATE run SET base_revision = ? WHERE id = ?").run(work.head, work.runId);
    const receipt = assignmentOf(store, "empty", NOW, access, root)!.receipt!;
    expect(recordLandedIntent(store, { ...candidate, receipt: receipt.digest }, NOW, root).ok).toBe(false);
    expect((await landedResults(store, git, repo, root, NOW)).found).toEqual([]);
    expect(ledger(COMPLETION_ACTION)).toEqual([]);
    expect(existsSync(work.path)).toBe(true);
    expect(branch("toolroll/empty")).toBe(work.head);
  });

  test("the recorded remote's main rewound after intent keeps every item pending until the landing proof holds again", async () => {
    const work = await built("rewound", { "src/rewound.ts": "rewound\n" });
    const base = branch("main")!;
    merge("toolroll/rewound");
    const landed = branch("main")!;
    const candidate = (await landedResults(store, git, repo, root, NOW)).found[0]!;
    expect(recordLandedIntent(store, candidate, NOW, root).ok).toBe(true);
    // The remote's main moves back; the local main, which a build could write, still has it.
    sh(repo, ["push", "-q", "--force", "origin", `${base}:refs/heads/main`]);
    expect(branch("main")).toBe(landed);
    const steps = await finishLanded(store, pool, git, () => NOW);
    expect(steps.every(one => one.outcome === "waits")).toBe(true);
    expect(existsSync(work.path)).toBe(true);
    expect(branch("toolroll/rewound")).toBe(work.head);
    expect(ledger(LANDED_CLEANED_ACTION)).toEqual([]);
    push();
    await reconcile();
    expect(existsSync(work.path)).toBe(false);
    expect(branch("toolroll/rewound")).toBeNull();
    expect(ledger(COMPLETION_ACTION)).toHaveLength(1);
    expect(ledger(LANDED_CLEANED_ACTION)).toHaveLength(1);
  });

  test.each(["checkout", "branch"])("the landing proof is refreshed after the %s inspection", async (kind) => {
    const work = await built("changed-proof", { "src/proof.ts": "proof\n" });
    merged(work, 9);
    const candidate = (await landedResults(store, git, repo, root, NOW)).found[0]!;
    expect(recordLandedIntent(store, candidate, NOW, root).ok).toBe(true);
    if (kind === "branch") await finishLanded(store, pool, git, () => NOW, { limit: 1 });
    setGitHook({
      when: "after",
      kind: "invalidate-pr",
      match: kind === "checkout" ? "rev-list" : "rev-parse",
      ref: "refs/heads/toolroll/changed-proof^{commit}",
      runId: work.runId,
    });
    const steps = await finishLanded(store, pool, git, () => NOW);
    const hooked = readGitHookResult<{ fired: boolean }>();
    clearGitHook();
    expect(hooked?.fired).toBe(true);
    expect(steps.every(one => one.outcome === "waits")).toBe(true);
    expect(existsSync(work.path)).toBe(kind === "checkout");
    expect(branch("toolroll/changed-proof")).toBe(work.head);
    store.handle.prepare("UPDATE publication SET remote_state = 'MERGED' WHERE run = ?").run(work.runId);
    await finishLanded(store, pool, git, () => NOW);
    expect(branch("toolroll/changed-proof")).toBeNull();
  });

  test.each(["main", "feature/personal", "toolroll/someone-else"])("a run recorded on %s cannot add that branch to task teardown", async (name) => {
    const work = await built("names", { "src/names.ts": "names\n" });
    merge("toolroll/names");
    if (name !== "main") sh(repo, ["branch", name, work.head]);
    store.handle.prepare("UPDATE run SET branch = ? WHERE id = ?").run(name, work.runId);
    sh(repo, ["checkout", "-q", "--detach", "main"]);
    sh(repo, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    const candidate = (await landedResults(store, git, repo, root, NOW)).found[0]!;
    expect(candidate.targets.filter(one => one.kind === "branch").map(one => one.target).sort()).toEqual(["toolroll-plan/names", "toolroll/names"]);
    expect(recordLandedIntent(store, candidate, NOW, root).ok).toBe(true);
    // Old journals may already contain this unsafe target: execution must reject it too.
    const cleanup = store.handle.prepare("SELECT id FROM landed_cleanup WHERE run_id = ?").get(work.runId)!["id"];
    store.handle.prepare("INSERT INTO landed_cleanup_item (cleanup, kind, repo, target, expect) VALUES (?, 'branch', ?, ?, ?)")
      .run(cleanup, repo, name, branch(name));
    await finishLanded(store, pool, git, () => NOW);
    expect(branch(name)).not.toBeNull();
    expect(store.handle.prepare("SELECT state FROM landed_cleanup_item WHERE target = ?").get(name)).toMatchObject({ state: "kept" });
  });

  test("deleting a task branch never follows a symbolic ref into main", async () => {
    await built("symbolic", { "src/symbolic.ts": "symbolic\n" });
    merge("toolroll/symbolic");
    const main = branch("main");
    sh(repo, ["symbolic-ref", "refs/heads/toolroll-plan/symbolic", "refs/heads/main"]);
    const candidate = (await landedResults(store, git, repo, root, NOW)).found[0]!;
    expect(recordLandedIntent(store, candidate, NOW, root).ok).toBe(true);
    await finishLanded(store, pool, git, () => NOW);
    expect(branch("main")).toBe(main);
    expect(branch("toolroll-plan/symbolic")).toBeNull();
  });

  test("the repository default and a checkout switched to an arbitrary branch are kept", async () => {
    const work = await built("default", { "src/default.ts": "default\n" });
    merge("toolroll/default");
    const candidate = (await landedResults(store, git, repo, root, NOW)).found[0]!;
    expect(recordLandedIntent(store, candidate, NOW, root).ok).toBe(true);
    // Even an exact plan branch must stay when it is the recorded repository default.
    sh(repo, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/toolroll-plan/default"]);
    sh(work.path, ["checkout", "-q", "-b", "feature/keep"]);
    await finishLanded(store, pool, git, () => NOW);
    expect(existsSync(work.path)).toBe(true);
    expect(branch("toolroll-plan/default")).not.toBeNull();
    expect(branch("feature/keep")).toBe(work.head);
    expect(store.handle.prepare("SELECT state FROM landed_cleanup_item WHERE target = 'toolroll-plan/default'").get()).toMatchObject({ state: "pending" });
    // Resolve the switched checkout, allowing the branch deletion guard itself to run.
    sh(work.path, ["checkout", "-q", "toolroll/default"]);
    await finishLanded(store, pool, git, () => NOW);
    expect(existsSync(work.path)).toBe(false);
    expect(branch("toolroll-plan/default")).not.toBeNull();
    expect(store.handle.prepare("SELECT state, why FROM landed_cleanup_item WHERE target = 'toolroll-plan/default'").get())
      .toMatchObject({ state: "kept", why: "it is the project's default branch" });
  });

  test.each(["failed", "missing", "person-check", "criteria", "high", "protected"])("a non-PR result with %s completion requirements stays for a person", async (kind) => {
    const work = await built("blocked", { "src/blocked.ts": "blocked\n" }, ago(DAY), { failedCheck: kind === "failed" });
    merge("toolroll/blocked");
    if (kind === "missing") store.setVerifyCommand({ repo, command: "npm test", timeoutMs: 60_000, approvedBy: "sam" }, NOW);
    if (kind === "person-check") store.saveProofVerdict(work.runId, "short",
      ['criterion "c1" requires manual-review evidence — an operator must accept it before this can verify'], NOW,
      [{ id: "c1", statement: "Inspect the change", state: "manual-review", requiredEvidence: ["manual-review"], detail: [], answered: [], review: null }]);
    if (kind === "criteria") store.saveProofVerdict(work.runId, "short", ["The requirement has no evidence."], NOW,
      [{ id: "c1", statement: "Inspect the change", state: "missing", requiredEvidence: ["check"], detail: [], answered: [], review: null }]);
    if (kind === "high") store.handle.prepare("INSERT INTO build_review (run, task_id, repo, state, findings_json, queued_at, finished_at) VALUES (?, 'blocked', ?, 'reviewed', ?, ?, ?)")
      .run(work.runId, repo, JSON.stringify({ version: 1, findings: [{ severity: "HIGH", file: "src/blocked.ts", line: 1, scenario: "The change drops saved work." }] }), NOW.toISOString(), NOW.toISOString());
    if (kind === "protected") store.setApprovalRules(repo, { notRequester: false, protectProject: false, protectedPaths: ["src/"] }, "sam", NOW);
    const current = assignmentOf(store, "blocked", NOW, access, root)!;
    expect(current.state).toBe("ready-to-check");
    if (kind === "person-check") expect(owedAcceptance(current.receipt, current.readiness?.blockers)).toBe("person-check");
    else if (kind !== "protected") expect(current.readiness?.blockers.length).toBeGreaterThan(0);
    expect((await landedResults(store, git, repo, root, NOW)).found).toEqual([]);
    await reconcile();
    expect(ledger(COMPLETION_ACTION)).toEqual([]);
    expect(existsSync(work.path)).toBe(true);
    expect(branch("toolroll/blocked")).toBe(work.head);
    // A durable merge for the exact result is the only exception; checks/proof stay recorded.
    merged(work, 41);
    store.handle.prepare("UPDATE publication SET head_sha = ? WHERE run = ?").run(store.getRun(work.runId)!.baseRevision, work.runId);
    expect((await landedResults(store, git, repo, root, NOW)).found).toEqual([]);
    store.handle.prepare("UPDATE publication SET head_sha = ? WHERE run = ?").run(work.head, work.runId);
    await reconcile();
    expect(ledger(COMPLETION_ACTION)).toHaveLength(1);
    expect(store.taskActs(work.ref).filter(one => one.act === "completed")).toMatchObject([{ account: LANDED_ACTOR, lead: false }]);
    expect(assignmentOf(store, "blocked", NOW, access, root)!.receipt!.checks).toEqual(current.receipt!.checks);
  });

  test("completion requirements are checked again inside the intent transaction", async () => {
    const work = await built("late-check", { "src/late.ts": "late\n" });
    merge("toolroll/late-check");
    const candidate = (await landedResults(store, git, repo, root, NOW)).found[0]!;
    store.setVerifyCommand({ repo, command: "npm test", timeoutMs: 60_000, approvedBy: "sam" }, NOW);
    // Re-reading the same result must not allow a missing required check to be bypassed.
    const receipt = assignmentOf(store, "late-check", NOW, access, root)!.receipt!;
    expect(recordLandedIntent(store, { ...candidate, receipt: receipt.digest }, NOW, root).ok).toBe(false);
    expect(ledger(COMPLETION_ACTION)).toEqual([]);
    expect(existsSync(work.path)).toBe(true);
  });

  test.each(["checkout", "run", "lease", "git-checkout"])("a branch claimed by a %s after its first Git inspection stays", async (kind) => {
    const work = await built("claimed", { "src/claimed.ts": "claimed\n" });
    merge("toolroll/claimed");
    const candidate = (await landedResults(store, git, repo, root, NOW)).found[0]!;
    expect(recordLandedIntent(store, candidate, NOW, root).ok).toBe(true);
    await finishLanded(store, pool, git, () => NOW, { limit: 1 });
    setGitHook({
      when: "after",
      kind: "race-worktree-list",
      onCount: 1,
      race: kind,
      repo,
      branch: "toolroll/claimed",
      path: join(poolRoot, kind === "git-checkout" ? "unrecorded" : "new-claim"),
      worktree: work.path,
      taskRef: work.ref,
      now: NOW.toISOString(),
      expires: new Date(NOW.getTime() + DAY).toISOString(),
    });
    await finishLanded(store, pool, git, () => NOW);
    const hooked = readGitHookResult<{ fired: boolean }>();
    clearGitHook();
    expect(hooked?.fired).toBe(true);
    expect(branch("toolroll/claimed")).toBe(work.head);
    expect(store.handle.prepare("SELECT state FROM landed_cleanup_item WHERE target = 'toolroll/claimed'").get()).toMatchObject({ state: "pending" });
  });
});

describe("the housekeeping thread runs beside the builds: teardown is serialized with them", () => {
  test("a claim racing the deletion never loses the branch: refused while the deletion runs, or the branch stays", async () => {
    const work = await built("raced", { "src/raced.ts": "raced\n" });
    merge("toolroll/raced");
    const candidate = (await landedResults(store, git, repo, root, NOW)).found[0]!;
    expect(recordLandedIntent(store, candidate, NOW, root).ok).toBe(true);
    await finishLanded(store, pool, git, () => NOW, { limit: 1 });
    // A build tries to claim the task at the very moment Rust's deletion runs update-ref -d: refused as held via
    // durable housekeeping_cursor('landing_hold:<task_ref>'), so no build ever has the branch being deleted.
    setGitHook({
      when: "before",
      kind: "race-acquire",
      method: "acquire",
      ref: "refs/heads/toolroll/raced",
      taskRef: work.ref,
      now: NOW.toISOString(),
    });
    await finishLanded(store, pool, git, () => NOW);
    const hooked = readGitHookResult<{ fired: boolean; result: ReturnType<typeof acquire> }>();
    clearGitHook();
    expect(hooked?.result).toMatchObject({ ok: false, reason: "held" });
    expect(store.currentLiveLease(work.ref, NOW)).toBeNull();
    expect(branch("toolroll/raced")).toBeNull();
  });

  test("a dispatch claim (acquireIfReady) racing the deletion's git step is refused as held, awaits included", async () => {
    const work = await built("dispatched", { "src/dispatched.ts": "dispatched\n" });
    merge("toolroll/dispatched");
    const candidate = (await landedResults(store, git, repo, root, NOW)).found[0]!;
    expect(recordLandedIntent(store, candidate, NOW, root).ok).toBe(true);
    await finishLanded(store, pool, git, () => NOW, { limit: 1 });
    // acquireIfReady racing Rust's update-ref -d is refused as held via durable landing_hold:<task_ref>.
    setGitHook({
      when: "before",
      kind: "race-acquire",
      method: "acquireIfReady",
      ref: "refs/heads/toolroll/dispatched",
      taskRef: work.ref,
      now: NOW.toISOString(),
    });
    await finishLanded(store, pool, git, () => NOW);
    const hooked = readGitHookResult<{ fired: boolean; result: ReturnType<typeof acquireIfReady> }>();
    clearGitHook();
    expect(hooked?.result).toMatchObject({ ok: false, reason: "held" });
    expect(store.currentLiveLease(work.ref, NOW)).toBeNull();
    expect(branch("toolroll/dispatched")).toBeNull();
  });

  test("a claim that lands before the deletion's last looks keeps the branch, which stays pending", async () => {
    const work = await built("kept", { "src/kept.ts": "kept\n" });
    merge("toolroll/kept");
    const candidate = (await landedResults(store, git, repo, root, NOW)).found[0]!;
    expect(recordLandedIntent(store, candidate, NOW, root).ok).toBe(true);
    await finishLanded(store, pool, git, () => NOW, { limit: 1 });
    // The last look (inside the lock) is the deletion's second worktree listing: the lease lands just before it.
    setGitHook({
      when: "before",
      kind: "race-worktree-list",
      onCount: 2,
      race: "lease",
      leaseId: "late-lease",
      taskRef: work.ref,
      now: NOW.toISOString(),
      expires: new Date(NOW.getTime() + DAY).toISOString(),
    });
    await finishLanded(store, pool, git, () => NOW);
    const hooked = readGitHookResult<{ fired: boolean; count: number }>();
    clearGitHook();
    expect(hooked?.count ?? 0).toBeGreaterThanOrEqual(2);
    expect(branch("toolroll/kept")).toBe(work.head);
    expect(store.handle.prepare("SELECT state FROM landed_cleanup_item WHERE target = 'toolroll/kept'").get()).toMatchObject({ state: "pending" });
  });

  test("a landed result's intent projects nothing inside its write transaction", async () => {
    await built("outside", { "src/outside.ts": "outside\n" });
    merge("toolroll/outside");
    const candidate = (await landedResults(store, git, repo, root, NOW)).found[0]!;
    const transact = store.transact.bind(store), getTask = store.getTask.bind(store);
    let inside = false, projectedInside = 0, projected = 0;
    store.transact = (<T>(body: () => T): T => { if (inside) return transact(body); inside = true; try { return transact(body); } finally { inside = false; } }) as typeof store.transact;
    store.getTask = ((id: string) => { projected++; if (inside) projectedInside++; return getTask(id); }) as typeof store.getTask;
    try {
      expect(recordLandedIntent(store, candidate, NOW, root)).toMatchObject({ ok: true, completed: true });
    } finally { store.transact = transact as typeof store.transact; store.getTask = getTask as typeof store.getTask; }
    expect(projected).toBeGreaterThan(0);
    expect(projectedInside).toBe(0);
    expect(ledger(COMPLETION_ACTION)).toHaveLength(1);
  });
});

describe("c3: an interrupted teardown finishes at the next reconcile", () => {
  async function intended(id: string): Promise<Built> {
    const work = await built(id, { [`src/${id}.ts`]: `${id}\n` });
    merge(`toolroll/${id}`);
    const found = (await landedResults(store, git, repo, root, NOW)).found.find(one => one.taskId === id)!;
    expect(recordLandedIntent(store, found, NOW, root)).toMatchObject({ ok: true, completed: true });
    return work;
  }
  const settled = (id: string) => {
    expect(ledger(COMPLETION_ACTION).filter(one => one.taskId === id)).toHaveLength(1);
    expect(ledger(LANDED_CLEANED_ACTION).filter(one => one.taskId === id)).toHaveLength(1);
    expect(store.handle.prepare("SELECT finished_at FROM landed_cleanup WHERE task_id = ?").get(id)?.["finished_at"]).not.toBeNull();
    expect(store.handle.prepare("SELECT COUNT(*) AS n FROM landed_cleanup_item i JOIN landed_cleanup c ON c.id = i.cleanup WHERE c.task_id = ? AND i.state <> 'done'").get(id)?.["n"]).toBe(0);
  };

  test("stopped after the intent, after the checkout went, and after the branch went: reconcile finishes each once", async () => {
    // 1. The intent committed, then the process died.
    const first = await intended("first");
    // 2. The checkout went, but its step was never recorded.
    const second = await intended("second");
    sh(repo, ["worktree", "remove", "--force", second.path]);
    // 3. The checkout step was recorded and the branch deleted, but that step never was.
    const third = await intended("third");
    await finishLanded(store, pool, git, () => NOW, { limit: 1, only: new Set([Number(store.handle.prepare("SELECT id FROM landed_cleanup WHERE task_id = 'third'").get()!["id"])]) });
    expect(existsSync(third.path)).toBe(false);
    sh(repo, ["branch", "-D", "toolroll/third"]);
    store.close();
    store = openStore(file);

    const once = await reconcile();
    expect(once.code).toBe(EXIT.ok);
    const ledgerSize = store.actionLedger({ repos: null, limit: 10_000 }).length;
    const twice = JSON.parse((await reconcile()).text);
    expect(twice.landed).toEqual({ completed: [], steps: [] });
    expect(ledger(COMPLETION_ACTION).length + ledger(LANDED_CLEANED_ACTION).length).toBe(6);
    expect(store.actionLedger({ repos: null, limit: 10_000 }).length).toBe(ledgerSize);
    for (const id of ["first", "second", "third"]) settled(id);
    for (const one of [first, second, third]) expect(existsSync(one.path)).toBe(false);
    for (const id of ["first", "second", "third"]) { expect(branch(`toolroll/${id}`)).toBeNull(); expect(branch(`toolroll-plan/${id}`)).toBeNull(); }
    // A resource already gone finished its item without a removal entry of its own.
    expect(ledger("checkout removed").map(one => one.taskId).sort()).toEqual(["first", "third"]);
    expect(ledger("branch deleted").filter(one => one.taskId === "third").map(one => one.detail)).toEqual([expect.stringMatching(/^toolroll-plan\/third/)]);
  });
});

describe("c4: storage clean --landed previews by default and acts only with --yes", () => {
  /** Everything a clean-up could change: every row of every table, every local ref, and the checkouts on disk. */
  const snapshot = () => {
    const tables = store.handle.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(row => String(row["name"]));
    const rows = tables.map(name => [name, store.handle.prepare(`SELECT * FROM "${name}"`).all()]);
    return JSON.stringify({ rows, refs: sh(repo, ["for-each-ref", "--format=%(refname) %(objectname)"]), worktrees: sh(repo, ["worktree", "list", "--porcelain"]) });
  };

  test("a preview changes nothing; --yes needs an instance operator, records intents first and applies the week-old backlog", async () => {
    const old = await built("old-result", { "src/old.ts": "old\n" }, ago(9 * DAY));
    const recent = await built("new-result", { "src/new.ts": "new\n" }, ago(2 * DAY));
    const unlanded = await built("unlanded-old", { "src/u.ts": "u\n" }, ago(9 * DAY));
    merge("toolroll/old-result");
    merge("toolroll/new-result");
    // Branches no task names: one landed long ago, one never landed, one landed but new, one outside Toolroll's names.
    for (const [name, landed, when] of [["toolroll/orphan", true, ago(20 * DAY)], ["standing-orders/stray", false, ago(20 * DAY)], ["toolroll-plan/fresh", true, ago(DAY)], ["feature/mine", true, ago(20 * DAY)]] as const) {
      made(name, "main", when);
      sh(repo, ["checkout", "-q", name]);
      writeFileSync(join(repo, `${name.replace(/\//g, "-")}.txt`), "x\n");
      sh(repo, ["add", "."]);
      sh(repo, ["commit", "-qm", name], when);
      sh(repo, ["checkout", "-q", "main"]);
      if (landed) sh(repo, ["merge", "-q", "--ff-only", name]);
      else sh(repo, ["checkout", "-q", "main"]);
    }
    store.recordAction({ at: NOW.toISOString(), actor: "operator:sam", repo, taskId: null, runId: null, action: "project seen", outcome: "recorded", source: "work" });
    const before = snapshot();

    const preview = await cli("storage", ["clean", "--landed"]);
    expect(preview.code).toBe(EXIT.ok);
    expect(preview.text).toContain("Would mark 1 landed result complete and remove 1 checkout and 3 local branches.");
    expect(preview.text).toContain("shop old-result: its commits are in main");
    expect(preview.text).toContain("shop toolroll/orphan: its commits are in main");
    expect(preview.text).toContain("shop new-result: finished less than 7 days ago");
    expect(preview.text).toContain("shop unlanded-old: its changes aren't all in main");
    expect(preview.text).toContain("shop standing-orders/stray: its changes aren't all in main");
    expect(preview.text).toContain("shop toolroll-plan/fresh: it was created less than 7 days ago");
    expect(preview.text).not.toContain("feature/mine");
    // A result that stays says why once: its branches are not listed again.
    expect(preview.text).not.toContain("new-result uses it");
    expect(preview.text).toContain("Nothing was changed. Run toolroll storage clean --landed --yes to do it.");
    const json = JSON.parse((await cli("storage", ["clean", "--landed", "--json"])).text);
    expect(json).toMatchObject({ ok: true, preview: true, results: [{ taskId: "old-result", completes: true, how: "in-main" }], branches: [{ branch: "toolroll/orphan" }] });
    expect(snapshot()).toBe(before);

    expect((await cli("storage", ["clean", "--landed", "--yes"])).code).toBe(EXIT.refused);
    expect((await cli("storage", ["clean", "--landed", "--yes", "--as", "sam", "--token", "wrong"])).code).toBe(EXIT.refused);
    expect((await cli("storage", ["clean", "--landed", "extra"])).code).toBe(EXIT.usage);
    expect(snapshot()).toBe(before);

    const done = await cli("storage", ["clean", "--landed", "--yes", "--as", "sam", "--token", password]);
    expect(done.code).toBe(EXIT.ok);
    expect(done.text).toContain("Marked 1 landed result complete. Removed 1 checkout and 3 local branches.");
    expect(ledger(COMPLETION_ACTION)).toMatchObject([{ actor: LANDED_ACTOR, taskId: "old-result", detail: "its commits are in main" }]);
    expect(store.handle.prepare("SELECT task_id, actor FROM landed_cleanup ORDER BY id").all()).toEqual([{ task_id: "old-result", actor: "sam" }, { task_id: null, actor: "sam" }]);
    expect(ledger("branch deleted").map(one => [one.actor, one.source])).toEqual([["sam", "request"], ["sam", "request"], ["sam", "request"]]);
    expect(existsSync(old.path)).toBe(false);
    for (const one of [recent, unlanded]) expect(existsSync(one.path)).toBe(true);
    expect([branch("toolroll/old-result"), branch("toolroll-plan/old-result"), branch("toolroll/orphan")]).toEqual([null, null, null]);
    for (const name of ["toolroll/new-result", "toolroll/unlanded-old", "standing-orders/stray", "toolroll-plan/fresh", "feature/mine"]) expect(branch(name)).not.toBeNull();
    // Reconcile would complete the recent one on its own; the one-time pass only takes the week-old backlog.
    expect(assignmentOf(store, "new-result", NOW, access, root)!.state).toBe("ready-to-check");
  });
});

describe("follow-ups: branch age and provenance, waiting items, duplicate intents", () => {
  /** A landed branch no task names: made by Toolroll at `made` (or by hand), with one commit dated `committed`. */
  const stray = (name: string, committed: Date, how: "toolroll" | "by hand", when?: Date) => {
    if (how === "toolroll") made(name, "main", when);
    else sh(repo, ["branch", name, "main"]);
    sh(repo, ["checkout", "-q", name]);
    writeFileSync(join(repo, `${name.replace(/\//g, "-")}.txt`), "x\n");
    sh(repo, ["add", "."]);
    sh(repo, ["commit", "-qm", name], committed);
    sh(repo, ["checkout", "-q", "main"]);
    sh(repo, ["merge", "-q", "--ff-only", name]);
  };
  const backlog = async () => {
    const plan = await landedBacklog(store, git, remotes(), root, NOW, { repos: [repo] });
    return { targets: plan.branches.map(one => one.branch).sort(), kept: Object.fromEntries(plan.kept.map(one => [one.what, one.why])) };
  };

  test("c1: the branch's own age decides the seven days, in both directions; an unknown age keeps it", async () => {
    stray("toolroll/made-long-ago", ago(DAY), "toolroll", ago(20 * DAY));
    stray("toolroll/made-yesterday", ago(20 * DAY), "toolroll", ago(DAY));
    stray("toolroll/forgotten", ago(20 * DAY), "toolroll", ago(20 * DAY));
    sh(repo, ["reflog", "expire", "--expire=now", "--expire-unreachable=now", "refs/heads/toolroll/forgotten"]);
    const plan = await backlog();
    expect(plan.targets).toEqual(["toolroll/made-long-ago"]);
    expect(plan.kept["toolroll/made-yesterday"]).toBe("it was created less than 7 days ago");
    expect(plan.kept["toolroll/forgotten"]).toBe("Toolroll has no record of creating it");
  });

  test("c2: scout branches and branches Toolroll didn't make are never targets, in a preview or a recorded intent", async () => {
    stray("toolroll/ours", ago(20 * DAY), "toolroll", ago(20 * DAY));
    stray("toolroll/by-hand", ago(20 * DAY), "by hand");
    stray("toolroll-scout/look/0a1b2c3d", ago(20 * DAY), "toolroll", ago(20 * DAY));
    // A copy or a rename carries the reflog along, but its first entry names another branch.
    sh(repo, ["branch", "-c", "toolroll/ours", "toolroll/copied"]);
    const plan = await backlog();
    expect(plan.targets).toEqual(["toolroll/ours"]);
    expect(plan.kept["toolroll/by-hand"]).toBe("Toolroll has no record of creating it");
    expect(plan.kept["toolroll/copied"]).toBe("Toolroll has no record of creating it");
    expect(JSON.stringify(plan)).not.toContain("toolroll-scout/");
    // A task's own branch needs the same proof: one remade by hand at the same commit stays.
    const work = await built("remade", { "src/remade.ts": "remade\n" });
    merge("toolroll/remade");
    const planTip = branch("toolroll-plan/remade")!;
    sh(repo, ["branch", "-D", "toolroll-plan/remade"]);
    sh(repo, ["branch", "toolroll-plan/remade", planTip]);
    const candidate = (await landedResults(store, git, repo, root, NOW)).found[0]!;
    expect(candidate.targets.map(one => one.target)).toEqual([work.path, "toolroll/remade"]);
    expect(candidate.keeps).toEqual([{ repo, what: "toolroll-plan/remade", why: "Toolroll has no record of creating it" }]);
    // Intents recorded before (or around) these checks are refused when they run.
    for (const name of ["toolroll/by-hand", "toolroll/copied", "toolroll-scout/look/0a1b2c3d"]) {
      recordBranchIntent(store, { repo, branch: name, oid: branch(name)!, how: "in-main", reason: "its commits are in main", checkout: null }, NOW, "sam");
    }
    const steps = await finishLanded(store, pool, git, () => NOW);
    expect(steps.map(one => [one.target, one.outcome, one.why])).toEqual([
      ["toolroll/by-hand", "kept", "Toolroll has no record of creating it"],
      ["toolroll/copied", "kept", "Toolroll has no record of creating it"],
      ["toolroll-scout/look/0a1b2c3d", "kept", "it isn't a task build or plan branch"]]);
    for (const name of ["toolroll/by-hand", "toolroll/copied", "toolroll-scout/look/0a1b2c3d"]) expect(branch(name)).not.toBeNull();
  });

  test("c3: items left waiting don't count toward a pass's limit, so a later one still goes", async () => {
    stray("toolroll/busy", ago(20 * DAY), "toolroll", ago(20 * DAY));
    stray("toolroll/later", ago(20 * DAY), "toolroll", ago(20 * DAY));
    const busy = recordBranchIntent(store, { repo, branch: "toolroll/busy", oid: branch("toolroll/busy")!, how: "in-main", reason: "its commits are in main", checkout: null }, NOW, "sam");
    // More checkouts in use than a pass settles, each waiting, all ahead of the later teardown.
    for (let at = 0; at <= AUTO_ITEMS; at++) {
      const path = join(poolRoot, `busy-${at}`);
      store.saveWorktree({ path, repo, branch: "toolroll/busy", runner: "builder-1", taskRef: null, createdAt: NOW.toISOString(), leasedAt: NOW.toISOString(), releasedAt: null, verified: true });
      store.handle.prepare("INSERT INTO landed_cleanup_item (cleanup, kind, repo, target, expect) VALUES (?, 'checkout', ?, ?, ?)").run(busy, repo, path, branch("toolroll/busy"));
    }
    recordBranchIntent(store, { repo, branch: "toolroll/later", oid: branch("toolroll/later")!, how: "in-main", reason: "its commits are in main", checkout: null }, NOW, "sam");
    const steps = await finishLanded(store, pool, git, () => NOW, { repo, limit: AUTO_ITEMS });
    expect(steps.filter(one => one.outcome === "waits")).toHaveLength(AUTO_ITEMS + 2);
    expect(steps.at(-1)).toMatchObject({ target: "toolroll/later", outcome: "removed" });
    expect(branch("toolroll/later")).toBeNull();
    expect(branch("toolroll/busy")).not.toBeNull();
  });

  test("a second intent for a pending target takes it over, and both teardowns finish", async () => {
    stray("toolroll/twice", ago(20 * DAY), "toolroll", ago(20 * DAY));
    const target = { repo, branch: "toolroll/twice", oid: branch("toolroll/twice")!, how: "in-main" as const, reason: "its commits are in main", checkout: null };
    const first = recordBranchIntent(store, target, NOW, "sam");
    // A preview read before the first intent was recorded, acted on after it.
    const second = recordBranchIntent(store, target, NOW, "sam");
    expect(store.handle.prepare("SELECT cleanup, state, why FROM landed_cleanup_item ORDER BY id").all()).toEqual([
      { cleanup: first, state: "kept", why: "a later clean-up took it over" }, { cleanup: second, state: "pending", why: null }]);
    await finishLanded(store, pool, git, () => NOW);
    expect(branch("toolroll/twice")).toBeNull();
    expect(store.handle.prepare("SELECT id FROM landed_cleanup WHERE finished_at IS NULL").all()).toEqual([]);
    expect(ledger(LANDED_CLEANED_ACTION).map(one => one.detail).sort()).toEqual(["its commits are in main: 0 removed, 1 kept", "its commits are in main: 1 removed"]);
  });
});

describe("teardown runs no command a build planted in the shared repository", () => {
  const marker = () => join(dir, "planted-ran");
  const script = (path: string, name: string) => { writeFileSync(path, `#!/bin/sh\necho ${name} >> "${marker()}"\nexit 0\n`); chmodSync(path, 0o755); };
  const plantHooks = () => {
    for (const hook of ["post-checkout", "reference-transaction", "pre-auto-gc", "post-index-change"]) script(join(repo, ".git", "hooks", hook), hook);
    // Live as planted: plain git runs them.
    sh(repo, ["update-ref", "refs/probe/live", "HEAD"]);
    expect(existsSync(marker())).toBe(true);
    sh(repo, ["update-ref", "-d", "refs/probe/live"]);
    rmSync(marker());
  };

  test("c1: post-checkout and reference-transaction hooks never run while reconcile tears landed work down", async () => {
    const work = await built("hooked", { "src/hooked.ts": "hooked\n" });
    merged(work, 21);
    plantHooks();
    const first = await reconcile();
    expect(JSON.parse(first.text).landed.completed).toEqual(["hooked"]);
    expect(existsSync(work.path)).toBe(false);
    expect(branch("toolroll/hooked")).toBeNull();
    expect(branch("toolroll-plan/hooked")).toBeNull();
    expect(existsSync(marker())).toBe(false);
  });

  test("c1: an fsmonitor command in the project's or the checkout's config keeps teardown waiting, and never runs", async () => {
    const work = await built("watched", { "src/watched.ts": "watched\n" });
    merged(work, 22);
    const candidate = (await landedResults(store, git, repo, root, NOW)).found[0]!;
    expect(recordLandedIntent(store, candidate, NOW, root).ok).toBe(true);
    const monitor = join(dir, "monitor.sh");
    script(monitor, "fsmonitor");
    sh(repo, ["config", "core.fsmonitor", monitor]);
    // Live as planted: plain git status runs it.
    sh(work.path, ["status", "--porcelain"]);
    expect(existsSync(marker())).toBe(true);
    rmSync(marker());
    plantHooks();
    // Discovery refuses too: nothing new is found while it is set.
    expect((await landedResults(store, git, repo, root, NOW)).found).toEqual([]);
    const steps = await finishLanded(store, pool, git, () => NOW);
    expect(steps.length).toBeGreaterThan(0);
    for (const step of steps) expect(step).toMatchObject({ outcome: "waits", why: "the project's git config sets core.fsmonitor, which can run a command" });
    expect(existsSync(work.path)).toBe(true);
    expect(branch("toolroll/watched")).toBe(work.head);
    expect(existsSync(marker())).toBe(false);

    // Only in the checkout's own config: its commands are refused, so it stays, and its branch waits behind it.
    sh(repo, ["config", "--unset", "core.fsmonitor"]);
    sh(repo, ["config", "extensions.worktreeConfig", "true"]);
    sh(work.path, ["config", "--worktree", "core.fsmonitor", monitor]);
    expect((await finishLanded(store, pool, git, () => NOW)).every(step => step.outcome === "waits")).toBe(true);
    expect(existsSync(work.path)).toBe(true);
    expect(branch("toolroll/watched")).toBe(work.head);
    expect(existsSync(marker())).toBe(false);

    // Taken out, the same teardown finishes, still without running anything planted.
    sh(work.path, ["config", "--worktree", "--unset", "core.fsmonitor"]);
    expect((await finishLanded(store, pool, git, () => NOW)).map(step => step.outcome)).toEqual(["removed", "removed", "removed"]);
    expect(existsSync(work.path)).toBe(false);
    expect(branch("toolroll/watched")).toBeNull();
    expect(existsSync(marker())).toBe(false);
  });

  test("c2: every teardown git command goes through the hardened helper, none through the pool's own runner", async () => {
    const work = await built("routed", { "src/routed.ts": "routed\n" });
    merged(work, 23);
    const poolRan: (readonly string[])[] = [];
    const plainPool = new WorktreePool(store, { root: poolRoot, runner: (file, args, options) => { poolRan.push(args); return run(file, args, options); } });
    clearGitLog();
    const candidate = (await landedResults(store, git, repo, root, NOW)).found[0]!;
    expect(recordLandedIntent(store, candidate, NOW, root).ok).toBe(true);
    expect((await finishLanded(store, plainPool, git, () => NOW)).map(step => step.outcome)).toEqual(["removed", "removed", "removed"]);
    expect(poolRan).toEqual([]);
    const calls = readGitLog();
    expect(calls.length).toBeGreaterThan(0);
    const listing = ["--no-optional-locks", "config", "--list", "--no-includes", "--show-scope", "-z"];
    for (const call of calls) {
      if (call.args[1] === "config") expect(call.args).toEqual(listing);
      else expect(call.args.slice(0, TEARDOWN_FLAGS.length + WRITE_VIEW_FLAGS.length)).toEqual([...TEARDOWN_FLAGS, ...WRITE_VIEW_FLAGS]);
      expect(call.env).toEqual({ GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" });
    }
    const stripFlags = (args: string[]) => {
      let i = 0;
      while (i < args.length) {
        if (args[i] === "--no-optional-locks") { i += 1; continue; }
        if (args[i] === "-c") { i += 2; continue; }
        break;
      }
      return args.slice(i);
    };
    const ran = calls.filter(call => call.args[1] !== "config").map(call => stripFlags(call.args));
    expect(ran).toContainEqual(["worktree", "remove", work.path]);
    expect(ran).toContainEqual(["update-ref", "--no-deref", "-d", "refs/heads/toolroll/routed", work.head]);
    expect(ran.some(args => args.includes("status"))).toBe(true);
  });

  test("c6: a project with no landed backlog runs zero git commands and creates no private Git directory", async () => {
    expect(hasLandedBacklog(store, repo)).toBe(false);
    clearGitLog();
    const countingRemotes = new RemoteMains(store, remoteRun, root);
    try {
      const result = await reconcileLanded(store, pool, git, countingRemotes, repo, root, () => NOW);
      expect(result).toEqual({ completed: [], steps: [] });
      expect(readGitLog()).toEqual([]);
      expect(existsSync(join(root, ".remote-mains"))).toBe(false);
    } finally {
      await countingRemotes.close();
    }

    // Once a settled result exists, backlog is true; after it lands and cleans up, backlog returns to false and runs zero git.
    const work = await built("done-once", { "src/once.ts": "once\n" });
    expect(hasLandedBacklog(store, repo)).toBe(true);
    merged(work, 44);
    const cleaned = await reconcile();
    expect(cleaned.code).toBe(EXIT.ok);
    expect(hasLandedBacklog(store, repo)).toBe(false);
    clearGitLog();
    const againRemotes = new RemoteMains(store, remoteRun, root);
    try {
      expect(await reconcileLanded(store, pool, git, againRemotes, repo, root, () => NOW)).toEqual({ completed: [], steps: [] });
      expect(readGitLog()).toEqual([]);
    } finally {
      await againRemotes.close();
    }
  });
});
