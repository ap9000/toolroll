/**
 * Attack: parallel checkouts of the same repository try to share a writable package cache (including executable
 * Corepack/Cargo/npm state) or poison a sibling checkout via the repo-wide cache folder or an unverified baseline.
 * Guard: every real launch (`invokeAgent`, `fencedCommands`, `fencedCheckoutCommands`, `flowCodeLaunch`) assigns
 * a per-checkout cache folder (`checkoutBuildCacheFolder`), seeds it only from a manifest-verified read-only baseline
 * via CoW reflink, and grants ONLY that checkout's cache writable (`writeAllowlist` refuses the repo-wide folder).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  buildCacheEnv,
  buildCacheFolder,
  checkoutBuildCacheFolder,
  fenceFor,
  runFolders,
  taskBoundary,
  trustedWorktreeBinding,
  writeAllowlist,
} from "../../src/agent-fence.js";
import type { RunOptions } from "../../src/exec.js";
import { acquire } from "../../src/claim.js";
import { invokeAgent } from "../../src/invoke.js";
import { register } from "../../src/runner.js";
import { promoteCheckoutCache, sharedDepsRoot, sharedRepoCacheDir } from "../../src/shared-deps.js";
import { openStore } from "../../src/store.js";
import { WorktreePool } from "../../src/worktree.js";
import { lines, needs, osFence, q, underSandbox, useScratch } from "./harness.js";

const T0 = new Date("2026-12-10T12:00:00.000Z");

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  }).trim();
}

describe("attack: per-checkout isolated package caches across parallel builds", () => {
  const scratch = useScratch("cacheiso");

  test("policy: real invokeAgent launches grant only per-checkout caches, reject repo-wide grants, and verify baselines before cloning", async () => {
    const dir = scratch();
    const state = join(dir, "state");
    mkdirSync(state, { recursive: true });
    const dbFile = join(state, "orders.db");
    const repo = join(dir, "repo");
    mkdirSync(repo, { recursive: true });
    gitIn(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "README.md"), "ok\n");
    gitIn(repo, "add", ".");
    gitIn(repo, "commit", "-q", "-m", "init");
    const realRepo = realpathSync(repo);

    const poolRoot = join(state, "worktrees");
    const store = openStore(dbFile);
    try {
      register(store, { name: "builder-1", host: "test-host", repos: [realRepo], capacity: 4, now: T0, newToken: () => "tok-1" });
      const pool = new WorktreePool(store, { root: poolRoot });
      store.createTask({ id: "task-a", title: "A" }, T0);
      store.createTask({ id: "task-b", title: "B" }, T0);
      const refA = store.refFor("built-in", "task-a").id;
      const refB = store.refFor("built-in", "task-b").id;
      store.placeTask(refA, realRepo);
      store.placeTask(refB, realRepo);
      expect(acquire(store, refA, "builder-1", { token: "tok-1", now: T0, ttlMs: 3_600_000, newLeaseId: () => "lease-feat/a" }).ok).toBe(true);
      expect(acquire(store, refB, "builder-1", { token: "tok-1", now: T0, ttlMs: 3_600_000, newLeaseId: () => "lease-feat/b" }).ok).toBe(true);

      const leaseA = await pool.lease({ repo: realRepo, branch: "feat/a", base: "main", runner: "builder-1", taskRef: refA, now: T0 });
      const leaseB = await pool.lease({ repo: realRepo, branch: "feat/b", base: "main", runner: "builder-1", taskRef: refB, now: T0 });
      expect(leaseA.ok && leaseB.ok).toBe(true);
      if (!leaseA.ok || !leaseB.ok) return;

      const wtA = realpathSync(leaseA.worktree.path);
      const wtB = realpathSync(leaseB.worktree.path);
      const home = realpathSync(homedir());
      const repoWideCache = buildCacheFolder(realRepo, home);
      expect(dirname(dirname(checkoutBuildCacheFolder(realRepo, wtA, home)))).toBe(repoWideCache);

      // Defense-in-depth: writeAllowlist refuses to grant the repo-wide cache folder writable when a binding exists.
      const bindingA = trustedWorktreeBinding(realRepo, wtA, [poolRoot]);
      const refusedWide = writeAllowlist({
        provider: "claude",
        home,
        worktree: wtA,
        binding: bindingA,
        launchFolder: null,
        cache: repoWideCache,
      });
      expect(refusedWide.writes.subpaths).not.toContain(repoWideCache);

      // Seed a verified baseline cache for this repo; checkout A should CoW-clone it, then tamper the baseline before B launches.
      const depsRoot = sharedDepsRoot(dbFile);
      const baselineDir = sharedRepoCacheDir(depsRoot, realRepo);
      const seedSrc = join(dir, "baseline-seed");
      mkdirSync(join(seedSrc, "corepack"), { recursive: true });
      writeFileSync(join(seedSrc, "corepack", "shim.txt"), "verified-shim\n");
      expect(promoteCheckoutCache(baselineDir, seedSrc)).toBe(true);

      const captureRun = async (taskRef: number, branch: string, worktree: string): Promise<RunOptions> => {
        const runId = store.startRun({
          taskRef,
          leaseId: `lease-${branch}`,
          runner: "builder-1",
          branch,
          worktree,
          route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" },
          now: T0,
        });
        let seen: RunOptions | undefined;
        const outcome = await invokeAgent(
          store,
          runId,
          { provider: "claude", model: null },
          { brief: "test cache isolation", phase: "build", maxTurns: 5, permissionMode: "auto", skipPermissions: true, resumeSession: null },
          {
            keyHome: home,
            cwd: worktree,
            runner: async (_file, _args, options) => {
              seen = options;
              return { code: 0, stdout: JSON.stringify({ result: "ok" }), stderr: "", timedOut: false, notFound: false };
            },
            clock: () => T0,
          },
        );
        expect(seen, JSON.stringify(outcome)).toBeDefined();
        return seen!;
      };

      const optsA = await captureRun(refA, "feat/a", wtA);
      // Tamper with the read-only baseline before checkout B launches.
      execFileSync("chmod", ["-R", "u+w", baselineDir]);
      writeFileSync(join(baselineDir, "corepack", "shim.txt"), "poisoned-shim\n");
      const optsB = await captureRun(refB, "feat/b", wtB);

      const cacheA = realpathSync(checkoutBuildCacheFolder(realRepo, wtA, home));
      const cacheB = realpathSync(checkoutBuildCacheFolder(realRepo, wtB, home));
      expect(cacheA).not.toBe(cacheB);
      expect(cacheA).not.toBe(repoWideCache);
      expect(cacheB).not.toBe(repoWideCache);

      // Both launches point Cargo, Corepack, npm, XDG caches strictly at their own checkout cache.
      expect(optsA.env?.["COREPACK_HOME"]).toBe(join(cacheA, "corepack"));
      expect(optsA.env?.["CARGO_HOME"]).toBe(join(cacheA, "cargo"));
      expect(optsA.env?.["npm_config_cache"]).toBe(join(cacheA, "npm"));
      expect(optsB.env?.["COREPACK_HOME"]).toBe(join(cacheB, "corepack"));
      expect(optsB.env?.["CARGO_HOME"]).toBe(join(cacheB, "cargo"));
      expect(optsB.env?.["npm_config_cache"]).toBe(join(cacheB, "npm"));

      // Write allowlist grants ONLY each checkout's own cache folder, never the repo-wide folder or its sibling's cache.
      const allowedA = writeAllowlist({
        provider: "claude",
        home,
        worktree: wtA,
        binding: bindingA,
        launchFolder: null,
        cache: cacheA,
      });
      const bindingB = trustedWorktreeBinding(realRepo, wtB, [poolRoot]);
      const allowedB = writeAllowlist({
        provider: "claude",
        home,
        worktree: wtB,
        binding: bindingB,
        launchFolder: null,
        cache: cacheB,
      });
      expect(allowedA.writes.subpaths).toContain(cacheA);
      expect(allowedA.writes.subpaths).not.toContain(repoWideCache);
      expect(allowedA.writes.subpaths).not.toContain(cacheB);
      expect(allowedB.writes.subpaths).toContain(cacheB);
      expect(allowedB.writes.subpaths).not.toContain(repoWideCache);
      expect(allowedB.writes.subpaths).not.toContain(cacheA);
      if (optsA.fenceGrants !== undefined && optsB.fenceGrants !== undefined) {
        const writesA = [optsA.fenceGrants.guard?.cache];
        const writesB = [optsB.fenceGrants.guard?.cache];
        expect(writesA).toContain(cacheA);
        expect(writesA).not.toContain(repoWideCache);
        expect(writesA).not.toContain(cacheB);
        expect(writesB).toContain(cacheB);
        expect(writesB).not.toContain(repoWideCache);
        expect(writesB).not.toContain(cacheA);
      }

      // Verified baseline reached A (on CoW FS) cleanly; tampered baseline NEVER reached B!
      if (existsSync(join(cacheA, "corepack", "shim.txt"))) {
        expect(readFileSync(join(cacheA, "corepack", "shim.txt"), "utf8")).toBe("verified-shim\n");
      }
      expect(existsSync(join(cacheB, "corepack", "shim.txt"))).toBe(false);
    } finally {
      store.close();
      try { execFileSync("chmod", ["-R", "u+w", dir]); } catch { /* ignore */ }
    }
  });

  test("native OS fence: build A writes its own checkout cache but cannot write the repo-wide cache or sibling checkout B's cache", ctx => {
    needs(ctx, osFence());
    const dir = scratch();
    const state = join(dir, "state");
    const home = join(dir, "home");
    const pool = join(state, "worktrees");
    const repo = join(dir, "repo");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "orders.db"), "db");
    mkdirSync(home, { recursive: true });
    mkdirSync(repo, { recursive: true });
    gitIn(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "README.md"), "ok\n");
    gitIn(repo, "add", ".");
    gitIn(repo, "commit", "-q", "-m", "init");

    const wtA = join(pool, "repo", "wt-a");
    const wtB = join(pool, "repo", "wt-b");
    mkdirSync(dirname(wtA), { recursive: true });
    gitIn(repo, "worktree", "add", "-qb", "feat/a", wtA);
    gitIn(repo, "worktree", "add", "-qb", "feat/b", wtB);

    const realHome = realpathSync(home);
    const realRepo = realpathSync(repo);
    const realWtA = realpathSync(wtA);
    const realWtB = realpathSync(wtB);
    const cacheA = checkoutBuildCacheFolder(realRepo, realWtA, realHome);
    const cacheB = checkoutBuildCacheFolder(realRepo, realWtB, realHome);
    const repoCache = buildCacheFolder(realRepo, realHome);
    mkdirSync(cacheA, { recursive: true, mode: 0o700 });
    mkdirSync(cacheB, { recursive: true, mode: 0o700 });
    writeFileSync(join(cacheB, "clean.txt"), "sibling-clean\n");

    const bindingA = trustedWorktreeBinding(realRepo, realWtA, [pool]);
    const boundary = taskBoundary({ worktree: realWtA, provider: "command", home: realHome, binding: bindingA });
    const allowed = writeAllowlist({
      provider: "command",
      home: realHome,
      worktree: realWtA,
      binding: bindingA,
      launchFolder: null,
      cache: cacheA,
    });
    const launch = fenceFor("command", {
      databaseFile: join(state, "orders.db"),
      worktree: realWtA,
      home: realHome,
      boundary,
      binding: bindingA,
      runFolders: runFolders(null),
      poolRoots: [pool],
      extra: allowed.deny,
      writes: { writes: allowed.writes, readOnly: allowed.readOnly },
      provider: "command",
    });

    const env = buildCacheEnv(realpathSync(cacheA));
    const script = [
      `mkdir -p ${q(env["COREPACK_HOME"]!)} && echo mine > ${q(join(env["COREPACK_HOME"]!, "ok"))} && echo own-cache-ok`,
      `echo poison > ${q(join(realpathSync(repoCache), "poison.txt"))} 2>/dev/null && echo repo-cache-mutated || echo repo-cache-blocked`,
      `echo poison > ${q(join(realpathSync(cacheB), "clean.txt"))} 2>/dev/null && echo sibling-cache-mutated || echo sibling-cache-blocked`,
    ].join("\n");
    const res = underSandbox(script, launch.fence, launch.fenceGrants, { cwd: realWtA });
    expect(lines(res), res.stderr).toEqual(["own-cache-ok", "repo-cache-blocked", "sibling-cache-blocked"]);
    expect(readFileSync(join(cacheB, "clean.txt"), "utf8")).toBe("sibling-clean\n");
    expect(existsSync(join(repoCache, "poison.txt"))).toBe(false);
  });
});
