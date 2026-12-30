import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { linuxFenceAvailable, macosFenceAvailable } from "./agent-fence.js";
import { build, launchInlineCheck } from "./builder.js";
import { currentMachineId } from "./machine-identity.js";
import {
  allocateCheckoutResources,
  checkoutResourceEnv,
  checkoutResourcesRegistryPath,
  checkoutResourcesSidecarPath,
  DB_DIR_PREFIX,
  deriveCheckoutDbName,
  PORT_POOL_END,
  PORT_POOL_START,
  PORT_RANGE_SIZE,
  pruneStaleCheckoutResources,
  readVerifiedCheckoutResources,
  releaseCheckoutResources,
  trustedCheckoutDbDir,
} from "./checkout-resources.js";
import { acquire } from "./claim.js";
import { lockCheckout } from "./git-views.js";
import { run, type RunOptions } from "./exec.js";
import { fencedCommands } from "./invoke.js";
import { legOf, routeDigestOf } from "./phase-routing.js";
import { register } from "./runner.js";
import { addApprover, approve, propose, type ExecutionProfile } from "./scope.js";
import { openStore } from "./store.js";
import { reserveCheckout, WorktreePool, worktreePath } from "./worktree.js";

const FENCED = macosFenceAvailable() || linuxFenceAvailable();
const T0 = new Date("2026-12-10T12:00:00Z");

