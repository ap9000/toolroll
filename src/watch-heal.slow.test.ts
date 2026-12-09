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
import { once } from "node:events";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildIdentity, memoryChannel } from "./up-processes.js";
import { PACKAGE_VERSION } from "./version.js";
import { realProcessProbe } from "./runner-process.js";
import { createRunHostDir, writeRunHostRecord, writeRunHostSpec } from "./run-host.js";
import { readWorkerAdoptionMarker } from "./update-primitives.js";
import { updateRepos } from "./repos.js";
import { DispatchCoordinator } from "./dispatch-worker.js";
import { runOperate, EXIT } from "./operate.js";
import { run as exec } from "./exec.js";
import { openStore, watchLeaseRow } from "./store.js";
import { acquire, currentClaim } from "./claim.js";
import { registerRunnerIfIdle } from "./runner.js";
import { recordDeferredProjectBlocked, requestDeferredProjectRetry } from "./deferred-project-access.js";
import { workerAdoptedIfApplicable, type RuntimeUpdateJournal } from "./toolroll-update.js";
import type { Runner } from "./builder.js";
import { OK, AGENT_SAID, registerRunner, concludeDone } from "../test/tick-kit.js";
import { termsArgs } from "../test/approval-terms.js";
import { freePort } from "../test/free-port.js";
import { fakePid } from "../test/fake-pid.js";
import { installUpdateGate, removeUpdateGate } from "./update-gate.js";
import { initRepo } from "../test/git-identity.js";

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

  /** Resolves when `check` holds, polled every 20 ms; the test's own timeout is the ceiling, never a fixed window. */
  const until = async (check: () => boolean): Promise<void> => {
    while (!check()) await new Promise(resolve => setTimeout(resolve, 20)); // guard: bound poll interval; the wait is on the fact, the test timeout is the ceiling
  };

  beforeEach(async () => {
    base = realpathSync(await mkdtemp(join(tmpdir(), "so-watch-heal-")));
    repo = join(base, "repo");
    db = join(base, "queue.db");
    pool = join(base, "pool");
    await initRepo(git, repo);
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
    writeRunHostRecord(base, { v: 1, runId, hostDir, specPath: spec.specPath, specDigest: spec.digest, runtimeDist: base,
      pid: fakePid(1), started: "fixture", role: "builder", provider: "claude", model: null, taskRef, taskId,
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
    const host = vi.spyOn(realProcessProbe, "exists").mockReturnValue("present");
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
      host.mockRestore();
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

  test("a zero-loop worker startup leaves another runner's fresh claim intact", async () => {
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
      channel.parent.stop(false);
      await running;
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

  test("a busy storm starves renewal past the lease: the builder keeps its project and the next task runs, no person act", async () => {
    const { runnerToken, approverToken } = await setup();
    const observer = openStore(db);
    let stopNow = false;
    let exited = false;
    let storm: ReturnType<typeof lockHolder> | null = null;
    const running = watch(runnerToken, () => stopNow || observer.getTask("t-1")?.state === "done").finally(() => { exited = true; });
    try {
      await until(() => exited || observer.liveWatchLeaseOf("builder-1", new Date()) !== null);
      expect(exited, lines.join("\n")).toBe(false);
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
    const running = watch(runnerToken, () => stopNow);
    try {
      await until(() => observer.liveWatchLeaseOf("builder-1", new Date()) !== null);
      const winnerUntil = new Date(Date.now() + 60_000).toISOString();
      storm = lockHolder(db, "UPDATE watch_lease SET owner = 'the-winner', generation = generation + 1, expires_at = ? WHERE runner = ?", [winnerUntil, "builder-1"]);
      await storm.locked;
      await storm.release();
      storm = null;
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
    let enteredSymbolicRef!: () => void;
    let releaseSymbolicRef!: () => void;
    const atSymbolicRef = new Promise<void>(resolve => { enteredSymbolicRef = resolve; });
    const allowSymbolicRef = new Promise<void>(resolve => { releaseSymbolicRef = resolve; });
    let pausedOnce = false;
    const gitRunner: Runner = async (file, args, options) => {
      if (!pausedOnce && args[0] === "symbolic-ref") {
        pausedOnce = true;
        enteredSymbolicRef();
        await allowSymbolicRef;
      }
      return exec(file, args, options);
    };
    const running = watch(runnerToken, () => stopNow || observer.getTask("t-mid")?.state === "done", { gitRunner }).finally(() => { exited = true; });
    try {
      // Fact: tickCommand has passed writerFree and yielded at git symbolic-ref before its SQLite writes.
      await atSymbolicRef;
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
    let firstPassDone!: () => void;
    const afterFirstPass = new Promise<void>(resolve => { firstPassDone = resolve; });
    const openDatabase = (file: string) => {
      const store = openStore(file);
      const realSeal = store.sealLedger.bind(store);
      store.sealLedger = () => {
        firstPassDone();
        return realSeal();
      };
      return store;
    };
    const running = watch(runnerToken, () => stopNow, { openDatabase });
    try {
      // Fact: reconciliation and the first housekeeping pass completed (ticks >= 1) before the busy storm hits shutdown.
      await afterFirstPass;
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
    let firstPassDone!: () => void;
    const afterFirstPass = new Promise<void>(resolve => { firstPassDone = resolve; });
    const openDatabase = (file: string) => {
      const store = openStore(file);
      const realSeal = store.sealLedger.bind(store);
      store.sealLedger = () => {
        firstPassDone();
        return realSeal();
      };
      return store;
    };
    const running = watch(
      runnerToken,
      () => stopNow,
      { openDatabase, watchShutdownWriteMs: 400 },
      ["--json"],
    );
    try {
      await afterFirstPass;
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
    let enteredAgent!: () => void;
    let releaseAgent!: () => void;
    const atAgent = new Promise<void>(resolve => { enteredAgent = resolve; });
    const allowAgent = new Promise<void>(resolve => { releaseAgent = resolve; });
    const blockingAgent: Runner = async (file, args, options) => {
      enteredAgent();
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
      await atAgent;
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
    await mkdir(repo, { recursive: true });
    await exec("git", ["init", "-q", "-b", "main"], { cwd: repo });
    await exec("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    await exec("git", ["config", "user.name", "Test"], { cwd: repo });
    await writeFile(join(repo, "README.md"), "hello\n");
    await exec("git", ["add", "."], { cwd: repo });
    await exec("git", ["commit", "-qm", "first"], { cwd: repo });
    lines = [];
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  const until = async (check: () => boolean): Promise<void> => {
    while (!check()) await new Promise(resolve => setTimeout(resolve, 20)); // guard: bound poll interval; the wait is on the fact, the test timeout is the ceiling
  };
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
      await until(() => { try { observer ??= openStore(db); return live(observer) !== null; } catch { return false; } });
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
      await until(() => { try { observer ??= openStore(db); return live(observer) !== null; } catch { return false; } });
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
      await until(() => { try { observer ??= openStore(db); return live(observer) !== null; } catch { return false; } });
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
        try {
          observer ??= openStore(db);
          const rows = observer.handle.prepare("SELECT repo FROM watch_lease WHERE expires_at > ?").all(new Date().toISOString());
          return rows.length >= repos.length;
        } catch { return false; }
      });
      const runnerRow = observer!.handle.prepare("SELECT runner FROM watch_lease LIMIT 1").get() as { runner: string };
      // Hold SQLite's write lock until all 7 project loops report busy on their lease heartbeat beat.
      storm = lockHolder(db, "UPDATE watch_lease SET heartbeat_at = heartbeat_at WHERE runner = ?", [runnerRow.runner]);
      await storm.locked;
      await until(() => lines.filter(line => /the database is busy, so this worker can't prove it still holds the project yet/.test(line)).length >= repos.length);
      await storm.release();
      storm = null;
      await until(() => lines.filter(line => /proved it still holds the project/.test(line)).length >= repos.length);
      const blocks = lines.filter(line => /event loop blocked for /.test(line));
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
    let stop = false;
    const running = runOperate(
      "watch",
      [
        "--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", join(base, "pool"),
        "--for", "120000", "--tick-every", "3600000", "--bridge-every", "3600000", "--reconcile-every", "3600000",
      ],
      line => lines.push(line),
      { databaseFile: db, shouldStop: () => stop, watchHeartbeatMs: 1_200 },
    );
    let observer = null as ReturnType<typeof openStore> | null;
    let holder: ReturnType<typeof lockHolder> | null = null;
    const readHeartbeat = (store: ReturnType<typeof openStore>): string | null => {
      const row = store.handle.prepare("SELECT heartbeat_at FROM watch_lease WHERE runner = ? AND repo = ?").get("builder-1", repo) as { heartbeat_at?: string } | undefined;
      return typeof row?.heartbeat_at === "string" ? row.heartbeat_at : null;
    };
    try {
      await until(() => {
        try {
          observer ??= openStore(db);
          return readHeartbeat(observer) !== null;
        } catch { return false; }
      });
      const initialBeat = readHeartbeat(observer!)!;
      const acquiredMs = Date.parse(initialBeat);
      // Hold an external write lock across the scheduled 1.2 s beat for ~350 ms past the beat time:
      // longer than the old 250 ms single-shot wait, well within the new multi-slice off-loop retry budget (600 ms).
      holder = lockHolder(db, "UPDATE watch_lease SET heartbeat_at = heartbeat_at WHERE repo = ?", [repo]);
      await holder.locked;
      await until(() => Date.now() - acquiredMs >= 1_550);
      await holder.release();
      holder = null;
      await until(() => {
        const beat = readHeartbeat(observer!);
        return beat !== null && beat !== initialBeat;
      });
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
