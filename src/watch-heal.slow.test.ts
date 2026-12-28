/**
 * Self-healing, wave 1: builders never stay dead. Real store on disk, real git, a real second process holding
 * SQLite's write lock; only the agent is a stub. A renewal that misses its window because the database was busy is
 * not a takeover: the watch keeps its project and the next approved task still runs, with no person act. Anything
 * that really is a takeover still stops it.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm, mkdir, writeFile, chmod } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { channel as diagnosticsChannel } from "node:diagnostics_channel";
import { once } from "node:events";
import { createServer } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildIdentity, memoryChannel } from "./up-processes.js";
import { PACKAGE_VERSION } from "./version.js";
import { processStart } from "./runner-process.js";
import { createRunHostDir, writeRunHostRecord, writeRunHostSpec } from "./run-host.js";
import { readWorkerAdoptionMarker } from "./update-primitives.js";
import { updateRepos } from "./repos.js";
import { DispatchCoordinator } from "./dispatch-worker.js";
import { runOperate, EXIT } from "./operate.js";
import { run as exec } from "./exec.js";
import { CONTROL_WRITER_WAIT_MS, openStore, watchLeaseRow } from "./store.js";
import { acquire, currentClaim } from "./claim.js";
import { registerRunnerIfIdle } from "./runner.js";
import { recordDeferredProjectBlocked, requestDeferredProjectRetry } from "./deferred-project-access.js";
import { workerAdoptedIfApplicable, type RuntimeUpdateJournal } from "./toolroll-update.js";
import type { Runner } from "./builder.js";
import * as builders from "./builder.js";
import { lockRefusals } from "../test/writer-race.js";
import { childHosts, insertRepair } from "../test/child-host.js";
import { OK, AGENT_SAID, registerRunner, concludeDone } from "../test/tick-kit.js";
import { termsArgs } from "../test/approval-terms.js";
import { freePort } from "../test/free-port.js";
import { installUpdateGate, removeUpdateGate } from "./update-gate.js";
import { initRepo } from "../test/git-identity.js";
import { repoSeed } from "../test/repo-seed.js";

// Both suites start from the same commit. Copy before any worktree links exist, with no background Git maintenance
// racing the copy. Each watch still gets its own repository, refs and index.
const copyRepo = repoSeed(cwd => initRepo(args => exec("git", ["-c", "maintenance.auto=false", ...args], { cwd }), cwd));

/** A second process that takes SQLite's write lock, applies `sql` inside it (the gap a busy storm leaves), and holds it
 * until its stdin closes: then it commits. Its "locked" line is the fact the test waits on. */
function lockHolder(db: string, sql: string, params: readonly string[]): { child: ChildProcess; locked: Promise<void>; release: () => Promise<void> } {
  const script = [
    "import { DatabaseSync } from 'node:sqlite';",
    "const [file, sql, ...params] = process.argv.slice(1);",
    "const db = new DatabaseSync(file);",
    "db.exec('PRAGMA busy_timeout = 10000; BEGIN IMMEDIATE');",
    "db.prepare(sql).run(...params);",
    "process.stdout.write('locked\\n');",
    "process.stdin.resume();",
    "process.stdin.on('end', () => { db.exec('COMMIT'); db.close(); process.exit(0); });",
  ].join("\n");
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, db, sql, ...params], { stdio: ["pipe", "pipe", "inherit"] });
  const locked = new Promise<void>((resolve, reject) => {
    child.stdout!.on("data", (chunk: Buffer) => { if (chunk.toString().includes("locked")) resolve(); });
    child.once("exit", code => reject(new Error(`the lock holder exited early (${code})`)));
  });
  return {
    child, locked,
    release: async () => {
      const exited = once(child, "exit");
      child.stdin!.end();
      await exited;
    },
  };
}

/** Leave room for finally to release the writer and stop the watch on a missed condition. */
function watchWait(output: () => string[]) {
  return async (check: () => boolean, state?: () => unknown): Promise<void> => {
    const deadline = Date.now() + 30_000;
    while (!check()) {
      if (Date.now() >= deadline) {
        const last = state ? " Last state: " + JSON.stringify(state()) : "";
        throw new Error(`Watch did not reach ${check}.${last} Last output:\n${output().slice(-25).join("\n") || "(none)"}`);
      }
      await new Promise(resolve => setTimeout(resolve, 20)); // guard: bound poll the condition until the diagnostic deadline
    }
  };
}