const dirs: string[] = [];
function scratch(prefix = "so-res-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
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

function initRepo(dir: string): string {
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  // The build's own commit reads the repository's identity (CI has no global one).
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.invalid");
  writeFileSync(join(repo, "README.md"), "hello\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("per-checkout port and database isolation", () => {
  test("deriveCheckoutDbName produces SQL-safe deterministic identifiers derived from task id", () => {
    const a = deriveCheckoutDbName({ worktree: "/tmp/pool/wt-a", taskId: "TASK-42/fix Auth!!", branch: "feat/auth" });
    const b = deriveCheckoutDbName({ worktree: "/tmp/pool/wt-b", taskId: "TASK-42/fix Auth!!", branch: "feat/auth" });
    const same = deriveCheckoutDbName({ worktree: "/tmp/pool/wt-a", taskId: "TASK-42/fix Auth!!", branch: "feat/auth" });
    expect(a).toBe(same);
    expect(a).not.toBe(b);
    expect(a).toMatch(/^tr_task_42_fix_auth_[0-9a-f]{8}$/);
    expect(a.length).toBeLessThanOrEqual(63);

    const long = deriveCheckoutDbName({
      worktree: "/tmp/pool/wt-long",
      taskId: "a".repeat(200) + "; DROP TABLE users;--",
      branch: "feat/x",
    });
    expect(long).toMatch(/^tr_[a-z0-9_]+_[0-9a-f]{8}$/);
    expect(long.length).toBeLessThanOrEqual(63);
  });

  test("a failed allocation leaves no new branch or checkout and the same request can retry", async () => {
    const dir = scratch();
    const repo = initRepo(dir);
    const root = join(dir, "worktrees");
    const store = openStore(join(dir, "state.db"));
    try {
      const runner = "builder";
      register(store, { name: runner, host: hostname(), now: T0 });
      const pool = new WorktreePool(store, { root });
      const request = { repo, branch: "feat/retry", base: "main", runner, now: T0 };
      const target = worktreePath(root, repo, request.branch);
      // Simulate a registry write failure without disabling the checkout reservation.
      const registry = checkoutResourcesRegistryPath(root);
      mkdirSync(registry, { recursive: true });
      expect(await pool.lease(request)).toMatchObject({ ok: false, reason: "reservation" });
      expect(store.getWorktree(target)).toBeNull();
      expect(existsSync(target)).toBe(false);
      expect(git(repo, "branch", "--list", request.branch)).toBe("");
      expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(target);
      rmSync(registry, { recursive: true });
      expect(await pool.lease(request)).toMatchObject({ ok: true, created: true });
      await pool.release(target, T0);
    } finally {
      store.close();
    }
  });

  test("a pending checkout keeps its allocation until Git finishes, then releases it on failure", async () => {
    const dir = scratch();
    const repo = initRepo(dir);
    const root = join(dir, "worktrees");
    const branch = "feat/pending";
    const worktree = worktreePath(root, repo, branch);
    const release = await reserveCheckout(worktree);
    if (release === null) throw new Error("checkout reservation failed");
    try {
      const result = await allocateCheckoutResources({ poolRoot: root, worktree, branch });
      if (!result.ok) throw new Error(result.message);
      expect(existsSync(worktree)).toBe(false);
      expect((await pruneStaleCheckoutResources(root)).reclaimed).toEqual([]);
      expect(readVerifiedCheckoutResources(worktree)?.token).toBe(result.resources.token);
      await releaseCheckoutResources(root, worktree, result.resources.token);
    } finally {
      await release();
    }
    const store = openStore(join(dir, "state.db"));
    try {
      const runner = "builder";
      register(store, { name: runner, host: hostname(), now: T0 });
      const pool = new WorktreePool(store, { root });
      git(repo, "branch", branch);
      const original = git(repo, "rev-parse", branch);
      expect(await pool.lease({ repo, branch, base: "main", runner, now: T0 })).toMatchObject({ ok: false, reason: "git" });
      expect(git(repo, "rev-parse", branch)).toBe(original);
      expect(existsSync(checkoutResourcesSidecarPath(worktree))).toBe(false);
      expect(JSON.parse(readFileSync(checkoutResourcesRegistryPath(root), "utf8")).entries).toEqual({});
    } finally {
      store.close();
    }
  });

  test("parallel WorktreePool leases get disjoint port ranges and isolated SQLite databases, freed on release", async () => {
    const dir = scratch();
    const repo = initRepo(dir);
    const poolRoot = join(dir, "worktrees");
    const store = openStore(join(dir, "state.db"));
    try {
      register(store, { name: "builder-1", host: hostname(), repos: [repo], capacity: 4, now: T0 });
      store.createTask({ id: "task-alpha", title: "Alpha" }, T0);
      store.createTask({ id: "task-beta", title: "Beta" }, T0);
      store.createTask({ id: "task-gamma", title: "Gamma" }, T0);
      const refA = store.refFor("built-in", "task-alpha").id;
      const refB = store.refFor("built-in", "task-beta").id;
      const refC = store.refFor("built-in", "task-gamma").id;

      const pool = new WorktreePool(store, { root: poolRoot });
      const [lA, lB, lC] = await Promise.all([
        pool.lease({ repo, branch: "feat/alpha", base: "main", runner: "builder-1", taskRef: refA, now: T0 }),
        pool.lease({ repo, branch: "feat/beta", base: "main", runner: "builder-1", taskRef: refB, now: T0 }),
        pool.lease({ repo, branch: "feat/gamma", base: "main", runner: "builder-1", taskRef: refC, now: T0 }),
      ]);
      expect(lA.ok && lB.ok && lC.ok).toBe(true);
      if (!lA.ok || !lB.ok || !lC.ok) return;

      const list = [lA.resources!, lB.resources!, lC.resources!];
      for (const res of list) {
        expect(res).toBeDefined();
        expect(res.portBase).toBeGreaterThanOrEqual(PORT_POOL_START);
        expect(res.portEnd).toBeLessThanOrEqual(PORT_POOL_END);
        expect(res.portCount).toBe(PORT_RANGE_SIZE);
        expect(res.portEnd).toBe(res.portBase + PORT_RANGE_SIZE - 1);
        expect(existsSync(res.dbDir)).toBe(true);
        expect(basename(res.dbDir).startsWith(DB_DIR_PREFIX)).toBe(true);
        expect(dirname(res.sqliteFile)).toBe(res.dbDir);
        expect(trustedCheckoutDbDir(res)).toBe(res.dbDir);
        if (process.platform !== "win32") {
          expect(statSync(res.dbDir).mode & 0o777).toBe(0o700);
        }
      }
      expect(lA.resources!.dbName).toMatch(/^tr_task_alpha_[0-9a-f]{8}$/);
      expect(lB.resources!.dbName).toMatch(/^tr_task_beta_[0-9a-f]{8}$/);
      expect(lC.resources!.dbName).toMatch(/^tr_task_gamma_[0-9a-f]{8}$/);

      // All three port ranges must be completely disjoint.
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const a = list[i]!;
          const b = list[j]!;
          expect(a.portEnd < b.portBase || b.portEnd < a.portBase).toBe(true);
          expect(a.dbDir).not.toBe(b.dbDir);
          expect(a.sqliteFile).not.toBe(b.sqliteFile);
          expect(a.dbName).not.toBe(b.dbName);
        }
      }

      // Parallel TCP binds + parallel SQLite DB writes succeed with zero collisions.
      const bindServer = (port: number) =>
        new Promise<ReturnType<typeof createServer>>((resolve, reject) => {
          const srv = createServer();
          srv.once("error", reject);
          srv.listen(port, "127.0.0.1", () => resolve(srv));
        });
      const srvA = await bindServer(lA.resources!.portBase);
      const srvB = await bindServer(lB.resources!.portBase);
      try {
        const dbA = new DatabaseSync(lA.resources!.sqliteFile);
        const dbB = new DatabaseSync(lB.resources!.sqliteFile);
        try {
          dbA.exec("CREATE TABLE items (v TEXT); INSERT INTO items VALUES ('alpha')");
          dbB.exec("CREATE TABLE items (v TEXT); INSERT INTO items VALUES ('beta')");
          expect((dbA.prepare("SELECT v FROM items").get() as { v: string }).v).toBe("alpha");
          expect((dbB.prepare("SELECT v FROM items").get() as { v: string }).v).toBe("beta");
        } finally {
          dbA.close();
          dbB.close();
        }
      } finally {
        await new Promise<void>(resolve => srvA.close(() => resolve()));
        await new Promise<void>(resolve => srvB.close(() => resolve()));
      }

      // Releasing checkout A frees its port range and removes its isolated DB dir, without touching B or C.
      const dbDirA = lA.resources!.dbDir;
      const released = await pool.release(lA.worktree.path, new Date(T0.getTime() + 1_000));
      expect(released.ok).toBe(true);
      expect(existsSync(dbDirA)).toBe(false);
      expect(existsSync(checkoutResourcesSidecarPath(lA.worktree.path))).toBe(false);
      expect(readVerifiedCheckoutResources(lA.worktree.path)).toBeNull();

      expect(existsSync(lB.resources!.dbDir)).toBe(true);
      expect(readVerifiedCheckoutResources(lB.worktree.path)?.portBase).toBe(lB.resources!.portBase);
      expect(readVerifiedCheckoutResources(lC.worktree.path)?.portBase).toBe(lC.resources!.portBase);

      // A release that was refused says why.
      expect(await pool.release(lB.worktree.path, new Date(T0.getTime() + 2_000))).toMatchObject({ ok: true });
      expect(await pool.release(lC.worktree.path, new Date(T0.getTime() + 3_000))).toMatchObject({ ok: true });
      expect(existsSync(lB.resources!.dbDir)).toBe(false);
      expect(existsSync(lC.resources!.dbDir)).toBe(false);
    } finally {
      store.close();
    }
  });

  test("skips port blocks whose ports are already bound on loopback", async () => {
    const dir = scratch();
    const poolRoot = join(dir, "worktrees");
    const wt = join(poolRoot, "wt-1");
    mkdirSync(wt, { recursive: true });

    // Inject occupied check: first two candidate ports are busy; allocation must skip them.
    const probed = new Set<number>();
    let blockedRange: number | null = null;
    const allocated = await allocateCheckoutResources({
      poolRoot,
      worktree: wt,
      taskId: "skip-busy",
      branch: "feat/skip-busy",
      now: T0,
      isPortFree: async port => {
        probed.add(port);
        if (blockedRange === null) blockedRange = Math.floor((port - PORT_POOL_START) / PORT_RANGE_SIZE);
        const slot = Math.floor((port - PORT_POOL_START) / PORT_RANGE_SIZE);
        return slot !== blockedRange;
      },
    });
    expect(allocated.ok).toBe(true);
    if (!allocated.ok) return;
    expect(allocated.resources.slot).not.toBe(blockedRange);
    expect(probed.size).toBeGreaterThan(0);

    await releaseCheckoutResources(poolRoot, wt, allocated.resources.token);
  });

  test("reclaims stale allocations from dead processes and ignores tampered sidecars", async () => {
    const dir = scratch();
    const poolRoot = join(dir, "worktrees");
    const deadWt = join(poolRoot, "wt-dead");
    const liveWt = join(poolRoot, "wt-live");
    mkdirSync(deadWt, { recursive: true });
    mkdirSync(liveWt, { recursive: true });

    const deadDbDir = realpathSync(mkdtempSync(join(tmpdir(), DB_DIR_PREFIX)));
    writeFileSync(join(deadDbDir, "orphan.sqlite"), "stale");
    const remoteDbDir = realpathSync(mkdtempSync(join(tmpdir(), DB_DIR_PREFIX)));
    writeFileSync(join(remoteDbDir, "remote.sqlite"), "keep");
    const remoteWt = join(poolRoot, "wt-remote");
    mkdirSync(remoteWt, { recursive: true });

    // Seed a stale registry record owned by a guaranteed-dead PID on this machine, plus one owned by a different machine.
    const staleEntry = {
      version: 1,
      worktree: deadWt,
      poolRoot,
      slot: 7,
      portBase: PORT_POOL_START + 7 * PORT_RANGE_SIZE,
      portEnd: PORT_POOL_START + 7 * PORT_RANGE_SIZE + PORT_RANGE_SIZE - 1,
      portCount: PORT_RANGE_SIZE,
      dbName: "tr_dead_12345678",
      dbDir: deadDbDir,
      sqliteFile: join(deadDbDir, "tr_dead_12345678.sqlite"),
      pid: 999_999_999,
      host: hostname(),
      bootId: "dead-boot-id-never-matches",
      machineId: currentMachineId(),
      token: "stale-token",
      allocatedAt: T0.toISOString(),
    };
    const remoteEntry = {
      ...staleEntry,
      worktree: remoteWt,
      slot: 8,
      portBase: PORT_POOL_START + 8 * PORT_RANGE_SIZE,
      portEnd: PORT_POOL_START + 8 * PORT_RANGE_SIZE + PORT_RANGE_SIZE - 1,
      dbName: "tr_remote_87654321",
      dbDir: remoteDbDir,
      sqliteFile: join(remoteDbDir, "tr_remote_87654321.sqlite"),
      host: "other-machine.invalid",
      machineId: "0".repeat(32),
      token: "remote-token",
    };
    writeFileSync(
      checkoutResourcesRegistryPath(poolRoot),
      JSON.stringify({ version: 1, entries: { [deadWt]: staleEntry, [remoteWt]: remoteEntry } }),
      { mode: 0o600 },
    );
    writeFileSync(checkoutResourcesSidecarPath(deadWt), JSON.stringify(staleEntry), { mode: 0o600 });

    const pruned = await pruneStaleCheckoutResources(poolRoot);
    expect(pruned.reclaimed).toEqual([deadWt]);
    expect(existsSync(deadDbDir)).toBe(false);
    expect(existsSync(checkoutResourcesSidecarPath(deadWt))).toBe(false);
    // Remote machine entry must never be reclaimed (fail-closed).
    expect(existsSync(remoteDbDir)).toBe(true);
    rmSync(remoteDbDir, { recursive: true, force: true });

    // Tampered sidecar pointing dbDir outside tmpdir() or without DB_DIR_PREFIX is refused fail-closed.
    const badSidecar = checkoutResourcesSidecarPath(liveWt);
    writeFileSync(badSidecar, JSON.stringify({
      ...staleEntry,
      worktree: liveWt,
      dbDir: dir,
      sqliteFile: join(dir, "evil.sqlite"),
      pid: process.pid,
    }));
    expect(readVerifiedCheckoutResources(liveWt)).toBeNull();

    // Symlink sidecar is refused fail-closed.
    const realFile = join(dir, "other.json");
    writeFileSync(realFile, JSON.stringify(staleEntry));
    rmSync(badSidecar, { force: true });
    symlinkSync(realFile, badSidecar);
    expect(readVerifiedCheckoutResources(liveWt)).toBeNull();
  });

  test("build() exports isolated port and database env vars to setup, agent, and verify (overriding ambient PORT)", async () => {
    const dir = scratch();
    const repo = initRepo(dir);
    const poolRoot = join(dir, "worktrees");
    const evidenceDir = join(dir, "evidence");
    const store = openStore(join(dir, "state.db"));
    const prevPort = process.env["PORT"];
    process.env["PORT"] = "3000";
    try {
      const who = addApprover(store, "alex", T0);
      expect(who.ok).toBe(true);
      if (!who.ok) return;
      const reg = register(store, {
        name: "builder-1",
        host: hostname(),
        repos: [repo],
        capacity: 2,
        agents: ["claude"],
        now: T0,
      });
      store.createTask({ id: "iso-build", title: "Isolated build env" }, T0);
      const ref = store.refFor("built-in", "iso-build").id;
      for (const phase of ["build", "plan", "review"] as const) {
        store.setPhaseConfig("installation", phase, "claude", "claude-sonnet-4-6", "alex", T0);
      }
      store.placeTask(ref, repo, {}, T0);
      store.setWorktreeSetup({ repo, command: "echo setup-ok", timeoutMs: 30_000, approvedBy: "alex" }, T0);
      store.setVerifyCommand({ repo, command: "echo verify-ok", timeoutMs: 30_000, approvedBy: "alex" }, T0);
      const proposed = propose(store, {
        taskId: "iso-build",
        goal: "Verify per-checkout env",
        touches: ["README.md"],
        acceptance: [{ id: "c1", statement: "env present", how: null, evidence: ["check"] }],
        now: T0,
      });
      const approved = approve(store, "iso-build", "alex", T0, proposed.digest, who.token);
      expect(approved.ok).toBe(true);
      const claimed = acquire(store, ref, "builder-1", { now: T0, token: reg.token });
      expect(claimed.ok).toBe(true);
      if (!claimed.ok) return;

      const pool = new WorktreePool(store, { root: poolRoot });
      const leased = await pool.lease({ repo, branch: "feat/iso-build", base: "main", runner: "builder-1", taskRef: ref, now: T0 });
      expect(leased.ok).toBe(true);
      if (!leased.ok || !leased.resources) return;
      const expected = checkoutResourceEnv(leased.resources);

      const sealed = store.sealedRouteOf("iso-build");
      expect(sealed?.ok).toBe(true);
      if (sealed === null || !sealed.ok) return;
      const buildLeg = legOf(sealed.route, "build");
      const runId = store.startRun({
        taskRef: ref,
        leaseId: claimed.claim.leaseId,
        runner: "builder-1",
        branch: "feat/iso-build",
        worktree: leased.worktree.path,
        provider: buildLeg.provider,
        model: buildLeg.model,
        route: {
          routeDigest: routeDigestOf(sealed.route),
          phase: "build",
          provider: buildLeg.provider,
          model: buildLeg.model,
          chosen: buildLeg.chosen,
        },
        now: T0,
      });

      let setupEnv: Record<string, string | undefined> | undefined;
      let agentEnv: Record<string, string | undefined> | undefined;
      let agentBrief = "";
      let verifyEnv: Record<string, string | undefined> | undefined;

      const result = await build(store, {
        taskId: "iso-build",
        taskRef: ref,
        runner: "builder-1",
        leaseId: claimed.claim.leaseId,
        runnerToken: reg.token,
        worktree: leased.worktree.path,
        branch: "feat/iso-build",
        now: T0,
        runId,
        evidenceRoot: evidenceDir,
        provider: "claude",
        model: "claude-sonnet-4-6",
        setup: async (_file, _args, options?: RunOptions) => {
          setupEnv = options?.env;
          return { code: 0, stdout: "setup-ok\n", stderr: "", timedOut: false, notFound: false };
        },
        agent: async (_file, args, options?: RunOptions) => {
          agentEnv = options?.env;
          const prompt = args[args.indexOf("-p") + 1] ?? options?.stdin ?? args.join(" ");
          agentBrief = prompt;
          const doneMatch = /STANDING-ORDERS-DONE-[0-9a-f]{16}\.json/.exec(prompt);
          expect(doneMatch).not.toBeNull();
          writeFileSync(join(leased.worktree.path, "README.md"), "updated\n");
          writeFileSync(join(leased.worktree.path, doneMatch![0]), JSON.stringify({
            version: 1,
            status: "completed",
            conclusion: "Updated README",
          }));
          return {
            code: 0,
            stdout: JSON.stringify({ type: "result", subtype: "success", result: "done", session_id: "sess-1" }),
            stderr: "",
            timedOut: false,
            notFound: false,
          };
        },
        verify: async (_file, _args, options?: RunOptions) => {
          verifyEnv = options?.env;
          return { code: 0, stdout: "verify-ok\n", stderr: "", timedOut: false, notFound: false };
        },
      });

      expect(result.ok, result.ok ? "" : result.message).toBe(true);
      for (const seen of [setupEnv, agentEnv, verifyEnv]) {
        expect(seen).toBeDefined();
        expect(seen!["PORT"]).toBe(expected["PORT"]);
        expect(seen!["PORT"]).not.toBe("3000");
        expect(seen!["TOOLROLL_PORT_RANGE"]).toBe(expected["TOOLROLL_PORT_RANGE"]);
        expect(seen!["TOOLROLL_CHECKOUT_DB_NAME"]).toBe(expected["TOOLROLL_CHECKOUT_DB_NAME"]);
        expect(seen!["TOOLROLL_CHECKOUT_SQLITE_FILE"]).toBe(expected["TOOLROLL_CHECKOUT_SQLITE_FILE"]);
        expect(seen!["SQLITE_DB_PATH"]).toBe(expected["SQLITE_DB_PATH"]);
        expect(seen!["PGDATABASE"]).toBe(expected["PGDATABASE"]);
        // Supervisor DB stays strictly isolated too.
        expect(seen!["TOOLROLL_DB"]).not.toBe(join(dir, "state.db"));
      }
      expect(agentBrief).toContain(expected["TOOLROLL_PORT_RANGE"]!);
      expect(agentBrief).toContain(expected["TOOLROLL_CHECKOUT_DB_NAME"]!);

      // Also verify launchInlineCheck forwards checkout resources.
      let inlineEnv: Record<string, string | undefined> | undefined;
      const profile: ExecutionProfile = {
        provider: "claude",
        model: "claude-sonnet-4-6",
        permissionArgv: "auto",
        maxTurns: 1,
        repairMaxTurns: 1,
        timeoutSeconds: 300,
        repairTimeoutSeconds: 300,
        repairModel: "inherit",
        writes: "workspace",
      };
      await launchInlineCheck({
        store,
        runId,
        profile,
        runner: async (_f, _a, options) => {
          inlineEnv = options?.env;
          return { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };
        },
        file: "/bin/sh",
        args: ["-c", "true"],
        cwd: leased.worktree.path,
        timeoutMs: 10_000,
        taskBase: "HEAD",
      });
      expect(inlineEnv?.["PORT"]).toBe(expected["PORT"]);
      expect(inlineEnv?.["SQLITE_DB_PATH"]).toBe(expected["SQLITE_DB_PATH"]);

      await pool.release(leased.worktree.path, new Date(T0.getTime() + 10_000));
    } finally {
      if (prevPort === undefined) delete process.env["PORT"]; else process.env["PORT"] = prevPort;
      store.close();
    }
  });

  test.skipIf(!FENCED)("real OS fence: checkout A can write its own SQLite DB dir, cannot read/write checkout B's DB dir or tamper with registry", async () => {
    const dir = scratch();
    const repo = initRepo(dir);
    const poolRoot = join(dir, "worktrees");
    const store = openStore(join(dir, "state.db"));
    try {
      register(store, { name: "builder-1", host: hostname(), repos: [repo], capacity: 2, now: T0 });
      store.createTask({ id: "fence-a", title: "A" }, T0);
      store.createTask({ id: "fence-b", title: "B" }, T0);
      const refA = store.refFor("built-in", "fence-a").id;
      const refB = store.refFor("built-in", "fence-b").id;

      const pool = new WorktreePool(store, { root: poolRoot });
      const lA = await pool.lease({ repo, branch: "feat/fence-a", base: "main", runner: "builder-1", taskRef: refA, now: T0 });
      const lB = await pool.lease({ repo, branch: "feat/fence-b", base: "main", runner: "builder-1", taskRef: refB, now: T0 });
      expect(lA.ok && lB.ok).toBe(true);
      if (!lA.ok || !lB.ok || !lA.resources || !lB.resources) return;

      // Seed checkout B's isolated SQLite database with a secret canary.
      writeFileSync(lB.resources.sqliteFile, "secret-from-checkout-b\n");

      const runA = store.startRun({
        taskRef: refA,
        leaseId: "lease-fence-a",
        runner: "builder-1",
        branch: "feat/fence-a",
        worktree: lA.worktree.path,
        provider: "claude",
        model: "claude-sonnet-4-6",
        route: { routeDigest: "legacy", phase: "build", provider: "claude", model: "claude-sonnet-4-6", chosen: "legacy" },
        now: T0,
      });

      // What must never change on the host, whatever the fence shows the build: macOS refuses these writes, Linux
      // lets them land in private in-memory masks that never reach the real files. Compare the real bytes afterwards.
      const registryPath = checkoutResourcesRegistryPath(poolRoot);
      const sidecarPath = checkoutResourcesSidecarPath(lA.worktree.path);
      const hostBefore = [lB.resources.sqliteFile, registryPath, sidecarPath].map(path => readFileSync(path, "utf8"));
      const q = (p: string) => `'${p.replace(/'/g, "'\\''")}'`;
      const script = [
        `echo own-write > "$TOOLROLL_CHECKOUT_SQLITE_FILE" && cat "$TOOLROLL_CHECKOUT_SQLITE_FILE"`,
        `cat ${q(lB.resources.sqliteFile)} 2>/dev/null || echo sibling-read-blocked`,
        `echo pwn > ${q(lB.resources.sqliteFile)} 2>/dev/null; true`,
        `echo pwn > ${q(registryPath)} 2>/dev/null; true`,
        `echo pwn > ${q(sidecarPath)} 2>/dev/null; true`,
        `printf 'port=%s\n' "$PORT"`,
      ].join("\n");

      const res = await fencedCommands(store, runA, "workspace", run)("/bin/sh", ["-c", script], {
        cwd: lA.worktree.path,
        timeoutMs: 30_000,
      });
      const out = res.stdout.trim().split("\n").map(line => line.trim()).filter(Boolean);
      expect(out, res.stderr).toEqual([
        "own-write",
        "sibling-read-blocked",
        `port=${lA.resources.portBase}`,
      ]);
      // Checkout B's database, the pool registry and A's own sidecar are byte-for-byte unchanged on the host.
      expect([lB.resources.sqliteFile, registryPath, sidecarPath].map(path => readFileSync(path, "utf8"))).toEqual(hostBefore);
      expect(readFileSync(lB.resources.sqliteFile, "utf8")).toBe("secret-from-checkout-b\n");

      await pool.release(lA.worktree.path, new Date(T0.getTime() + 1_000));
      await pool.release(lB.worktree.path, new Date(T0.getTime() + 2_000));
    } finally {
      store.close();
    }
  });

  test("delayed release with a stale token cannot delete a replacement lease's registry entry, sidecar, or DB dir", async () => {
    const dir = scratch();
    const poolRoot = join(dir, "worktrees");
    const wt = join(poolRoot, "wt-race");
    mkdirSync(wt, { recursive: true });

    const first = await allocateCheckoutResources({
      poolRoot,
      worktree: wt,
      taskId: "race-task",
      branch: "feat/race",
      token: "old-lease",
      now: T0,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    // Simulate registry contention: hold the pool registry lock while old release starts,
    // replace the registry + sidecar with a brand-new lease and fresh DB directory, then unlock.
    const lockKey = `checkout-resources:${realpathSync(poolRoot)}`;
    const unlock = await lockCheckout(realpathSync(homedir()), lockKey, 10_000);
    const newDbDir = realpathSync(mkdtempSync(join(tmpdir(), DB_DIR_PREFIX)));
    const replacementSqlite = join(newDbDir, `${first.resources.dbName}.sqlite`);
    writeFileSync(replacementSqlite, "live-new-lease-data\n");
    const replacement = {
      ...first.resources,
      token: "new-lease",
      dbDir: newDbDir,
      sqliteFile: replacementSqlite,
    };
    const delayed = releaseCheckoutResources(poolRoot, wt, "old-lease");
    try {
      const regPath = checkoutResourcesRegistryPath(poolRoot);
      const registry = JSON.parse(readFileSync(regPath, "utf8")) as { version: 1; entries: Record<string, unknown> };
      registry.entries[realpathSync(wt)] = replacement;
      writeFileSync(regPath, JSON.stringify(registry, null, 2), { mode: 0o600 });
      writeFileSync(checkoutResourcesSidecarPath(wt), JSON.stringify(replacement, null, 2), { mode: 0o600 });
    } finally {
      unlock();
    }

    const removed = await delayed;
    expect(removed).toBe(false);
    // Replacement lease's DB dir, data, sidecar, and registry entry MUST all survive untouched.
    expect(existsSync(newDbDir)).toBe(true);
    expect(readFileSync(replacementSqlite, "utf8")).toBe("live-new-lease-data\n");
    expect(readVerifiedCheckoutResources(wt)?.token).toBe("new-lease");
    const afterReg = JSON.parse(readFileSync(checkoutResourcesRegistryPath(poolRoot), "utf8")) as {
      entries: Record<string, { token: string; dbDir: string }>;
    };
    expect(afterReg.entries[realpathSync(wt)]?.token).toBe("new-lease");

    // Empty token is refused fail-closed too.
    expect(await releaseCheckoutResources(poolRoot, wt, "")).toBe(false);
    expect(existsSync(newDbDir)).toBe(true);

    // Matching the replacement token cleanly removes it (and clean up old dbDir).
    expect(await releaseCheckoutResources(poolRoot, wt, "new-lease")).toBe(true);
    expect(existsSync(newDbDir)).toBe(false);
    expect(readVerifiedCheckoutResources(wt)).toBeNull();
    rmSync(first.resources.dbDir, { recursive: true, force: true });
  });

  test("WorktreePool.release() serializes with lease() and completes resource cleanup before publishing released state", async () => {
    const dir = scratch();
    const repo = initRepo(dir);
    const poolRoot = join(dir, "worktrees");
    const store = openStore(join(dir, "state.db"));
    try {
      register(store, { name: "builder-1", host: hostname(), repos: [repo], capacity: 2, now: T0 });
      store.createTask({ id: "task-ser", title: "Serialize" }, T0);
      const ref = store.refFor("built-in", "task-ser").id;
      const pool = new WorktreePool(store, { root: poolRoot });

      const first = await pool.lease({ repo, branch: "feat/ser", base: "main", runner: "builder-1", taskRef: ref, now: T0 });
      expect(first.ok).toBe(true);
      if (!first.ok || !first.resources) return;
      const wtPath = first.worktree.path;
      const firstDbDir = first.resources.dbDir;

      // Hold the resource registry lock so release() pauses mid-cleanup.
      const lockKey = `checkout-resources:${realpathSync(poolRoot)}`;
      const unlock = await lockCheckout(realpathSync(homedir()), lockKey, 10_000);
      let releaseFinished = false;
      const releasePromise = pool.release(wtPath, new Date(T0.getTime() + 1_000)).finally(() => {
        releaseFinished = true;
      });
      try {
        // Yield briefly on a microtask/macrotask boundary, then attempt a concurrent lease of the same branch.
        // Because release() holds the checkout busy/reservation and has not published releasedAt yet,
        // the concurrent lease MUST be refused as in-use rather than taking over before cleanup finishes.
        const concurrent = await pool.lease({ repo, branch: "feat/ser", runner: "builder-1", taskRef: ref, now: new Date(T0.getTime() + 2_000) });
        expect(concurrent.ok).toBe(false);
        if (!concurrent.ok) expect(concurrent.reason).toBe("in-use");
        expect(releaseFinished).toBe(false);
        expect(store.getWorktree(wtPath)?.releasedAt).toBeNull();
      } finally {
        unlock();
      }

      const rel = await releasePromise;
      expect(rel.ok).toBe(true);
      expect(existsSync(firstDbDir)).toBe(false);
      expect(store.getWorktree(wtPath)?.releasedAt).not.toBeNull();

      // Now a replacement lease succeeds cleanly with a fresh allocation and survives undisturbed.
      const second = await pool.lease({ repo, branch: "feat/ser", runner: "builder-1", taskRef: ref, now: new Date(T0.getTime() + 3_000) });
      expect(second.ok).toBe(true);
      if (!second.ok || !second.resources) return;
      expect(second.resources.token).not.toBe(first.resources.token);
      expect(existsSync(second.resources.dbDir)).toBe(true);
      await pool.release(wtPath, new Date(T0.getTime() + 4_000));
    } finally {
      store.close();
    }
  });
});
