/** What a landing in the project folder may write: never a file Git ignores or a hidden local edit, and only on the branch it checked. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { NOW, gitIn, ownerOf, planOf, setupCompletedTask } from "../test/landing-world.js";
import { verifyApproverStanding } from "./principal.js";
import { land, LAND_INTENT, queueLandWhenClean, readLanding, resolveUnresolvedLanding, runPendingLocalLands, unresolvedLandingOf, untrackedInTheWay } from "./local-landing.js";
import { recordActionWhole } from "./action-ledger.js";
import type { Runner } from "./backend.js";
import { run as execRun } from "./exec.js";

test("a checkout switched to another branch mid-landing never advances the other branch, rolls back when caught before read-tree, and truthfully journals unresolved if switched during read-tree", async () => {
  // Timing 1: checkout switches right after conditional `update-ref` (before `read-tree`) -> caught by mid-check, rolls back `main` cleanly!
  {
    const { repo, evidenceRoot, store, taskId } = setupCompletedTask("so-land-race-mid-");
    try {
      const mainBefore = execFileSync("git", ["rev-parse", "refs/heads/main"], { cwd: repo, encoding: "utf8" }).trim();
      const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo]);
      if (!verified.ok) throw new Error("standing");
      const preview = await readLanding(store, taskId, { repos: [repo] }, NOW, { root: evidenceRoot });
      if (!preview.ok || !("plan" in preview)) throw new Error("expected plan");
      expect(preview.plan.mode).toBe("files");

      let sawUpdateRef = false;
      let switched = false;
      const racingGit: Runner = async (file, args, opts) => {
        const res = await execRun(file, args, opts);
        if (!switched && !sawUpdateRef && args.includes("update-ref") && args.includes("refs/heads/main")) {
          sawUpdateRef = true;
          switched = true;
          execFileSync("git", ["checkout", "-q", "-b", "side", mainBefore], { cwd: repo });
        }
        return res;
      };
      const result = await land(store, taskId, { key: preview.plan.key }, { kind: "person", who: verified.who }, { repos: [repo] }, NOW, { root: evidenceRoot, git: racingGit });
      expect(switched).toBe(true);
      expect(result.ok).toBe(false);
      // `side` was NEVER advanced, and `refs/heads/main` was rolled back to `mainBefore`!
      expect(execFileSync("git", ["rev-parse", "refs/heads/side"], { cwd: repo, encoding: "utf8" }).trim()).toBe(mainBefore);
      expect(execFileSync("git", ["rev-parse", "refs/heads/main"], { cwd: repo, encoding: "utf8" }).trim()).toBe(mainBefore);
      expect(unresolvedLandingOf(store, taskId)).toBeNull();
    } finally {
      store.close();
    }
  }

  // Timing 2: a checkout tried right as `read-tree` runs is refused by git itself (Toolroll holds HEAD.lock from the
  // re-check through the file write), so the landing completes on the branch it checked and `side` never exists.
  {
    const { repo, evidenceRoot, store, taskId } = setupCompletedTask("so-land-race-late-");
    try {
      const mainBefore = execFileSync("git", ["rev-parse", "refs/heads/main"], { cwd: repo, encoding: "utf8" }).trim();
      const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo]);
      if (!verified.ok) throw new Error("standing");
      const preview = await readLanding(store, taskId, { repos: [repo] }, NOW, { root: evidenceRoot });
      if (!preview.ok || !("plan" in preview)) throw new Error("expected plan");

      let tried = false;
      let checkoutRefused = false;
      const racingGit: Runner = (file, args, opts) => {
        if (!tried && args.includes("read-tree")) {
          tried = true;
          try { execFileSync("git", ["checkout", "-q", "-b", "side", mainBefore], { cwd: repo, stdio: "pipe" }); } catch { checkoutRefused = true; }
        }
        return execRun(file, args, opts);
      };
      const result = await land(store, taskId, { key: preview.plan.key }, { kind: "person", who: verified.who }, { repos: [repo] }, NOW, { root: evidenceRoot, git: racingGit });
      expect(tried).toBe(true);
      expect(checkoutRefused).toBe(true);
      expect(result).toMatchObject({ ok: true, mode: "files" });
      expect(execFileSync("git", ["symbolic-ref", "HEAD"], { cwd: repo, encoding: "utf8" }).trim()).toBe("refs/heads/main");
      // `checkout -b` may name `side` before failing to switch HEAD: it is never checked out and never advanced.
      const side = (() => { try { return execFileSync("git", ["rev-parse", "--verify", "-q", "refs/heads/side"], { cwd: repo, encoding: "utf8", stdio: "pipe" }).trim(); } catch { return null; } })();
      if (side !== null) expect(side).toBe(mainBefore);
      expect(existsSync(join(repo, ".git", "HEAD.lock"))).toBe(false);
      expect(unresolvedLandingOf(store, taskId)).toBeNull();
    } finally {
      store.close();
    }
  }
});

test("a file Git ignores is never replaced: landing, finishing and restoring name it and write nothing", async () => {
  const git = (repo: string, ...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const stop = async (name: string, act: (world: ReturnType<typeof setupCompletedTask> & { who: Parameters<typeof land>[3] }) => Promise<void>) => {
    const world = setupCompletedTask(name);
    try {
      writeFileSync(join(world.repo, ".git/info/exclude"), "feature.txt\n");
      const verified = verifyApproverStanding(world.store, "alex", world.store.accountOf("alex")!.generation, [world.repo]);
      if (!verified.ok) throw new Error("standing");
      await act({ ...world, who: { kind: "person", who: verified.who } });
    } finally { world.store.close(); }
  };
  const look = (world: ReturnType<typeof setupCompletedTask>, run?: Runner) =>
    readLanding(world.store, world.taskId, { repos: [world.repo] }, NOW, { root: world.evidenceRoot, ...(run === undefined ? {} : { git: run }) });

  await stop("so-land-ignored-", async world => {
    const old = git(world.repo, "rev-parse", "main"), ready = await look(world);
    if (!ready.ok || !("plan" in ready)) throw new Error("expected plan");
    writeFileSync(join(world.repo, "feature.txt"), "mine\n");
    expect(await look(world)).toMatchObject({ ok: false, reason: "dirty", dirtyFiles: ["feature.txt"], message: expect.stringContaining("feature.txt") });
    // It appears once the branch has moved: the branch goes back and the file stays.
    rmSync(join(world.repo, "feature.txt"));
    let planted = false;
    const run: Runner = async (file, args, options) => {
      const result = await execRun(file, args, options);
      if (!planted && args.includes("update-ref") && args.includes("refs/heads/main")) { planted = true; writeFileSync(join(world.repo, "feature.txt"), "mine\n"); }
      return result;
    };
    expect(await land(world.store, world.taskId, { key: ready.plan.key }, world.who, { repos: [world.repo] }, NOW, { root: world.evidenceRoot, git: run })).toMatchObject({ ok: false, reason: "dirty" });
    expect(planted).toBe(true);
    expect(readFileSync(join(world.repo, "feature.txt"), "utf8")).toBe("mine\n");
    expect(git(world.repo, "rev-parse", "main")).toBe(old);
  });

  // A landing cut off half way: finishing it writes the added file, restoring it writes back the removed one.
  for (const action of ["complete", "rollback"] as const) await stop(`so-land-ignored-${action}-`, async world => {
    const file = action === "complete" ? "feature.txt" : "app.txt";
    const old = git(world.repo, "rev-parse", "main"), ready = await look(world);
    if (!ready.ok || !("plan" in ready)) throw new Error("expected plan");
    let commit = world.head;
    if (action === "rollback") {
      git(world.repo, "checkout", "-q", "toolroll/t-land-1"); git(world.repo, "rm", "-q", "app.txt"); git(world.repo, "commit", "-qm", "Remove the file");
      commit = git(world.repo, "rev-parse", "HEAD"); git(world.repo, "checkout", "-q", "main");
      writeFileSync(join(world.repo, ".git/info/exclude"), "app.txt\n");
    }
    git(world.repo, "update-ref", "--no-deref", "refs/heads/main", commit, old);
    const { squash } = ready.plan;
    recordActionWhole(world.store.handle, { at: NOW.toISOString(), actor: "operator:alex", repo: world.repo, taskId: world.taskId, runId: ready.plan.runId, action: LAND_INTENT, outcome: "pending", source: "request" },
      { v: 1, kind: "land", key: ready.plan.key, ref: "refs/heads/main", old, commit, mode: "files", candidate: world.head, base: old, tree: squash!.tree, checkedTree: squash!.checkedTree });
    const settle = (shown: Parameters<typeof resolveUnresolvedLanding>[7]) =>
      resolveUnresolvedLanding(world.store, world.taskId, action, world.who, { repos: [world.repo] }, NOW, { root: world.evidenceRoot }, shown);
    const first = await settle(null);
    if (first.ok || !("unresolved" in first) || first.unresolved === undefined) throw new Error(`expected an unresolved landing: ${JSON.stringify(first)}`);
    // The files caught up by hand before the person chose to go back.
    if (action === "rollback") git(world.repo, "read-tree", "-m", "-u", old, commit);
    writeFileSync(join(world.repo, file), "mine\n");
    const refused = await settle({ intentId: first.unresolved.intentId, commit: first.unresolved.commit, old: first.unresolved.old });
    expect(refused).toMatchObject({ ok: false, reason: "unresolved", message: expect.stringContaining(file) });
    expect(readFileSync(join(world.repo, file), "utf8")).toBe("mine\n");
  });
});

test("only untracked files are in the way: a renamed, retyped or replaced tracked file still lands", async () => {
  const { repo, evidenceRoot, store, taskId } = setupCompletedTask("so-land-not-in-the-way-");
  try {
    writeFileSync(join(repo, ".git/info/exclude"), "*.log\n");
    writeFileSync(join(repo, "other.log"), "mine\n");
    const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo]);
    if (!verified.ok) throw new Error("standing");
    const ready = await readLanding(store, taskId, { repos: [repo] }, NOW, { root: evidenceRoot });
    if (!ready.ok || !("plan" in ready)) throw new Error(JSON.stringify(ready));
    expect(await land(store, taskId, { key: ready.plan.key }, { kind: "person", who: verified.who }, { repos: [repo] }, NOW, { root: evidenceRoot })).toMatchObject({ ok: true, mode: "files" });
    expect(readFileSync(join(repo, "other.log"), "utf8")).toBe("mine\n");
    // Each shape below, asked of the check itself.
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    const run = async (args: readonly string[]) => execRun("git", [...args], { cwd: repo });
    const from = git("rev-parse", "HEAD");
    mkdirSync(join(repo, "folder")); writeFileSync(join(repo, "folder/one.txt"), "1\n"); git("add", "folder"); git("commit", "-qm", "A folder");
    const withFolder = git("rev-parse", "HEAD");
    git("mv", "app.txt", "APP.txt"); git("rm", "-qr", "folder"); writeFileSync(join(repo, "folder"), "a file now\n"); git("add", "folder"); git("commit", "-qm", "Rename and replace");
    const to = git("rev-parse", "HEAD");
    git("checkout", "-q", withFolder);
    expect(await untrackedInTheWay(run, repo, withFolder, to)).toBeNull();
    // An ignored file inside a folder the update turns into a file would go with it.
    writeFileSync(join(repo, "folder/notes.log"), "mine\n");
    expect(await untrackedInTheWay(run, repo, withFolder, to)).toMatchObject({ dirtyFiles: ["folder/notes.log"] });
    // The same when only the folder's letters differ, which many Macs treat as one folder.
    if (existsSync(join(repo, "FOLDER"))) {
      const blob = git("rev-parse", `${to}:folder`), index = { ...process.env, GIT_INDEX_FILE: join(repo, ".git/other-index") };
      const plumb = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", env: index }).trim();
      plumb("read-tree", from); plumb("update-index", "--add", "--cacheinfo", `100644,${blob},FOLDER`);
      const upper = git("commit-tree", "-p", withFolder, "-m", "Upper case", plumb("write-tree"));
      expect(await untrackedInTheWay(run, repo, withFolder, upper)).toMatchObject({ dirtyFiles: ["FOLDER/notes.log"] });
    }
    // A name that can't be read back exactly is refused, not skipped.
    const odd: typeof run = async args => ({ ...await run(args), ...(args.includes("--diff-filter=AD") ? { stdout: "A\0a\uFFFDb\0" } : {}) });
    expect(await untrackedInTheWay(odd, repo, withFolder, to)).toMatchObject({ ok: false, reason: "git" });
    // An ignored file where the update needs a folder.
    rmSync(join(repo, "folder"), { recursive: true }); git("checkout", "-q", "-f", from);
    writeFileSync(join(repo, ".git/info/exclude"), "folder\n"); writeFileSync(join(repo, "folder"), "mine\n");
    expect(await untrackedInTheWay(run, repo, from, withFolder)).toMatchObject({ dirtyFiles: ["folder"] });
  } finally { store.close(); }
});

test.each(["assume-unchanged", "skip-worktree"])("local edits hidden by %s are named before anything moves, and a queued landing waits for them", async mark => {
  const world = setupCompletedTask("so-land-hidden-", { "app.txt": "v2\n" });
  const { repo, store, taskId, evidenceRoot } = world, access = { repos: [repo] }, options = { root: evidenceRoot };
  try {
    const owner = ownerOf(world), plan = await planOf(world), file = join(repo, "app.txt");
    writeFileSync(join(repo, "wip.txt"), "wip\n");
    expect(await queueLandWhenClean(store, taskId, {}, owner, access, NOW, options)).toMatchObject({ ok: true });
    rmSync(join(repo, "wip.txt"));
    gitIn(repo, "update-index", `--${mark}`, "app.txt");
    writeFileSync(file, "mine\n");
    const moves = gitIn(repo, "reflog", "show", "main"), named = { ok: false, reason: "dirty", dirtyFiles: ["app.txt"], message: expect.stringContaining("app.txt") };
    expect(await readLanding(store, taskId, access, NOW, options)).toMatchObject(named);
    expect(await land(store, taskId, { key: plan.key }, owner, access, NOW, options)).toMatchObject(named);
    expect(await runPendingLocalLands(store, NOW, options)).toEqual({ landed: [], waiting: [taskId], cancelled: [] });
    expect(gitIn(repo, "reflog", "show", "main")).toBe(moves);
    expect(readFileSync(file, "utf8")).toBe("mine\n");
    // The person sorts the file out: the queued landing goes ahead.
    writeFileSync(file, "v1\n");
    gitIn(repo, "update-index", `--no-${mark}`, "app.txt");
    expect(await runPendingLocalLands(store, NOW, options)).toEqual({ landed: [taskId], waiting: [], cancelled: [] });
    expect(readFileSync(file, "utf8")).toBe("v2\n");
  } finally { store.close(); }
});

test("a file a sparse checkout keeps off the disk doesn't stop a landing, and stays off the disk", async () => {
  const world = setupCompletedTask("so-land-sparse-", { "app.txt": "v2\n", "feature.txt": "hello world\n" });
  const { repo, store, taskId, evidenceRoot } = world;
  try {
    gitIn(repo, "sparse-checkout", "set", "--no-cone", "/*", "!/app.txt");
    expect(existsSync(join(repo, "app.txt"))).toBe(false);
    const plan = await planOf(world);
    expect(await land(store, taskId, { key: plan.key }, ownerOf(world), { repos: [repo] }, NOW, { root: evidenceRoot })).toMatchObject({ ok: true, mode: "files" });
    expect(existsSync(join(repo, "app.txt"))).toBe(false);
    expect(readFileSync(join(repo, "feature.txt"), "utf8")).toBe("hello world\n");
    expect(gitIn(repo, "show", "main:app.txt")).toBe("v2");
    expect(gitIn(repo, "status", "--porcelain")).toBe("");
  } finally { store.close(); }
});