describe("self-healing: the watch survives a busy storm", () => {
  let base: string;
  let repo: string;
  let db: string;
  let pool: string;
  let lines: string[] = [];

  const git = (args: string[], cwd = repo) => exec("git", args, { cwd });
  const agent: Runner = async (_file, args, options) => {
    const cwd = options?.cwd ?? "";
    await writeFile(join(cwd, `made-${Math.random().toString(36).slice(2, 8)}.ts`), "export {};\n");
    await concludeDone(cwd, args);
    return { ...OK, stdout: AGENT_SAID };
  };
  const cli = async (argv: string[]): Promise<string[]> => {
    const said: string[] = [];
    const [command = "", ...rest] = argv;
    await runOperate(command, rest, line => said.push(line), { databaseFile: db, agentRunner: agent });
    return said;
  };
  const envelope = (said: string[]) => {
    const from = said.map((line, index) => ({ line, index })).filter(one => one.line.startsWith("{")).pop()?.index ?? 0;
    return JSON.parse(said.slice(from).join("\n"));
  };

  const until = watchWait(() => lines);

  beforeEach(async () => {
    base = realpathSync(await mkdtemp(join(tmpdir(), "so-watch-heal-")));
    repo = join(base, "repo");
    db = join(base, "queue.db");
    pool = join(base, "pool");
    copyRepo(repo);
    lines = [];
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  const setup = async () => {
    const runnerToken = registerRunner(db, "builder-1", repo, new Date());
    const approverToken = envelope(await cli(["approver", "add", "alex", "--json"])).token as string;
    for (const phase of ["build", "plan", "review"]) {
      await cli(["config", "set", phase, "--provider", "claude", "--model", "sonnet", "--as", "alex", "--token", approverToken, "--json"]);
    }
    return { runnerToken, approverToken };
  };
  const approve = async (id: string, approverToken: string) => {
    await cli(["task", "add", "the work", "--id", id, "--repo", repo]);
    await cli(["task", "scope", id, "--goal", "add a guard on the payout path", "--acceptance", "It is fixed and verified.|manual-review"]);
    const digest = envelope(await cli(["task", "approve", id, "--json"])).scope.digest as string;
    await cli(["task", "approve", id, "--yes", "--digest", digest, ...termsArgs(db, id), "--as", "alex", "--token", approverToken]);
  };
  const watch = (
    runnerToken: string,
    stop: () => boolean,
    extra: Partial<Parameters<typeof runOperate>[3]> = {},
    extraArgs: readonly string[] = [],
  ) => runOperate("watch", [
    "--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool,
    "--for", "120000", "--tick-every", "3600000", "--bridge-every", "3600000", "--reconcile-every", "3600000",
    ...extraArgs,
  ], line => lines.push(line), { databaseFile: db, agentRunner: agent, shouldStop: stop, watchHeartbeatMs: 200, ...extra });

  test("standalone build stops during a repair and returns nonzero", async () => {
    const { runnerToken, approverToken } = await setup();
    await approve("solo", approverToken);
    const store = openStore(db);
    try {
      const ref = store.refFor("built-in", "solo").id;
      expect(acquire(store, ref, "builder-1", { token: runnerToken, now: new Date() }).ok).toBe(true);
      const attempt = vi.spyOn(builders, "build").mockImplementationOnce(async (s, req) => {
        insertRepair(s, req.runId);
        return req.shouldStop?.() ? { ok: false, reason: "stopped", message: "Stopped" } : { ok: true, committed: true, branch: req.branch, summary: "Finished" };
      });
      const code = await runOperate("build", ["solo", "--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool, "--branch", "toolroll/solo", "--base", "HEAD", "--model", "sonnet"], line => lines.push(line),
        { databaseFile: db, shouldStop: () => true });
      expect(attempt, lines.join(" ")).toHaveBeenCalledOnce();
      expect(code).not.toBe(EXIT.ok);
      expect(store.runsFor(ref).map(r => r.reason)).toEqual(["interrupted", "interrupted"]);
    } finally { store.close(); vi.restoreAllMocks(); }
  });

  test("tick takes back a live repair after an unexpected agent error", async () => {
    const { runnerToken, approverToken } = await setup();
    await approve("lost", approverToken);
    let hosts: ReturnType<typeof childHosts> | undefined;
    vi.spyOn(builders, "build").mockImplementationOnce(async (store, req) => {
      const id = insertRepair(store, req.runId);
      hosts = childHosts(store, req.runId, base, req.now);
      await hosts.restart(id, "alive", false, true);
      throw Error("unreachable");
    });
    try {
      await cli(["tick", "--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool, "--json"]);
      expect(hosts?.live.size).toBe(0);
      const saved = openStore(db);
      try { expect(saved.runsFor(saved.refFor("built-in", "lost").id).map(r => r.reason)).toEqual(["interrupted", "interrupted"]); }
      finally { saved.close(); }
    } finally { vi.restoreAllMocks(); }
  });

  test.each([true, false])("a signalled git read is cancelled only during shutdown (%s)", async stopping => {
    const { runnerToken } = await setup();
    let killed = false;
    const gitRunner: Runner = async (file, args, options) => {
      if (!args.includes("config")) return exec(file, args, options);
      killed = true;
      return { ...OK, code: 1, signal: "SIGINT" };
    };
    const code = await watch(runnerToken, () => killed && (stopping || lines.some(line => line.includes("reconciliation failed"))), { gitRunner }, ["--for", "3000"]);
    expect(killed).toBe(true);
    expect(code).toBe(stopping ? EXIT.ok : EXIT.failed);
    expect(lines.some(line => line.includes("reconciliation failed"))).toBe(!stopping);
  });

  test("a worker adopts a saved project's live host while its checkout is still offline and denies claims until verified", async () => {
    const offline = join(base, "unmounted");
    const returning = join(base, "returning");
    const registryPath = join(base, "repos.json");
    expect(await updateRepos(registryPath, () => [offline, returning])).toMatchObject({ ok: true });
    const dist = join(base, "dist");
    await mkdir(dist, { recursive: true });
    await writeFile(join(dist, "capabilities.json"), JSON.stringify({ v: 1, adoptRunHost: true }));
    const before = new Date(Date.now() - 1_000);
    const store = openStore(db);
    const reg = registerRunnerIfIdle(store, { name: "builder-1", host: "here", repos: [], deferredRepos: [offline, returning], now: before });
    expect(reg.ok).toBe(true);
    if (!reg.ok) { store.close(); return; }
    const token = reg.token;
    recordDeferredProjectBlocked(store, { path: returning, detail: "EPERM: operation not permitted", now: before, platform: "darwin" });
    const taskId = "carried";
    store.createTask({ id: taskId, title: "Continue the build" }, before);
    const taskRef = store.refFor("built-in", taskId).id;
    store.placeTask(taskRef, offline);
    store.createTask({ id: "queued-offline", title: "Wait for offline verification" }, before);
    const offlineQueuedRef = store.refFor("built-in", "queued-offline").id;
    store.placeTask(offlineQueuedRef, offline);
    store.createTask({ id: "queued-returning", title: "Wait for returning verification" }, before);
    const returningQueuedRef = store.refFor("built-in", "queued-returning").id;
    store.placeTask(returningQueuedRef, returning);
    const branch = "toolroll/carried";
    const worktree = join(pool, taskId);
    const runId = Number(store.handle.prepare(
      "INSERT INTO run(task_ref,lease_id,runner,role,branch,worktree,started_at,provider_started_at) VALUES(?, 'carried', 'builder-1', 'builder', ?, ?, ?, ?)",
    ).run(taskRef, branch, worktree, before.toISOString(), before.toISOString()).lastInsertRowid);
    const hostDir = createRunHostDir(base, runId);
    const spec = writeRunHostSpec({ v: 1, runId, runtimeDist: base, hostDir, transport: "plain", file: process.execPath,
      args: [], env: {}, secretEnv: [], owner: "builder" });
    const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { stdio: "ignore" });
    await once(sleeper, "spawn");
    const hostStarted = processStart(sleeper.pid!);
    expect(hostStarted).not.toBeNull();
    writeRunHostRecord(base, { v: 1, runId, hostDir, specPath: spec.specPath, specDigest: spec.digest, runtimeDist: base,
      pid: sleeper.pid!, started: hostStarted!, role: "builder", provider: "claude", model: null, taskRef, taskId,
      leaseId: "carried", branch, worktree, phase: "build", lastSeq: 0, createdAt: before.toISOString() });
    const journal: RuntimeUpdateJournal = {
      version: 1, id: "upd-deferred-open", stateDir: base, stageDir: join(base, "stage"), kind: "update",
      databaseFile: db, from: { version: "0.9.154", dist }, to: { version: PACKAGE_VERSION, dist },
      when: "now", at: null, actor: "alex", phase: "health", detail: "", steps: [],
      startedAt: before.toISOString(), updatedAt: before.toISOString(),
      timing: { stoppedAt: before.toISOString() },
    };
    expect(workerAdoptedIfApplicable(journal)).toBe(false);
    const channel = memoryChannel("worker");
    const build = buildIdentity(PACKAGE_VERSION, fileURLToPath(new URL("./operate.ts", import.meta.url)));
    const ready = new Promise<void>(done => channel.parent.onMessage(message => { if (message.type === "ready") done(); }));
    const running = runOperate("up", [], line => lines.push(line), { databaseFile: db, agentRunner: agent,
      upRole: { port: channel.port, start: { type: "start", role: "worker", build, containment: null, databaseFile: db,
        config: { runner: "builder-1", token, repos: [], deferredRepos: [offline, returning], deferredGenerations: { [offline]: 0, [returning]: 0 }, pinnedRepos: [], projectRoots: [],
          registryPath, pool, forMs: null, publicUrl: null, stopGraceMs: 1_000, terminal: false, verbose: false, leaseWaitMs: 0 } } },
    });
    try {
      await Promise.race([ready, running.then(code => { throw new Error(`Worker exited with ${code}: ${lines.join("\n")}`); })]);
      expect(readWorkerAdoptionMarker(base)?.repos[offline]?.carried.adopted).toBe(1);
      expect(store.liveWatchLeaseOf("builder-1", new Date())?.repo).toBe(offline);
      expect(workerAdoptedIfApplicable(journal)).toBe(true);
      // While checkouts are still deferred (unverified), authenticated claims must refuse for both.
      expect(acquire(store, offlineQueuedRef, "builder-1", { token, now: new Date() }))
        .toMatchObject({ ok: false, reason: "unauthorized-repo", repo: offline });
      expect(acquire(store, returningQueuedRef, "builder-1", { token, now: new Date() }))
        .toMatchObject({ ok: false, reason: "unauthorized-repo", repo: returning });
      // Once `returning` comes back and its probe succeeds, it becomes claimable while `offline` remains deferred.
      await initRepo(args => git(args, returning), returning);
      requestDeferredProjectRetry(store, returning, new Date());
      await until(() => store.getRunner("builder-1")?.runner.repos.includes(returning) === true);
      expect(store.getRunner("builder-1")?.runner.deferredRepos).toEqual([offline]);
      expect(acquire(store, returningQueuedRef, "builder-1", { token, now: new Date() })).toMatchObject({ ok: true });
      expect(acquire(store, offlineQueuedRef, "builder-1", { token, now: new Date() }))
        .toMatchObject({ ok: false, reason: "unauthorized-repo", repo: offline });
    } finally {
      channel.parent.stop(false);
      await running;
      try { sleeper.kill("SIGKILL"); } catch { /* gone */ }
      store.close();
    }
  });

  test("a worker with all repositories deferred and no open runs writes the startup adoption marker for update health", async () => {
    const blocked = join(base, "blocked");
    const registryPath = join(base, "repos.json");
    expect(await updateRepos(registryPath, () => [blocked])).toMatchObject({ ok: true });
    const dist = join(base, "dist");
    await mkdir(dist, { recursive: true });
    await writeFile(join(dist, "capabilities.json"), JSON.stringify({ v: 1, adoptRunHost: true }));
    const before = new Date(Date.now() - 1_000);
    const store = openStore(db);
    const reg = registerRunnerIfIdle(store, { name: "builder-1", host: "here", repos: [], deferredRepos: [blocked], now: before });
    expect(reg.ok).toBe(true);
    if (!reg.ok) { store.close(); return; }
    // Simulate a previously permission-blocked project whose next probe is 30 minutes away.
    recordDeferredProjectBlocked(store, { path: blocked, detail: "EPERM: operation not permitted", now: before, platform: "darwin" });
    const channel = memoryChannel("worker");
    const build = buildIdentity(PACKAGE_VERSION, fileURLToPath(new URL("./operate.ts", import.meta.url)));
    const ready = new Promise<void>(done => channel.parent.onMessage(message => { if (message.type === "ready") done(); }));
    const running = runOperate("up", [], line => lines.push(line), { databaseFile: db, agentRunner: agent,
      upRole: { port: channel.port, start: { type: "start", role: "worker", build, containment: null, databaseFile: db,
        config: { runner: "builder-1", token: reg.token, repos: [], deferredRepos: [blocked], deferredGenerations: { [blocked]: 0 }, pinnedRepos: [], projectRoots: [],
          registryPath, pool, forMs: null, publicUrl: null, stopGraceMs: 1_000, terminal: false, verbose: false, leaseWaitMs: 0 } } },
    });
    try {
      await Promise.race([ready, running.then(code => { throw new Error(`Worker exited with ${code}: ${lines.join("\n")}`); })]);
      expect(store.liveWatchLeaseOf("builder-1", new Date())).toBeNull();
      const marker = readWorkerAdoptionMarker(base);
      expect(marker).toMatchObject({
        version: PACKAGE_VERSION,
        runner: "builder-1",
        carried: { adopted: 0, closedOut: 0, retired: 0 },
      });
      expect(Date.parse(marker!.at)).toBeGreaterThan(before.getTime());
      expect(workerAdoptedIfApplicable({
        version: 1,
        id: "upd-zero-loops",
        stateDir: base,
        stageDir: join(base, "stage"),
        kind: "update",
        databaseFile: db,
        from: { version: "0.9.154", dist },
        to: { version: PACKAGE_VERSION, dist },
        when: "now",
        at: null,
        actor: "alex",
        phase: "health",
        detail: "",
        steps: [],
        startedAt: before.toISOString(),
        updatedAt: before.toISOString(),
        timing: { stoppedAt: before.toISOString() },
      })).toBe(true);
    } finally {
      channel.parent.stop(false);
      await running;
      store.close();
    }
  });

  test("zero-loop startup retries an adoption marker write that failed once, and update health passes after retry", async () => {
    const registryPath = join(base, "repos.json");
    expect(await updateRepos(registryPath, () => [])).toMatchObject({ ok: true });
    const dist = join(base, "dist");
    await mkdir(dist, { recursive: true });
    await writeFile(join(dist, "capabilities.json"), JSON.stringify({ v: 1, adoptRunHost: true }));
    // Block the initial atomic rename onto worker-adoption.json with a non-empty directory so the first
    // durableJson write fails while the authenticated runner heartbeat succeeds.
    const markerPath = join(base, "worker-adoption.json");
    await mkdir(markerPath, { recursive: true });
    await writeFile(join(markerPath, "blocker"), "transient failure");

    const before = new Date(Date.now() - 1_000);
    const store = openStore(db);
    const reg = registerRunnerIfIdle(store, { name: "builder-1", host: "here", repos: [], now: before });
    expect(reg.ok).toBe(true);
    if (!reg.ok) { store.close(); return; }
    const journal = {
      version: 1 as const,
      id: "upd-zero-loop-retry",
      stateDir: base,
      stageDir: join(base, "stage"),
      kind: "update" as const,
      databaseFile: db,
      from: { version: "0.9.154", dist },
      to: { version: PACKAGE_VERSION, dist },
      when: "now" as const,
      at: null,
      actor: "alex",
      phase: "health" as const,
      detail: "",
      steps: [],
      startedAt: before.toISOString(),
      updatedAt: before.toISOString(),
      timing: { stoppedAt: before.toISOString() },
    };
    const channel = memoryChannel("worker");
    const build = buildIdentity(PACKAGE_VERSION, fileURLToPath(new URL("./operate.ts", import.meta.url)));
    const ready = new Promise<void>(done => channel.parent.onMessage(message => { if (message.type === "ready") done(); }));
    const running = runOperate("up", [], line => lines.push(line), { databaseFile: db, agentRunner: agent,
      upRole: { port: channel.port, start: { type: "start", role: "worker", build, containment: null, databaseFile: db,
        config: { runner: "builder-1", token: reg.token, repos: [], deferredRepos: [], deferredGenerations: {}, pinnedRepos: [], projectRoots: [],
          registryPath, pool, forMs: null, publicUrl: null, stopGraceMs: 1_000, terminal: false, verbose: false, leaseWaitMs: 0 } } },
    });
    try {
      await Promise.race([ready, running.then(code => { throw new Error(`Worker exited with ${code}: ${lines.join("\n")}`); })]);
      // Initial write failed while heartbeat succeeded; health does not pass yet.
      expect(readWorkerAdoptionMarker(base)).toBeNull();
      expect(workerAdoptedIfApplicable(journal)).toBe(false);
      // Clear the transient failure: the zero-loop retry must write the marker on a later heartbeat.
      await rm(markerPath, { recursive: true, force: true });
      await vi.waitFor(() => {
        expect(workerAdoptedIfApplicable(journal)).toBe(true);
      }, { timeout: 4_000, interval: 50 });
      expect(readWorkerAdoptionMarker(base)).toMatchObject({
        version: PACKAGE_VERSION,
        runner: "builder-1",
        carried: { adopted: 0, closedOut: 0, retired: 0 },
      });
    } finally {
      channel.parent.stop(false);
      await running;
      store.close();
    }
  });

  test("a startup watch draining a project removal does not prevent the empty-adoption marker for update health", async () => {
    const registryPath = join(base, "repos.json");
    expect(await updateRepos(registryPath, () => [])).toMatchObject({ ok: true });
    const dist = join(base, "dist");
    await mkdir(dist, { recursive: true });
    await writeFile(join(dist, "capabilities.json"), JSON.stringify({ v: 1, adoptRunHost: true }));
    const before = new Date(Date.now() - 1_000);
    const store = openStore(db);
    const reg = registerRunnerIfIdle(store, { name: "builder-1", host: "here", repos: [repo], now: before });
    expect(reg.ok).toBe(true);
    if (!reg.ok) { store.close(); return; }
    // Seed a predecessor watch on `repo` with an open claim needing recovery while the restarted worker no longer names `repo` (project removal in progress).
    store.createTask({ id: "draining-removed", title: "Recover on removed project" }, before);
    const taskRef = store.refFor("built-in", "draining-removed").id;
    store.placeTask(taskRef, repo);
    const expired = new Date(Date.now() - 500).toISOString();
    store.handle.prepare(
      "INSERT INTO watch_lease(runner,repo,owner,generation,started_at,expires_at,heartbeat_at) VALUES('builder-1',?,'predecessor-inc',1,?,?,?)",
    ).run(repo, before.toISOString(), expired, before.toISOString());
    store.handle.prepare(
      "INSERT INTO claim(lease_id,task_ref,lease_generation,runner,acquired_at,expires_at,heartbeat_at,incarnation) VALUES('claim-draining',?,1,'builder-1',?,?,?,'predecessor-inc')",
    ).run(taskRef, before.toISOString(), new Date(Date.now() + 60_000).toISOString(), before.toISOString());
    const channel = memoryChannel("worker");
    const build = buildIdentity(PACKAGE_VERSION, fileURLToPath(new URL("./operate.ts", import.meta.url)));
    const ready = new Promise<void>(done => channel.parent.onMessage(message => { if (message.type === "ready") done(); }));
    const running = runOperate("up", [], line => lines.push(line), {
      databaseFile: db, agentRunner: agent,
      upRole: {
        port: channel.port,
        start: {
          type: "start", role: "worker", build, containment: null, databaseFile: db,
          config: {
            runner: "builder-1", token: reg.token, repos: [], deferredRepos: [], deferredGenerations: {},
            pinnedRepos: [], projectRoots: [], registryPath, pool, forMs: null, publicUrl: null,
            stopGraceMs: 1_000, terminal: false, verbose: false, leaseWaitMs: 0,
          },
        },
      },
    });
    try {
      await Promise.race([ready, running.then(code => { throw new Error(`Worker exited with ${code}: ${lines.join("\n")}`); })]);
      expect(store.getRunner("builder-1")?.runner.repos).toEqual([]);
      expect(store.liveWatchLeaseOf("builder-1", new Date())).toBeNull();
      const marker = readWorkerAdoptionMarker(base);
      expect(marker).toMatchObject({
        version: PACKAGE_VERSION,
        runner: "builder-1",
        carried: { adopted: 0, closedOut: 0, retired: 0 },
      });
      expect(Date.parse(marker!.at)).toBeGreaterThan(before.getTime());
      expect(workerAdoptedIfApplicable({
        version: 1,
        id: "upd-draining-only",
        stateDir: base,
        stageDir: join(base, "stage"),
        kind: "update",
        databaseFile: db,
        from: { version: "0.9.154", dist },
        to: { version: PACKAGE_VERSION, dist },
        when: "now",
        at: null,
        actor: "alex",
        phase: "health",
        detail: "",
        steps: [],
        startedAt: before.toISOString(),
        updatedAt: before.toISOString(),
        timing: { stoppedAt: before.toISOString() },
      })).toBe(true);
    } finally {
      channel.parent.stop(false);
      await running;
      store.close();
    }
  });

  test.each(["available", "missing", "hung"])("a zero-loop worker starts with Git %s and leaves another runner's fresh claim intact", async gitState => {
    const blocked = join(base, "blocked");
    const registryPath = join(base, "repos.json");
    expect(await updateRepos(registryPath, () => [blocked])).toMatchObject({ ok: true });
    const before = new Date(Date.now() - 1_000);
    const now = new Date();
    const store = openStore(db);
    const idleReg = registerRunnerIfIdle(store, { name: "builder-1", host: "here", repos: [], deferredRepos: [blocked], now: before });
    expect(idleReg.ok).toBe(true);
    const otherReg = registerRunnerIfIdle(store, { name: "builder-2", host: "other", repos: [repo], now });
    expect(otherReg.ok).toBe(true);
    if (!idleReg.ok || !otherReg.ok) { store.close(); return; }
    recordDeferredProjectBlocked(store, { path: blocked, detail: "EPERM: operation not permitted", now: before, platform: "darwin" });
    store.createTask({ id: "other-fresh", title: "Freshly claimed by another runner" }, now);
    const otherTaskRef = store.refFor("built-in", "other-fresh").id;
    store.placeTask(otherTaskRef, repo);
    const claimed = acquire(store, otherTaskRef, "builder-2", { token: otherReg.token, now });
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) { store.close(); return; }
    expect(store.setTaskState("other-fresh", "running", now)).toMatchObject({ ok: true });
    const path = process.env["PATH"]!;
    if (gitState === "hung") await writeFile(join(base, "git"), "#!/bin/sh\nread answer\n", { mode: 0o700 });
    if (gitState !== "available") process.env["PATH"] = base;
    const channel = memoryChannel("worker");
    const build = buildIdentity(PACKAGE_VERSION, fileURLToPath(new URL("./operate.ts", import.meta.url)));
    const ready = new Promise<void>(done => channel.parent.onMessage(message => { if (message.type === "ready") done(); }));
    const running = runOperate("up", [], line => lines.push(line), { databaseFile: db, agentRunner: agent,
      upRole: { port: channel.port, start: { type: "start", role: "worker", build, containment: null, databaseFile: db,
        config: { runner: "builder-1", token: idleReg.token, repos: [], deferredRepos: [blocked], deferredGenerations: { [blocked]: 0 }, pinnedRepos: [], projectRoots: [],
          registryPath, pool, forMs: null, publicUrl: null, stopGraceMs: 1_000, terminal: false, verbose: false, leaseWaitMs: 0 } } },
    });
    try {
      await Promise.race([ready, running.then(code => { throw new Error(`Worker exited with ${code}: ${lines.join("\n")}`); })]);
      expect(store.liveWatchLeaseOf("builder-1", new Date())).toBeNull();
      expect(readWorkerAdoptionMarker(base)).toMatchObject({
        version: PACKAGE_VERSION,
        runner: "builder-1",
        carried: { adopted: 0, closedOut: 0, retired: 0 },
      });
      expect(currentClaim(store, otherTaskRef, new Date())).toMatchObject({
        leaseId: claimed.claim.leaseId,
        runner: "builder-2",
      });
      expect(store.getTask("other-fresh")?.state).toBe("running");
    } finally {
      process.env["PATH"] = path;
      channel.parent.stop(false);
      await running;
      store.close();
    }
  });

  test("A: deferred adoption settlement catches and retries a busy claim-rebind instead of escaping as an unhandled rejection", async () => {
    const returning = join(base, "returning-busy");
    const registryPath = join(base, "repos.json");
    expect(await updateRepos(registryPath, () => [returning])).toMatchObject({ ok: true });
    const before = new Date(Date.now() - 1_000);
    const store = openStore(db);
    const reg = registerRunnerIfIdle(store, { name: "builder-1", host: "here", repos: [], deferredRepos: [returning], now: before });
    expect(reg.ok).toBe(true);
    if (!reg.ok) { store.close(); return; }
    store.createTask({ id: "carried-busy", title: "Retry busy rebind" }, before);
    const taskRef = store.refFor("built-in", "carried-busy").id;
    store.placeTask(taskRef, returning);
    const branch = "toolroll/carried-busy";
    const worktree = join(pool, "carried-busy");
    const expires = new Date(Date.now() + 300_000).toISOString();
    store.handle.prepare(
      "INSERT INTO claim(lease_id,task_ref,lease_generation,runner,acquired_at,expires_at,heartbeat_at,incarnation) VALUES('carried-busy', ?, 1, 'old-runner', ?, ?, ?, 'old-inc')",
    ).run(taskRef, before.toISOString(), expires, before.toISOString());
    const runId = Number(store.handle.prepare(
      "INSERT INTO run(task_ref,lease_id,runner,role,branch,worktree,started_at,provider_started_at) VALUES(?, 'carried-busy', 'old-runner', 'builder', ?, ?, ?, ?)",
    ).run(taskRef, branch, worktree, before.toISOString(), before.toISOString()).lastInsertRowid);
    const hostDir = createRunHostDir(base, runId);
    const spec = writeRunHostSpec({
      v: 1, runId, runtimeDist: base, hostDir, transport: "plain", file: process.execPath,
      args: [], env: {}, secretEnv: [], owner: "builder",
    });
    const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { stdio: "ignore" });
    await once(sleeper, "spawn");
    const hostStarted = processStart(sleeper.pid!);
    expect(hostStarted).not.toBeNull();
    writeRunHostRecord(base, {
      v: 1, runId, hostDir, specPath: spec.specPath, specDigest: spec.digest, runtimeDist: base,
      pid: sleeper.pid!, started: hostStarted!, role: "builder", provider: "claude", model: null, taskRef, taskId: "carried-busy",
      leaseId: "carried-busy", branch, worktree, phase: "build", lastSeq: 0, createdAt: before.toISOString(),
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    let armBusy = false;
    let busyThrows = 0;
    const channel = memoryChannel("worker");
    const build = buildIdentity(PACKAGE_VERSION, fileURLToPath(new URL("./operate.ts", import.meta.url)));
    const ready = new Promise<void>(done => channel.parent.onMessage(message => { if (message.type === "ready") done(); }));
    const running = runOperate("up", [], line => lines.push(line), {
      databaseFile: db, agentRunner: agent,
      openDatabase: file => {
        const opened = openStore(file);
        const origGetRun = opened.getRun.bind(opened);
        opened.getRun = id => {
          if (armBusy && id === runId && busyThrows < 2) {
            busyThrows++;
            throw Object.assign(new Error("database is locked"), { errcode: 5 });
          }
          return origGetRun(id);
        };
        return opened;
      },
      upRole: {
        port: channel.port,
        start: {
          type: "start", role: "worker", build, containment: null, databaseFile: db,
          config: {
            runner: "builder-1", token: reg.token, repos: [], deferredRepos: [returning], deferredGenerations: { [returning]: 0 },
            pinnedRepos: [], projectRoots: [], registryPath, pool, forMs: null, publicUrl: null, stopGraceMs: 1_000, terminal: false, verbose: false, leaseWaitMs: 0,
          },
        },
      },
    });
    try {
      await Promise.race([ready, running.then(code => { throw new Error(`Worker exited with ${code}: ${lines.join("\n")}`); })]);
      const lease = watchLeaseRow(store, "builder-1", returning);
      expect(lease).not.toBeNull();
      armBusy = true;
      await initRepo(args => git(args, returning), returning);
      requestDeferredProjectRetry(store, returning, new Date());
      const claimIncarnation = (): string | null => {
        const row = store.handle.prepare("SELECT incarnation FROM claim WHERE lease_id = 'carried-busy'").get() as { incarnation: string | null } | undefined;
        return row?.incarnation ?? null;
      };
      await until(() => unhandled.length > 0 || claimIncarnation() === lease!.owner);
      expect(unhandled).toEqual([]);
      expect(busyThrows).toBe(2);
      expect(claimIncarnation()).toBe(lease!.owner);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      channel.parent.stop(false);
      await running;
      try { sleeper.kill("SIGKILL"); } catch { /* gone */ }
      store.close();
    }
  });

  test("B: failed or auth-refused startup heartbeats never publish a healthy marker; transient busy retries then writes", async () => {
    // 1. Zero-loop startup: thrown heartbeat error must not publish marker and must fail startup.
    const blocked = join(base, "blocked-beat");
    const registryPath = join(base, "repos.json");
    expect(await updateRepos(registryPath, () => [blocked])).toMatchObject({ ok: true });
    const before = new Date(Date.now() - 1_000);
    const store = openStore(db);
    const reg = registerRunnerIfIdle(store, { name: "builder-1", host: "here", repos: [], deferredRepos: [blocked], now: before });
    expect(reg.ok).toBe(true);
    if (!reg.ok) { store.close(); return; }
    recordDeferredProjectBlocked(store, { path: blocked, detail: "EPERM: operation not permitted", now: before, platform: "darwin" });
    const build = buildIdentity(PACKAGE_VERSION, fileURLToPath(new URL("./operate.ts", import.meta.url)));

    const chFail = memoryChannel("worker");
    let failReady = false;
    chFail.parent.onMessage(m => { if (m.type === "ready") { failReady = true; chFail.parent.stop(false); } });
    const failCode = await runOperate("up", [], line => lines.push(line), {
      databaseFile: db, agentRunner: agent,
      openDatabase: file => {
        const opened = openStore(file);
        opened.touchRunner = () => { throw new Error("disk I/O failure"); };
        return opened;
      },
      upRole: {
        port: chFail.port,
        start: {
          type: "start", role: "worker", build, containment: null, databaseFile: db,
          config: {
            runner: "builder-1", token: reg.token, repos: [], deferredRepos: [blocked], deferredGenerations: { [blocked]: 0 },
            pinnedRepos: [], projectRoots: [], registryPath, pool, forMs: null, publicUrl: null, stopGraceMs: 1_000, terminal: false, verbose: false, leaseWaitMs: 0,
          },
        },
      },
    });
    expect(failReady).toBe(false);
    expect(failCode).toBe(EXIT.failed);
    expect(readWorkerAdoptionMarker(base)).toBeNull();

    // 2. Zero-loop startup: transient SQLITE_BUSY retries heartbeat, then publishes the marker.
    let busyCount = 0;
    const chRetry = memoryChannel("worker");
    const retryReady = new Promise<void>(done => chRetry.parent.onMessage(m => { if (m.type === "ready") done(); }));
    const retryRunning = runOperate("up", [], line => lines.push(line), {
      databaseFile: db, agentRunner: agent,
      openDatabase: file => {
        const opened = openStore(file);
        const origTouch = opened.touchRunner.bind(opened);
        opened.touchRunner = (name, now) => {
          if (busyCount < 2) {
            busyCount++;
            throw Object.assign(new Error("database is locked"), { errcode: 5 });
          }
          return origTouch(name, now);
        };
        return opened;
      },
      upRole: {
        port: chRetry.port,
        start: {
          type: "start", role: "worker", build, containment: null, databaseFile: db,
          config: {
            runner: "builder-1", token: reg.token, repos: [], deferredRepos: [blocked], deferredGenerations: { [blocked]: 0 },
            pinnedRepos: [], projectRoots: [], registryPath, pool, forMs: null, publicUrl: null, stopGraceMs: 1_000, terminal: false, verbose: false, leaseWaitMs: 0,
          },
        },
      },
    });
    try {
      await Promise.race([retryReady, retryRunning.then(code => { throw new Error(`Worker exited with ${code}: ${lines.join("\n")}`); })]);
      expect(busyCount).toBe(2);
      expect(readWorkerAdoptionMarker(base)).toMatchObject({ version: PACKAGE_VERSION, runner: "builder-1" });
    } finally {
      chRetry.parent.stop(false);
      await retryRunning;
    }

    // 3. Watch startup: auth refusal during startup heartbeat must not publish marker.
    await rm(join(base, "worker-adoption.json"), { force: true });
    store.close();
    const watchToken = registerRunner(db, "builder-watch", repo, new Date());
    let stopWatch = false;
    const watchRun = runOperate("watch", [
      "--runner", "builder-watch", "--token", watchToken, "--repo", repo, "--pool", pool,
      "--for", "120000", "--tick-every", "3600000", "--bridge-every", "3600000", "--reconcile-every", "3600000",
    ], line => lines.push(line), {
      databaseFile: db, agentRunner: agent, shouldStop: () => stopWatch, watchHeartbeatMs: 200,
      openDatabase: file => {
        const opened = openStore(file);
        const origStartEp = opened.startWatchEpisode.bind(opened);
        opened.startWatchEpisode = (episode, now) => {
          const id = origStartEp(episode, now);
          // Rotate credential right before the startup heartbeatRunner call.
          opened.handle.prepare("UPDATE runner SET credential_hash = 'rotated-during-startup' WHERE name = 'builder-watch'").run();
          return id;
        };
        return opened;
      },
    });
    try {
      const code = await watchRun;
      expect(code).not.toBe(EXIT.ok);
      expect(readWorkerAdoptionMarker(base)).toBeNull();
    } finally {
      stopWatch = true;
      await watchRun.catch(() => EXIT.failed);
    }
  });

  test.each(["immediately", "during Git"])("single-process worker latches a stop sent %s before engine startup finishes", async when => {
    const blocked = join(base, "blocked-early-stop");
    const registryPath = join(base, "repos.json");
    expect(await updateRepos(registryPath, () => [blocked])).toMatchObject({ ok: true });
    const before = new Date(Date.now() - 1_000);
    const store = openStore(db);
    const reg = registerRunnerIfIdle(store, { name: "builder-1", host: "here", repos: [], deferredRepos: [blocked], now: before });
    expect(reg.ok).toBe(true);
    if (!reg.ok) { store.close(); return; }
    recordDeferredProjectBlocked(store, { path: blocked, detail: "EPERM: operation not permitted", now: before, platform: "darwin" });
    const channel = memoryChannel("worker");
    const build = buildIdentity(PACKAGE_VERSION, fileURLToPath(new URL("./operate.ts", import.meta.url)));
    let readyFired = false;
    let resolveReady: () => void = () => {};
    const readySeen = new Promise<void>(done => { resolveReady = done; });
    channel.parent.onMessage(message => {
      if (message.type === "ready") { readyFired = true; resolveReady(); }
    });
    const launches = diagnosticsChannel("child_process");
    const probe = Promise.withResolvers<ChildProcess>();
    const gitFile = join(base, "git");
    const path = process.env["PATH"]!;
    const observe = (message: unknown) => {
      const child = (message as { process: ChildProcess }).process;
      child.once("spawn", () => { if (child.spawnfile === gitFile) probe.resolve(child); });
    };
    if (when === "during Git") {
      await writeFile(gitFile, "#!/bin/sh\nread answer\n", { mode: 0o700 });
      process.env["PATH"] = base + delimiter + path;
      launches.subscribe(observe);
    }
    const running = runOperate("up", [], line => lines.push(line), {
      databaseFile: db, agentRunner: agent,
      upRole: {
        port: channel.port,
        start: {
          type: "start", role: "worker", build, containment: null, databaseFile: db,
          config: {
            runner: "builder-1", token: reg.token, repos: [], deferredRepos: [blocked], deferredGenerations: { [blocked]: 0 },
            pinnedRepos: [], projectRoots: [], registryPath, pool, forMs: null, publicUrl: null, stopGraceMs: 1_000, terminal: false, verbose: false, leaseWaitMs: 0,
          },
        },
      },
    });
    let child: ChildProcess | undefined;
    try {
      if (when === "during Git") child = await probe.promise;
      channel.parent.stop(false);
      if (child) expect(child.killed).toBe(true);
      await Promise.race([running, readySeen]);
      expect(readyFired).toBe(false);
      expect(await running).toBe(EXIT.ok);
    } finally {
      launches.unsubscribe(observe);
      process.env["PATH"] = path;
      child?.stdin?.end();
      channel.parent.stop(true);
      await running.catch(() => EXIT.failed);
      store.close();
    }
  });

  test("startup deferred binding keeps deferred authority on busy failures, drains remaining queue items, retries busy repos, and stops visibly on fatal errors", async () => {
    // 1. Exact reproduction: 10 saved deferred projects, concurrency 6, first 6 hit transient SQLITE_BUSY on initial bind.
    const saved: string[] = [];
    for (let i = 1; i <= 10; i++) {
      const dir = join(base, `batch-${i}`);
      await mkdir(dir, { recursive: true });
      await initRepo(args => git(args, dir), dir, "README.md", `repo ${i}\n`);
      saved.push(realpathSync(dir));
    }
    const registryPath = join(base, "repos-b1.json");
    expect(await updateRepos(registryPath, () => saved)).toMatchObject({ ok: true });
    const before = new Date(Date.now() - 1_000);
    const store = openStore(db);
    const reg = registerRunnerIfIdle(store, { name: "builder-b1", host: "here", repos: [], deferredRepos: saved, now: before });
    expect(reg.ok).toBe(true);
    if (!reg.ok) { store.close(); return; }
    const deferredGenerations = Object.fromEntries(saved.map(one => [one, 0]));
    const build = buildIdentity(PACKAGE_VERSION, fileURLToPath(new URL("./operate.ts", import.meta.url)));

    const busyOnce = new Set(saved.slice(0, 6));
    const reportedDeferred: string[][] = [];
    const channel = memoryChannel("worker");
    const readySeen = new Promise<void>(done => {
      channel.parent.onMessage(m => {
        if (m.type === "deferred") reportedDeferred.push([...m.repos]);
        if (m.type === "ready") done();
      });
    });
    const running = runOperate("up", [], line => lines.push(line), {
      databaseFile: db, agentRunner: agent,
      openDatabase: file => {
        const opened = openStore(file);
        const origBind = opened.bindRunnerRepos.bind(opened);
        opened.bindRunnerRepos = (name, repos, now, deferredRepos) => {
          const hit = repos.find(one => busyOnce.has(one));
          if (hit !== undefined) {
            busyOnce.delete(hit);
            throw Object.assign(new Error(`database is locked binding ${hit}`), { errcode: 5 });
          }
          return origBind(name, repos, now, deferredRepos);
        };
        return opened;
      },
      upRole: {
        port: channel.port,
        start: {
          type: "start", role: "worker", build, containment: null, databaseFile: db,
          config: {
            runner: "builder-b1", token: reg.token, repos: [], deferredRepos: saved, startupProbeRepos: saved, deferredGenerations,
            pinnedRepos: [], projectRoots: [], registryPath, pool, forMs: null, publicUrl: null, stopGraceMs: 1_000, terminal: false, verbose: false, leaseWaitMs: 0,
          },
        },
      },
    });
    try {
      await Promise.race([readySeen, running.then(code => { throw new Error(`Worker exited early (${code}): ${lines.join("\n")}`); })]);
      // Tail 4 projects (batch-7..10) MUST connect immediately without being stranded in inFlightStartupProbes.
      await vi.waitFor(() => {
        const bound = store.getRunner("builder-b1")?.runner.repos ?? [];
        for (const tail of saved.slice(6)) expect(bound).toContain(tail);
      }, { timeout: 10_000, interval: 50 });

      // The 6 busy projects MUST still hold deferred authority until their retry succeeds (never silently dropped).
      const whileRetrying = store.getRunner("builder-b1")?.runner;
      expect(busyOnce.size).toBe(0);
      const stillDeferred = whileRetrying?.deferredRepos ?? [];
      const boundSoFar = whileRetrying?.repos ?? [];
      for (const firstSix of saved.slice(0, 6)) {
        expect(boundSoFar.includes(firstSix) || stillDeferred.includes(firstSix)).toBe(true);
      }

      // On the automatic retry (~5 s), all 6 busy projects connect cleanly and deferredRepos drains to empty.
      await vi.waitFor(() => {
        const bound = store.getRunner("builder-b1")?.runner.repos ?? [];
        expect(bound).toHaveLength(10);
      }, { timeout: 15_000, interval: 100 });
      expect(store.getRunner("builder-b1")?.runner.deferredRepos ?? []).toEqual([]);
      expect(reportedDeferred.at(-1)).toEqual([]);
    } finally {
      channel.parent.stop(false);
      await running.catch(() => EXIT.failed);
    }

    // 2. Non-busy (fatal) binding failure during startup probe retains deferred state and visibly stops the worker.
    const fatalRepos = saved.slice(0, 2);
    const fatalRegPath = join(base, "repos-b1-fatal.json");
    expect(await updateRepos(fatalRegPath, () => fatalRepos)).toMatchObject({ ok: true });
    const reg2 = registerRunnerIfIdle(store, { name: "builder-b1-fatal", host: "here", repos: [], deferredRepos: fatalRepos, now: new Date() });
    expect(reg2.ok).toBe(true);
    if (!reg2.ok) { store.close(); return; }
    const fatalCh = memoryChannel("worker");
    const fatalMessages: string[] = [];
    const fatalDeferred: string[][] = [];
    fatalCh.parent.onMessage(m => {
      if (m.type === "fatal") fatalMessages.push(m.detail);
      if (m.type === "deferred") fatalDeferred.push([...m.repos]);
    });
    const fatalCode = await runOperate("up", [], line => lines.push(line), {
      databaseFile: db, agentRunner: agent,
      openDatabase: file => {
        const opened = openStore(file);
        opened.bindRunnerRepos = () => { throw new Error("disk I/O failure"); };
        return opened;
      },
      upRole: {
        port: fatalCh.port,
        start: {
          type: "start", role: "worker", build, containment: null, databaseFile: db,
          config: {
            runner: "builder-b1-fatal", token: reg2.token, repos: [], deferredRepos: fatalRepos, startupProbeRepos: fatalRepos,
            deferredGenerations: Object.fromEntries(fatalRepos.map(one => [one, 0])),
            pinnedRepos: [], projectRoots: [], registryPath: fatalRegPath, pool, forMs: null, publicUrl: null, stopGraceMs: 1_000, terminal: false, verbose: false, leaseWaitMs: 0,
          },
        },
      },
    });
    try {
      expect(fatalCode).toBe(EXIT.failed);
      expect(fatalMessages.join("\n")).toContain("disk I/O failure");
      // Deferred authority was never revoked when binding failed.
      expect(store.getRunner("builder-b1-fatal")?.runner.deferredRepos).toEqual(fatalRepos);
      expect(fatalDeferred).toEqual([]);
    } finally {
      store.close();
    }
  });

  test("D: watch startup errors and earlier cleanup failures still run stopHeartbeat and release the lease", async () => {
    const { runnerToken } = await setup();
    // At 1 ms the heartbeat reads this builder before startup does, as it can at any pace on a busy computer.
    for (const watchHeartbeatMs of [60, 1]) {
      let heartbeatCalls = 0;
      let armed = false;
      let failedAtStartup = false;
      const startupRun = watch(runnerToken, () => false, {
        watchHeartbeatMs,
        openDatabase: file => {
          const opened = openStore(file);
          const origStartEp = opened.startWatchEpisode.bind(opened);
          opened.startWatchEpisode = (episode, now) => {
            armed = true;
            return origStartEp(episode, now);
          };
          const origBeat = opened.heartbeatWatchLease.bind(opened);
          opened.heartbeatWatchLease = (...args) => {
            heartbeatCalls++;
            return origBeat(...args);
          };
          const origGetRunner = opened.getRunner.bind(opened);
          opened.getRunner = name => {
            // The heartbeat reads it inside its own transaction. Failing there is a lost lease, not a failed startup.
            if (armed && name === "builder-1" && !(opened.handle as unknown as { isTransaction: boolean }).isTransaction) {
              armed = false;
              failedAtStartup = true;
              throw new Error("boom during startup adoption");
            }
            return origGetRunner(name);
          };
          return opened;
        },
      });
      expect(await startupRun, lines.join("\n")).toBe(EXIT.failed);
      expect(failedAtStartup).toBe(true);
      const observer = openStore(db);
      try {
        expect(observer.liveWatchLeaseOf("builder-1", new Date())).toBeNull();
        const beatsAtExit = heartbeatCalls;
        await new Promise(resolve => setTimeout(resolve, 180)); // guard: bound verify stopped heartbeat timer does not fire after exit
        expect(heartbeatCalls).toBe(beatsAtExit);
        // Because the lease was cleanly released, a replacement watch acquires it immediately.
        expect(await watch(runnerToken, () => true)).toBe(EXIT.ok);
      } finally {
        observer.close();
      }
    }

    // Earlier cleanup step failing before stopHeartbeat must not skip stopHeartbeat or lease release.
    const registryPath = join(base, "repos-d2.json");
    expect(await updateRepos(registryPath, () => [repo])).toMatchObject({ ok: true });
    let workerHeartbeats = 0;
    const waitSpy = vi.spyOn(DispatchCoordinator.prototype, "waitForRepo").mockRejectedValueOnce(new Error("waitForRepo failed"));
    const channel = memoryChannel("worker");
    const build = buildIdentity(PACKAGE_VERSION, fileURLToPath(new URL("./operate.ts", import.meta.url)));
    const ready = new Promise<void>(done => channel.parent.onMessage(m => { if (m.type === "ready") done(); else lines.push(`[worker] ${JSON.stringify(m)}`); })); // why it ended, if it ends early
    const workerRun = runOperate("up", [], line => lines.push(line), {
      databaseFile: db, agentRunner: agent, watchHeartbeatMs: 60,
      openDatabase: file => {
        const opened = openStore(file);
        const origBeat = opened.heartbeatWatchLease.bind(opened);
        opened.heartbeatWatchLease = (...args) => {
          workerHeartbeats++;
          return origBeat(...args);
        };
        return opened;
      },
      upRole: {
        port: channel.port,
        start: {
          type: "start", role: "worker", build, containment: null, databaseFile: db,
          config: {
            runner: "builder-1", token: runnerToken, repos: [repo], pinnedRepos: [repo], projectRoots: [],
            registryPath, pool, forMs: null, publicUrl: null, stopGraceMs: 1_000, terminal: false, verbose: false, leaseWaitMs: 0,
          },
        },
      },
    });
    const observer2 = openStore(db);
    try {
      await Promise.race([ready, workerRun.then(code => { throw new Error(`Worker exited with ${code}: ${lines.join("\n")}`); })]);
      channel.parent.stop(false);
      await workerRun;
      expect(observer2.liveWatchLeaseOf("builder-1", new Date())).toBeNull();
      const beatsAfterStop = workerHeartbeats;
      await new Promise(resolve => setTimeout(resolve, 180)); // guard: bound verify stopHeartbeat ran despite earlier cleanup throw
      expect(workerHeartbeats).toBe(beatsAfterStop);
    } finally {
      waitSpy.mockRestore();
      channel.parent.stop(true);
      await workerRun.catch(() => EXIT.failed);
      observer2.close();
    }
  });

  test.each([
    { lock: "a moment", restarted: false, stop: false },
    { lock: "for good", restarted: true, stop: false },
    { lock: "for good, and the worker is stopped", restarted: false, stop: true },
  ])("a starting builder whose first write meets another writer's lock waits it out, and says so only when the lock lasts: $lock", async ({ restarted, stop }) => {
    const store = openStore(db);
    const reg = registerRunnerIfIdle(store, { name: "builder-1", host: "here", repos: [repo], now: new Date() });
    if (!reg.ok) throw new Error(reg.reason);
    const writer = new DatabaseSync(db);
    let locked = false;
    const channel = memoryChannel("worker");
    channel.parent.onMessage(message => {
      // The engine is up and the project loops come next: from here their first write meets this lock.
      if (message.type !== "engine-checkpoint" || locked) return;
      writer.exec("PRAGMA busy_timeout = 10000; BEGIN IMMEDIATE");
      locked = true;
    });
    const running = runOperate("up", [], line => lines.push(line), {
      databaseFile: db, agentRunner: agent, loopRelaunchMs: 50,
      upRole: {
        port: { ...channel.port, send: message => { if (message.type === "log") lines.push(message.line); channel.port.send(message); } },
        start: {
          type: "start", role: "worker", build: buildIdentity(PACKAGE_VERSION, fileURLToPath(new URL("./operate.ts", import.meta.url))), containment: null, databaseFile: db,
          config: {
            runner: "builder-1", token: reg.token, repos: [repo], deferredRepos: [], deferredGenerations: {},
            pinnedRepos: [repo], projectRoots: [], registryPath: join(base, "repos.json"), pool, forMs: null, publicUrl: null, stopGraceMs: 1_000, terminal: false, verbose: false, leaseWaitMs: 0,
          },
        },
      },
    });
    const stopped = (): boolean => lines.some(line => /builder stopped \(database is locked/.test(line));
    const refusals = lockRefusals();
    const asks = () => refusals.all.filter(one => one.asked.includes("runWatchLoop"));
    try {
      // Until the loop reports the lock or, still quiet, has asked again after one statement's own wait there would be over.
      await until(() => stopped() || (!restarted && asks().length > 1 && asks().at(-1)!.at - asks()[0]!.at > CONTROL_WRITER_WAIT_MS));
      expect(stopped(), lines.join("\n")).toBe(restarted);
      if (stop) {
        // Stopped while it still waits: a clean end with the lock still held, nothing taken and nothing reported.
        const asked = asks().length;
        channel.parent.stop(false);
        expect(await running, lines.join("\n")).toBe(EXIT.ok);
        expect(writer.isTransaction).toBe(true);
        // Ended by the stop, not because the wait ran out: it never asked for the lock again.
        expect(asks().length - asked).toBe(0);
        expect([stopped(), watchLeaseRow(store, "builder-1", repo)]).toEqual([false, null]);
        return;
      }
      writer.exec("ROLLBACK");
      await until(() => watchLeaseRow(store, "builder-1", repo) !== null);
      await until(() => store.latestWatchEpisode(repo) !== null);
      expect(stopped(), lines.join("\n")).toBe(restarted);
    } finally {
      refusals.stop();
      writer.close();
      channel.parent.stop(false);
      expect(await running, lines.join("\n")).toBe(EXIT.ok);
      store.close();
    }
  });

  test("a watch stopped while its pass waits at another writer's lock claims nothing once the lock frees", async () => {
    const { runnerToken } = await setup();
    let stop = false, done = false;
    const running = runOperate("watch", ["--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool, "--for", "120000", "--tick-every", "50"],
      line => lines.push(line), { databaseFile: db, agentRunner: agent, shouldStop: () => stop, watchHeartbeatMs: 50_000 }).finally(() => { done = true; });
    const other = openStore(db);
    const refusals = lockRefusals();
    try {
      const ask = () => other.requestAcpCheck({ provider: "opencode", runner: "builder-1", model: "a/b", by: "alex" }, new Date());
      // A first check settled: the watch's passes are running, and they take checks.
      const first = ask();
      await until(() => done || !["pending", "running"].includes(other.acpCheck(first)!.state));
      other.handle.exec("BEGIN IMMEDIATE");
      const check = ask();
      // The pass under way gives up at the lock and says so; then the next one starts, by waiting there.
      await until(() => done || lines.some(line => /pass \d+ — database is locked/.test(line)));
      const before = refusals.all.length;
      await until(() => done || refusals.all.slice(before).some(one => one.asked.includes("runWatchLoop") && !one.asked.includes("tickCommand")));
      expect(done, lines.join("\n")).toBe(false);
      stop = true;
      other.handle.exec("COMMIT");
      expect(await running, lines.join("\n")).toBe(EXIT.ok);
      expect(other.acpCheck(check)?.state).toBe("pending");
    } finally {
      stop = true;
      refusals.stop();
      try { other.handle.exec("ROLLBACK"); } catch { /* committed above */ }
      await running;
      other.close();
    }
  });

  test("E: transient failure on a deferred adoption watch relaunches with backoff instead of stopping the worker", async () => {
    const offline = join(base, "offline-relaunch");
    const registryPath = join(base, "repos.json");
    expect(await updateRepos(registryPath, () => [repo, offline])).toMatchObject({ ok: true });
    const before = new Date(Date.now() - 1_000);
    const store = openStore(db);
    const reg = registerRunnerIfIdle(store, { name: "builder-1", host: "here", repos: [repo], deferredRepos: [offline], now: before });
    expect(reg.ok).toBe(true);
    if (!reg.ok) { store.close(); return; }
    store.createTask({ id: "carried-offline", title: "Carry offline host across relaunch" }, before);
    const taskRef = store.refFor("built-in", "carried-offline").id;
    store.placeTask(taskRef, offline);
    const branch = "toolroll/carried-offline";
    const worktree = join(pool, "carried-offline");
    const runId = Number(store.handle.prepare(
      "INSERT INTO run(task_ref,lease_id,runner,role,branch,worktree,started_at,provider_started_at) VALUES(?, 'carried-offline', 'builder-1', 'builder', ?, ?, ?, ?)",
    ).run(taskRef, branch, worktree, before.toISOString(), before.toISOString()).lastInsertRowid);
    const hostDir = createRunHostDir(base, runId);
    const spec = writeRunHostSpec({
      v: 1, runId, runtimeDist: base, hostDir, transport: "plain", file: process.execPath,
      args: [], env: {}, secretEnv: [], owner: "builder",
    });
    const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { stdio: "ignore" });
    await once(sleeper, "spawn");
    const hostStarted = processStart(sleeper.pid!);
    expect(hostStarted).not.toBeNull();
    writeRunHostRecord(base, {
      v: 1, runId, hostDir, specPath: spec.specPath, specDigest: spec.digest, runtimeDist: base,
      pid: sleeper.pid!, started: hostStarted!, role: "builder", provider: "claude", model: null, taskRef, taskId: "carried-offline",
      leaseId: "carried-offline", branch, worktree, phase: "build", lastSeq: 0, createdAt: before.toISOString(),
    });
    const channel = memoryChannel("worker");
    const build = buildIdentity(PACKAGE_VERSION, fileURLToPath(new URL("./operate.ts", import.meta.url)));
    let fatalMsg: string | null = null;
    const ready = new Promise<void>(done => channel.parent.onMessage(message => {
      if (message.type === "ready") done();
      if (message.type === "fatal") fatalMsg = message.detail;
    }));
    let workerEnded = false;
    const running = runOperate("up", [], line => lines.push(line), {
      databaseFile: db, agentRunner: agent, watchHeartbeatMs: 100, loopRelaunchMs: 50,
      upRole: {
        port: channel.port,
        start: {
          type: "start", role: "worker", build, containment: null, databaseFile: db,
          config: {
            runner: "builder-1", token: reg.token, repos: [repo], deferredRepos: [offline], deferredGenerations: { [offline]: 0 },
            pinnedRepos: [repo], projectRoots: [], registryPath, pool, forMs: null, publicUrl: null, stopGraceMs: 1_000, terminal: false, verbose: false, leaseWaitMs: 0,
          },
        },
      },
    }).finally(() => { workerEnded = true; });
    try {
      await Promise.race([ready, running.then(code => { throw new Error(`Worker exited with ${code}: ${lines.join("\n")}`); })]);
      await until(() => watchLeaseRow(store, "builder-1", repo) !== null && watchLeaseRow(store, "builder-1", offline) !== null);
      const initialActiveOwner = watchLeaseRow(store, "builder-1", repo)!.owner;
      const initialOfflineOwner = watchLeaseRow(store, "builder-1", offline)!.owner;
      // Trigger a recoverable lease loss on the deferred adoption watch.
      store.handle.prepare("UPDATE watch_lease SET owner = 'gone-owner', generation = generation + 1, expires_at = ? WHERE runner = ? AND repo = ?")
        .run(new Date(Date.now() - 1_000).toISOString(), "builder-1", offline);
      const liveOfflineOwner = (): string | null => {
        const row = watchLeaseRow(store, "builder-1", offline);
        if (row === null || Date.parse(row.expiresAt) <= Date.now()) return null;
        return row.owner;
      };
      await until(() => workerEnded || (liveOfflineOwner() !== null && liveOfflineOwner() !== initialOfflineOwner && liveOfflineOwner() !== "gone-owner"));
      expect(workerEnded, `worker died fatally (${fatalMsg}): ${lines.join("\n")}`).toBe(false);
      expect(fatalMsg).toBeNull();
      expect(liveOfflineOwner()).not.toBeNull();
      expect([initialOfflineOwner, "gone-owner"]).not.toContain(liveOfflineOwner());
      expect(watchLeaseRow(store, "builder-1", repo)?.owner).toBe(initialActiveOwner);
    } finally {
      channel.parent.stop(false);
      await running;
      try { sleeper.kill("SIGKILL"); } catch { /* gone */ }
      store.close();
    }
  });

  test("a single busy renewal pauses admission before its successful retry", async () => {
    const { runnerToken } = await setup();
    const hook = vi.spyOn(DispatchCoordinator.prototype, "registerRepo");
    const canAdmit = () => hook.mock.calls.at(-1)?.[0].canAdmit() ?? false;
    let refusedOnce = false;
    let admissionAtRetry: boolean | undefined;
    let stopNow = false;
    const running = watch(runnerToken, () => stopNow, {
      openDatabase: file => {
        const store = openStore(file);
        const heartbeat = store.heartbeatWatchLease.bind(store);
        store.heartbeatWatchLease = (...args) => {
          if (refusedOnce) admissionAtRetry ??= canAdmit();
          else if (canAdmit()) {
            refusedOnce = true;
            throw Object.assign(new Error("database is locked"), { errcode: 5 });
          }
          return heartbeat(...args);
        };
        return store;
      },
    });
    try {
      await until(() => admissionAtRetry !== undefined);
      expect(admissionAtRetry).toBe(false);
      await until(canAdmit);
    } finally {
      stopNow = true;
      await running;
      hook.mockRestore();
    }
  });

  // A bounded watch seals the ledger after its first housekeeping tick. A lease alone
  // can be visible while that tick is still doing Git and SQLite work.
  function firstPass() {
    let done = false;
    const openDatabase = (file: string) => {
      const store = openStore(file);
      const seal = store.sealLedger.bind(store);
      store.sealLedger = () => {
        const count = seal();
        done = true;
        return count;
      };
      return store;
    };
    return { openDatabase, sealed: () => done };
  }

  async function waitForRenewal(observer: ReturnType<typeof openStore>, sealed: () => boolean, exited: () => boolean) {
    const lease = observer.handle.prepare("SELECT started_at, heartbeat_at, heartbeat_at > started_at AS renewed FROM watch_lease WHERE runner = ? AND repo = ?");
    const read = () => lease.get("builder-1", repo);
    await until(() => exited() || (sealed() && read()?.["renewed"] === 1), () => ({ sealed: sealed(), lease: read() }));
    expect(exited(), lines.join("\n")).toBe(false);
  }

  function taskProgress(observer: ReturnType<typeof openStore>, id: string) {
    return () => {
      const task = observer.getTask(id);
      const run = task && observer.runsFor(observer.refFor("built-in", id).id)[0];
      return { id, state: task?.state, outcome: run?.outcome, reason: run?.reason };
    };
  }

  test("a busy storm starves renewal past the lease: the builder keeps its project and the next task runs, no person act", async () => {
    const { runnerToken, approverToken } = await setup();
    const observer = openStore(db);
    let stopNow = false;
    let exited = false;
    let storm: ReturnType<typeof lockHolder> | null = null;
    const { openDatabase, sealed } = firstPass();
    const running = watch(runnerToken, () => stopNow || observer.getTask("t-1")?.state === "done", { openDatabase }).finally(() => { exited = true; });
    try {
      await waitForRenewal(observer, sealed, () => exited);
      // The storm: another process holds the write lock, and in the gap the lease runs out (90 s ago), as a renewal
      // starved for longer than the lease would leave it.
      storm = lockHolder(db, "UPDATE watch_lease SET expires_at = ? WHERE runner = ?", [new Date(Date.now() - 90_000).toISOString(), "builder-1"]);
      await storm.locked;
      await until(() => exited || lines.some(line => line.includes("can't prove it still holds the project")));
      expect(exited, lines.join("\n")).toBe(false);
      await storm.release();
      storm = null;
      await until(() => exited || lines.some(line => /renewal late by \d+s/.test(line)));
      expect(exited, lines.join("\n")).toBe(false);
      expect(observer.liveWatchLeaseOf("builder-1", new Date())).toMatchObject({ repo });
      // No person act beyond the ordinary approval of new work: the same watch builds it.
      await approve("t-1", approverToken);
      await until(() => exited, taskProgress(observer, "t-1"));
      const code = await running;
      expect(code).toBe(EXIT.ok);
      expect(observer.getTask("t-1")?.state).toBe("done");
      expect(lines.join("\n")).not.toMatch(/stopping without admitting more work/);
    } finally {
      await storm?.release().catch(() => {});
      stopNow = true;
      await running.catch(() => EXIT.failed);
      observer.close();
    }
  });

  test("a live winner took the project in the gap: the watch stops and never takes it back", async () => {
    const { runnerToken } = await setup();
    const observer = openStore(db);
    let stopNow = false;
    let storm: ReturnType<typeof lockHolder> | null = null;
    let exited = false;
    const { openDatabase, sealed } = firstPass();
    const running = watch(runnerToken, () => stopNow, { openDatabase }).finally(() => { exited = true; });
    try {
      await waitForRenewal(observer, sealed, () => exited);
      const winnerUntil = new Date(Date.now() + 60_000).toISOString();
      storm = lockHolder(db, "UPDATE watch_lease SET owner = 'the-winner', generation = generation + 1, expires_at = ? WHERE runner = ?", [winnerUntil, "builder-1"]);
      await storm.locked;
      await until(() => exited || lines.some(line => line.includes("can't prove it still holds the project")));
      expect(exited, lines.join("\n")).toBe(false);
      await storm.release();
      storm = null;
      await until(() => exited);
      const code = await running;
      expect(code).not.toBe(EXIT.ok);
      expect(lines.join("\n")).toMatch(/another watch took this project over — stopping without admitting more work/);
      expect(watchLeaseRow(observer, "builder-1", repo)).toMatchObject({ owner: "the-winner", expiresAt: winnerUntil });
    } finally {
      await storm?.release().catch(() => {});
      stopNow = true;
      await running.catch(() => EXIT.failed);
      observer.close();
    }
  });

  test("a busy storm hits mid-tick (after writerFree, during git): the watch keeps running and proves custody", async () => {
    const { runnerToken, approverToken } = await setup();
    const observer = openStore(db);
    let stopNow = false;
    let exited = false;
    let storm: ReturnType<typeof lockHolder> | null = null;
    let releaseSymbolicRef!: () => void;
    const allowSymbolicRef = new Promise<void>(resolve => { releaseSymbolicRef = resolve; });
    let pausedOnce = false;
    const gitRunner: Runner = async (file, args, options) => {
      if (!pausedOnce && args[0] === "symbolic-ref") {
        pausedOnce = true;
        await allowSymbolicRef;
      }
      return exec(file, args, options);
    };
    const running = watch(runnerToken, () => stopNow || observer.getTask("t-mid")?.state === "done", { gitRunner }).finally(() => { exited = true; });
    try {
      // Fact: tickCommand has passed writerFree and yielded at git symbolic-ref before its SQLite writes.
      await until(() => pausedOnce || exited);
      expect(exited, lines.join("\n")).toBe(false);
      storm = lockHolder(db, "UPDATE watch_lease SET expires_at = ? WHERE runner = ?", [new Date(Date.now() - 90_000).toISOString(), "builder-1"]);
      await storm.locked;
      releaseSymbolicRef();
      await until(() => exited || lines.some(line => line.includes("can't prove it still holds the project")));
      expect(exited, lines.join("\n")).toBe(false);
      await storm.release();
      storm = null;
      await until(() => exited || lines.some(line => /renewal late by \d+s/.test(line)));
      expect(exited, lines.join("\n")).toBe(false);
      await approve("t-mid", approverToken);
      await until(() => exited, taskProgress(observer, "t-mid"));
      const code = await running;
      expect(code, lines.join("\n")).toBe(EXIT.ok);
      expect(observer.getTask("t-mid")?.state).toBe("done");
      expect(lines.join("\n")).not.toMatch(/stayed busy for 15 seconds|stopping without admitting more work/);
    } finally {
      releaseSymbolicRef();
      await storm?.release().catch(() => {});
      stopNow = true;
      await running.catch(() => EXIT.failed);
      observer.close();
    }
  });

  test("a busy storm hits during a claimed ACP check (past failAcpCheck): the watch clears the stranded check once writable so later checks run", async () => {
    const { runnerToken } = await setup();
    const bin = join(base, "bin");
    await mkdir(bin, { recursive: true });
    const fakeBin = join(bin, "opencode");
    await writeFile(fakeBin, "#!/bin/sh\nexit 0\n");
    await chmod(fakeBin, 0o755);
    const savedPath = process.env["PATH"];
    process.env["PATH"] = `${bin}${delimiter}${savedPath ?? ""}`;

    const observer = openStore(db);
    const now = new Date();
    const firstId = observer.requestAcpCheck({ provider: "opencode", runner: "builder-1", model: "fake/model", repo, by: "alex" }, now);
    const secondId = observer.requestAcpCheck({ provider: "opencode", runner: "builder-1", model: "fake/model", repo, by: "alex" }, now);

    let stopNow = false;
    let exited = false;
    let storm: ReturnType<typeof lockHolder> | null = null;
    let enteredWorktree!: () => void;
    let releaseWorktree!: () => void;
    const atWorktree = new Promise<void>(resolve => { enteredWorktree = resolve; });
    const allowWorktree = new Promise<void>(resolve => { releaseWorktree = resolve; });
    let pausedOnce = false;
    const gitRunner: Runner = async (file, args, options) => {
      if (args[0] === "worktree" && args[1] === "add") {
        if (!pausedOnce) {
          pausedOnce = true;
          enteredWorktree();
          await allowWorktree;
        }
        // Fail checkout creation so check() immediately tries to failAcpCheck while SQLite is locked (first check)
        // and finishes quickly without spawning an agent (second check).
        return { code: 1, stdout: "", stderr: "simulated worktree failure", timedOut: false, notFound: false };
      }
      return exec(file, args, options);
    };
    const running = watch(runnerToken, () => stopNow, { gitRunner }).finally(() => { exited = true; });
    try {
      // Fact: firstId has been claimed ('running') and bound, and check() yielded at pool.lease (git worktree add).
      await atWorktree;
      expect(observer.acpCheck(firstId)?.state).toBe("running");
      storm = lockHolder(db, "UPDATE watch_lease SET heartbeat_at = heartbeat_at WHERE runner = ?", ["builder-1"]);
      await storm.locked;
      releaseWorktree();
      // Hold the lock until both the ACP check's own bounded retries AND a heartbeat have observed the busy database.
      await until(() => exited || (lines.some(line => line.includes("can't prove it still holds the project")) && lines.some(line => line.includes("database is locked"))));
      expect(exited, lines.join("\n")).toBe(false);
      // Confirm firstId actually stayed 'running' while SQLite remained locked through check write + failAcpCheck.
      expect(observer.acpCheck(firstId)?.state).toBe("running");

      await storm.release();
      storm = null;
      // Once writable, the watch must clear firstId before moving on, unblocking secondId on the same runner.
      await until(() => exited || (observer.acpCheck(firstId)?.state !== "running" && observer.acpCheck(secondId)?.state !== "pending" && observer.acpCheck(secondId)?.state !== "running"));
      expect(exited, lines.join("\n")).toBe(false);
      expect(observer.acpCheck(firstId)?.state).toBe("failed");
      expect(observer.acpCheck(secondId)?.state).toBe("failed");
      expect(observer.acpCheck(secondId)?.result).toContain("simulated worktree failure");

      stopNow = true;
      expect(await running, lines.join("\n")).toBe(EXIT.ok);
    } finally {
      releaseWorktree();
      await storm?.release().catch(() => {});
      stopNow = true;
      await running.catch(() => EXIT.failed);
      observer.close();
      if (savedPath === undefined) delete process.env["PATH"]; else process.env["PATH"] = savedPath;
    }
  });

  test("shutdown during a brief busy storm retries final writes, records episode end, and releases the lease for an immediate replacement", async () => {
    const { runnerToken } = await setup();
    const observer = openStore(db);
    let stopNow = false;
    let storm: ReturnType<typeof lockHolder> | null = null;
    const { openDatabase, sealed } = firstPass();
    const running = watch(runnerToken, () => stopNow, { openDatabase });
    try {
      // Fact: reconciliation and the first housekeeping pass completed (ticks >= 1) before the busy storm hits shutdown.
      await until(sealed);
      storm = lockHolder(db, "UPDATE watch_lease SET heartbeat_at = heartbeat_at WHERE runner = ?", ["builder-1"]);
      await storm.locked;
      stopNow = true;
      // Fact: shutdown hit SQLITE_BUSY on its final writes and entered its bounded retry loop.
      await until(() => lines.some(line => line.includes("retrying final writes")));
      await storm.release();
      storm = null;
      const code = await running;
      expect(code, lines.join("\n")).toBe(EXIT.ok);
      const episode = observer.latestWatchEpisode(repo);
      expect(episode?.endedAt).not.toBeNull();
      expect(episode?.ticks).toBeGreaterThanOrEqual(1);
      expect(observer.liveWatchLeaseOf("builder-1", new Date())).toBeNull();
      // Immediate replacement watch is NOT refused with watch-busy.
      const replacementCode = await watch(runnerToken, () => true);
      expect(replacementCode, lines.join("\n")).toBe(EXIT.ok);
    } finally {
      await storm?.release().catch(() => {});
      stopNow = true;
      await running.catch(() => EXIT.failed);
      observer.close();
    }
  });

  test("shutdown whose final writes stay blocked past the deadline returns not-ok with the reason instead of claiming ok", async () => {
    const { runnerToken } = await setup();
    const observer = openStore(db);
    let stopNow = false;
    let storm: ReturnType<typeof lockHolder> | null = null;
    const { openDatabase, sealed } = firstPass();
    const running = watch(
      runnerToken,
      () => stopNow,
      { openDatabase, watchShutdownWriteMs: 400 },
      ["--json"],
    );
    try {
      await until(sealed);
      storm = lockHolder(db, "UPDATE watch_lease SET heartbeat_at = heartbeat_at WHERE runner = ?", ["builder-1"]);
      await storm.locked;
      stopNow = true;
      const code = await running;
      expect(code, lines.join("\n")).toBe(EXIT.failed);
      const report = envelope(lines);
      expect(report).toMatchObject({ ok: false, reason: "shutdown-failed" });
      expect(String(report.message ?? "")).toMatch(/episode end|lease release/);
    } finally {
      await storm?.release().catch(() => {});
      stopNow = true;
      await running.catch(() => EXIT.failed);
      observer.close();
    }
  });

  test("shutdown shortens the watch lease expiry on entry so if the database locks before final release, a replacement can take over promptly", async () => {
    const { runnerToken, approverToken } = await setup();
    const observer = openStore(db);
    let stopNow = false;
    let storm: ReturnType<typeof lockHolder> | null = null;
    let enteredAgent = false;
    let releaseAgent!: () => void;
    const allowAgent = new Promise<void>(resolve => { releaseAgent = resolve; });
    const blockingAgent: Runner = async (file, args, options) => {
      enteredAgent = true;
      await allowAgent;
      return agent(file, args, options);
    };
    const running = watch(
      runnerToken,
      () => stopNow,
      { agentRunner: blockingAgent, watchShutdownWriteMs: 300 },
      ["--json"],
    );
    try {
      await until(() => observer.liveWatchLeaseOf("builder-1", new Date()) !== null);
      await approve("t-drain", approverToken);
      await until(() => enteredAgent, taskProgress(observer, "t-drain"));
      // Normal lease is ~60 s out; now stop while the build drains so shutdown shortens the lease expiry on entry.
      stopNow = true;
      await until(() => {
        const row = watchLeaseRow(observer, "builder-1", repo);
        return row !== null && Date.parse(row.expiresAt) - Date.now() < 5_000;
      });
      // Now lock SQLite through the end of drain and final cleanup so releaseWatchLease cannot commit.
      storm = lockHolder(db, "UPDATE watch_lease SET heartbeat_at = heartbeat_at WHERE runner = ?", ["builder-1"]);
      await storm.locked;
      releaseAgent();
      const code = await running;
      expect(code, lines.join("\n")).toBe(EXIT.failed);
      expect(envelope(lines)).toMatchObject({ ok: false, reason: "shutdown-failed" });
      await storm.release();
      storm = null;
      // Because shutdown shortened the lease expiry to ~2 s instead of 60 s, the lease lapses promptly and a
      // replacement watch takes over cleanly.
      await until(() => observer.liveWatchLeaseOf("builder-1", new Date()) === null);
      const replacementCode = await watch(runnerToken, () => true);
      expect(replacementCode, lines.join("\n")).toBe(EXIT.ok);
    } finally {
      releaseAgent();
      await storm?.release().catch(() => {});
      stopNow = true;
      await running.catch(() => EXIT.failed);
      observer.close();
    }
  });

  test("a renewal already waiting for the database when the watch stops keeps the short lease, not a full one", async () => {
    const { runnerToken, approverToken } = await setup();
    const observer = openStore(db);
    let stopNow = false, enteredAgent = false;
    let storm: ReturnType<typeof lockHolder> | null = null;
    let releaseAgent!: () => void;
    const allowAgent = new Promise<void>(resolve => { releaseAgent = resolve; });
    const running = watch(runnerToken, () => stopNow, {
      agentRunner: async (file, args, options) => { enteredAgent = true; await allowAgent; return agent(file, args, options); },
      watchHeartbeatMs: 6_000,
    }, ["--json"]);
    const renewedAt = () => String(observer.handle.prepare("SELECT heartbeat_at FROM watch_lease WHERE runner = ?").get("builder-1")!["heartbeat_at"]);
    const leaseLeft = () => Date.parse(watchLeaseRow(observer, "builder-1", repo)!.expiresAt) - Date.now();
    try {
      await until(() => observer.liveWatchLeaseOf("builder-1", new Date()) !== null);
      await approve("t-drain", approverToken);
      await until(() => enteredAgent, taskProgress(observer, "t-drain"));
      storm = lockHolder(db, "UPDATE watch_lease SET heartbeat_at = heartbeat_at WHERE runner = ?", ["builder-1"]);
      await storm.locked;
      // The next renewal is due within 6 s and then waits up to 3 s for this lock: stop inside that wait.
      const due = Date.parse(renewedAt()) + 6_000;
      await until(() => Date.now() > due + 1_000);
      stopNow = true;
      await until(() => Date.now() > due + 1_800);
      await storm.release();
      storm = null;
      await until(() => renewedAt() >= new Date(due).toISOString());
      expect(leaseLeft()).toBeLessThan(10_000);
    } finally {
      releaseAgent();
      await storm?.release().catch(() => {});
      stopNow = true;
      await running.catch(() => EXIT.failed);
      observer.close();
    }
  });
});

/**
 * Self-healing, item 3, over the real `up` (one process, a real store and git): a project loop that stopped for a
 * typed transient reason is started again through the lease door. Each "no" case asserts recovery does NOT happen.
 */
describe("self-healing: up restarts a project loop that stopped", () => {
  let base: string;
  let repo: string;
  let db: string;
  let lines: string[] = [];

  beforeEach(async () => {
    base = realpathSync(await mkdtemp(join(tmpdir(), "so-up-heal-")));
    repo = join(base, "project");
    db = join(base, "orders.db");
    copyRepo(repo);
    lines = [];
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  const until = watchWait(() => lines);
  const said = (pattern: RegExp): boolean => lines.some(line => pattern.test(line));
  const up = async (extra: Partial<Parameters<typeof runOperate>[3]> = {}) => runOperate("up", ["--repo", repo, "--port", String(await freePort()), "--for", "120000"], line => lines.push(line), {
    databaseFile: db, upSeams: { terminal: false, env: {} }, watchHeartbeatMs: 100, loopRelaunchMs: 50, ...extra,
  });
  /** Starts `up`, waits for its project lease, and hands the live row to the test; always stops `up` after. */
  const withUp = async (body: (observer: ReturnType<typeof openStore>, held: { runner: string; owner: string }, ended: () => boolean) => Promise<void>, expectCode: (code: number) => void) => {
    let done = false;
    const running = up().finally(() => { done = true; });
    let observer = null as ReturnType<typeof openStore> | null;
    try {
      await until(() => {
        if (done) return true;
        try { observer ??= openStore(db); return live(observer) !== null; } catch { return false; }
      });
      expect(done, lines.join("\n")).toBe(false);
      await body(observer!, live(observer!)!, () => done);
    } finally {
      if (!done) process.emit("SIGINT");
      expectCode(await running);
      observer?.close();
    }
  };
  const builderNotices = (store: ReturnType<typeof openStore>): string[] =>
    store.handle.prepare("SELECT subject FROM notification WHERE kind = 'builder-restart' ORDER BY id").all().map(row => String(row["subject"]));
  const live = (store: ReturnType<typeof openStore>) =>
    store.handle.prepare("SELECT runner, owner FROM watch_lease WHERE repo = ? AND expires_at > ?").get(repo, new Date().toISOString()) as { runner: string; owner: string } | undefined ?? null;

  test("another owner took the project and died: the loop restarts through the lease door and recovers it", async () => {
    await withUp(async (observer, held) => {
      // One statement, as a takeover would leave the row (owner rewritten, generation bumped), its holder already gone.
      observer.handle.prepare("UPDATE watch_lease SET owner = 'gone-owner', generation = generation + 1, expires_at = ? WHERE runner = ?")
        .run(new Date(Date.now() - 1_000).toISOString(), held.runner);
      await until(() => said(/builder restarted automatically/));
      const now = live(observer);
      expect(now).not.toBeNull();
      expect([held.owner, "gone-owner"]).not.toContain(now!.owner);
      expect(said(/Toolroll is restarting it in \d+s/)).toBe(true);
      // The outbox's one word, said once the replacement held its lease (builder-notice.ts).
      expect(builderNotices(observer)).toEqual([expect.stringMatching(/^Builder for \S+ stopped at .+; restarted automatically$/)]);
    }, code => expect(code, lines.join("\n")).toBe(EXIT.ok));
  });

  test("a live winner holds the project: the relaunch waits and never takes it", async () => {
    const winnerUntil = new Date(Date.now() + 90_000).toISOString();
    await withUp(async observer => {
      observer.handle.prepare("UPDATE watch_lease SET owner = 'the-winner', generation = generation + 1, expires_at = ? WHERE repo = ?").run(winnerUntil, repo);
      // Several relaunches, each refused at the door while the winner's lease stands.
      await until(() => lines.filter(line => /Toolroll is restarting it in/.test(line)).length >= 3);
      expect(watchLeaseRow(observer, live(observer)!.runner, repo)).toMatchObject({ owner: "the-winner", expiresAt: winnerUntil });
      expect(said(/builder restarted automatically/)).toBe(false);
      // Never "restarted automatically" in the outbox for a builder that isn't back.
      expect(builderNotices(observer).filter(one => /restarted automatically/.test(one))).toEqual([]);
    }, code => expect(code, lines.join("\n")).toBe(EXIT.ok));
  });

  test("an app update holds admission: the relaunch waits, and restarts once the update lets go", async () => {
    await withUp(async (observer, held) => {
      installUpdateGate(observer.raw(), "00000000-0000-4000-8000-000000000003");
      // The lease runs out while the update holds admission: its late renewal is refused, not revived.
      observer.handle.prepare("UPDATE watch_lease SET expires_at = ? WHERE runner = ? AND repo = ?").run(new Date(Date.now() - 1_000).toISOString(), held.runner, repo);
      await until(() => said(/still restarting: waiting for the app update to finish/));
      expect(live(observer)).toBeNull();
      expect(said(/builder restarted automatically/)).toBe(false);
      removeUpdateGate(observer.raw(), "00000000-0000-4000-8000-000000000003");
      await until(() => said(/builder restarted automatically/));
      expect(live(observer)).not.toBeNull();
    }, code => expect(code, lines.join("\n")).toBe(EXIT.ok));
  });

  test("a rotated credential is identity, not a transient stop: the worker stops and nothing restarts", async () => {
    await withUp(async (observer, held, ended) => {
      observer.handle.prepare("UPDATE runner SET credential_hash = 'rotated-elsewhere' WHERE name = ?").run(held.runner);
      // `up` ends by itself: no person stops it, and no loop is started again.
      await until(ended);
      expect(said(/credential no longer holds \(bad-token\)/)).toBe(true);
      expect(said(/Toolroll is restarting it/)).toBe(false);
      expect(live(observer)).toBeNull();
    }, () => { /* up reports this stop in words; its exit code is unchanged by this arc */ });
    expect(said(/builder restarted automatically/)).toBe(false);
  });

  test("up propagates a worker's shutdown-failed result instead of printing Toolroll stopped and exiting zero", async () => {
    let done = false;
    const running = up({ watchShutdownWriteMs: 300 }).finally(() => { done = true; });
    let observer = null as ReturnType<typeof openStore> | null;
    let storm: ReturnType<typeof lockHolder> | null = null;
    try {
      await until(() => {
        if (done) return true;
        try { observer ??= openStore(db); return live(observer) !== null; } catch { return false; }
      });
      expect(done, lines.join("\n")).toBe(false);
      const held = live(observer!)!;
      // Lock SQLite so the worker's watch cannot commit its episode end or lease release during shutdown.
      storm = lockHolder(db, "UPDATE watch_lease SET heartbeat_at = heartbeat_at WHERE runner = ?", [held.runner]);
      await storm.locked;
      process.emit("SIGINT");
      // Wait for the worker's watch to give up on its final writes and report shutdown-failed, then release the lock
      // before runner retirement finishes (Astra's exact race: up must still fail instead of exiting 0).
      await until(() => done || said(/watch stopped, but could not commit/));
      await storm.release();
      storm = null;
      const code = await running;
      expect(said(/watch stopped, but could not commit/)).toBe(true);
      expect(code, lines.join("\n")).toBe(EXIT.failed);
      expect(said(/Toolroll stopped\./)).toBe(false);
    } finally {
      await storm?.release().catch(() => {});
      if (!done) process.emit("SIGINT");
      await running.catch(() => EXIT.failed);
      observer?.close();
    }
  });

  test("up closes its console before closing the store even when SQLite stays locked past runner sign-off", async () => {
    const port = await freePort();
    let done = false;
    const running = runOperate("up", ["--repo", repo, "--port", String(port), "--for", "120000"], line => lines.push(line), {
      databaseFile: db, upSeams: { terminal: false, env: {} }, watchHeartbeatMs: 100, loopRelaunchMs: 50, watchShutdownWriteMs: 300,
    }).finally(() => { done = true; });
    let observer = null as ReturnType<typeof openStore> | null;
    let storm: ReturnType<typeof lockHolder> | null = null;
    try {
      await until(() => {
        if (done) return true;
        try { observer ??= openStore(db); return live(observer) !== null; } catch { return false; }
      });
      expect(done, lines.join("\n")).toBe(false);
      const held = live(observer!)!;
      // Keep SQLite write-locked through both the worker's shutdown deadline and up's runner retirement until after
      // `up` returns and closes its shared store: the console must already be closed so its timers never touch it.
      storm = lockHolder(db, "UPDATE watch_lease SET heartbeat_at = heartbeat_at WHERE runner = ?", [held.runner]);
      await storm.locked;
      process.emit("SIGINT");
      const code = await running;
      expect(code, lines.join("\n")).toBe(EXIT.failed);
      await new Promise<void>((resolve, reject) => {
        const probe = createServer();
        probe.once("error", reject);
        probe.listen(port, "127.0.0.1", () => probe.close(() => resolve()));
      });
      await new Promise(resolve => setTimeout(resolve, 250)); // guard: bound post-close window past multiple 80 ms console poll ticks
    } finally {
      await storm?.release().catch(() => {});
      if (!done) process.emit("SIGINT");
      await running.catch(() => EXIT.failed);
      observer?.close();
    }
  });

  test("seven project watches renewing leases under a SQLite write lock never block the worker event loop", async () => {
    const repos: string[] = [repo];
    for (let i = 1; i < 7; i++) {
      const r = join(base, `project-${i}`);
      await mkdir(r, { recursive: true });
      await exec("git", ["init", "-q", "-b", "main"], { cwd: r });
      await exec("git", ["config", "user.email", "test@example.com"], { cwd: r });
      await exec("git", ["config", "user.name", "Test"], { cwd: r });
      await writeFile(join(r, "README.md"), `hello ${i}\n`);
      await exec("git", ["add", "."], { cwd: r });
      await exec("git", ["commit", "-qm", "first"], { cwd: r });
      repos.push(r);
    }
    let done = false;
    const running = runOperate(
      "up",
      ["--repo", repos.join(","), "--port", String(await freePort()), "--for", "120000"],
      line => lines.push(line),
      { databaseFile: db, upSeams: { terminal: false, env: {} }, watchHeartbeatMs: 200, loopRelaunchMs: 50 },
    ).finally(() => { done = true; });
    let observer = null as ReturnType<typeof openStore> | null;
    let storm: ReturnType<typeof lockHolder> | null = null;
    try {
      await until(() => {
        if (done) return true;
        try {
          observer ??= openStore(db);
          const rows = observer.handle.prepare("SELECT repo FROM watch_lease WHERE heartbeat_at > started_at AND expires_at > ?").all(new Date().toISOString());
          return repos.every(project => rows.some(row => row["repo"] === project));
        } catch { return false; }
      });
      expect(done, lines.join("\n")).toBe(false);
      const runnerRow = observer!.handle.prepare("SELECT runner FROM watch_lease LIMIT 1").get() as { runner: string };
      // Count each project once in each phase, even if one loop reports twice.
      const allReported = (since: number, message: string) =>
        repos.every(project => lines.slice(since).some(line => line.includes(` on ${project}: ${message}`)));
      const beforeLock = lines.length;
      storm = lockHolder(db, "UPDATE watch_lease SET heartbeat_at = heartbeat_at WHERE runner = ?", [runnerRow.runner]);
      await storm.locked;
      await until(() => allReported(beforeLock, "the database is busy, so this worker can't prove it still holds the project yet"));
      const beforeRelease = lines.length;
      await storm.release();
      storm = null;
      await until(() => allReported(beforeRelease, "proved it still holds the project"));
      // Reconcile runs in this process only here (`up` gives it to its housekeeper), and its time is the machine's speed.
      const blocks = lines.filter(line => /event loop blocked for /.test(line) && !/reconcile:/.test(line));
      expect(blocks, lines.join("\n")).toEqual([]);
    } finally {
      await storm?.release().catch(() => {});
      if (!done) process.emit("SIGINT");
      await running.catch(() => EXIT.failed);
      observer?.close();
    }
  });

  test("lease proof absorbs a transient SQLite write lock (>250 ms) off-loop without dropping custody", async () => {
    const runnerToken = registerRunner(db, "builder-1", repo, new Date());
    let stop = false, done = false;
    let elapsed = 0, busyAt: number | undefined;
    const running = runOperate(
      "watch",
      [
        "--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", join(base, "pool"),
        "--for", "120000", "--tick-every", "3600000", "--bridge-every", "3600000", "--reconcile-every", "3600000",
      ],
      line => lines.push(line),
      { databaseFile: db, shouldStop: () => stop, watchHeartbeatMs: 1_200,
        watchRenewalNow: phase => {
          if (phase === "busy") busyAt = elapsed;
          return elapsed;
        } },
    ).finally(() => { done = true; });
    let observer = null as ReturnType<typeof openStore> | null;
    let holder: ReturnType<typeof lockHolder> | null = null;
    const readHeartbeat = (store: ReturnType<typeof openStore>): string | null => {
      const row = store.handle.prepare("SELECT heartbeat_at FROM watch_lease WHERE runner = ? AND repo = ?").get("builder-1", repo) as { heartbeat_at?: string } | undefined;
      return typeof row?.heartbeat_at === "string" ? row.heartbeat_at : null;
    };
    try {
      await until(() => {
        if (done) return true;
        try {
          observer ??= openStore(db);
          return readHeartbeat(observer) !== null;
        } catch { return false; }
      });
      expect(done, lines.join("\n")).toBe(false);
      holder = lockHolder(db, "UPDATE watch_lease SET heartbeat_at = heartbeat_at WHERE repo = ?", [repo]);
      await holder.locked;
      const initialBeat = readHeartbeat(observer!)!;
      const lease = watchLeaseRow(observer!, "builder-1", repo)!;
      // Start at a real contended renewal. Keep the writer until another probe sees
      // 350 ms of contention, past the old 250 ms budget but inside this beat's 600 ms.
      busyAt = undefined;
      await until(() => busyAt === 0 || done);
      expect(done, lines.join("\n")).toBe(false);
      elapsed = 350;
      await until(() => busyAt === elapsed || done || said(/can't prove it still holds/));
      expect(busyAt, lines.join("\n")).toBe(elapsed);
      await holder.release();
      holder = null;
      await until(() => {
        const beat = readHeartbeat(observer!);
        return done || (beat !== null && beat > initialBeat);
      });
      expect(done, lines.join("\n")).toBe(false);
      expect(watchLeaseRow(observer!, "builder-1", repo)).toMatchObject({ owner: lease.owner, generation: lease.generation });
      expect(lines.filter(line => /can't prove it still holds the project/.test(line)), lines.join("\n")).toEqual([]);
      expect(lines.filter(line => /event loop blocked for /.test(line)), lines.join("\n")).toEqual([]);
    } finally {
      await holder?.release().catch(() => {});
      stop = true;
      await running;
      observer?.close();
    }
  });
});
