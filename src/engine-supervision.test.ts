/**
 * End-to-end integration tests for Slice 2 Rust engine supervision & liveness wiring:
 * - Real `toolroll-engine serve` with BOTH Console and Executor role streams.
 * - Console receives allowlisted summary-only supervision events (NEVER `run_host.event`,
 *   `runner_process.changed`, `stdout`, or `stderr`) and gets 403 on all Executor-only routes.
 * - Executor registers durable launch bindings (`POST /v1/supervise/runs/:id/launch`), refuses
 *   conflicting rebinds (`409`), receives pushed `run_host.event` / `run_host.exited` / `run_host.crashed`
 *   events, fetches full verified `exit.json`, records `run_host_event_lag_ms`, and handles handoff
 *   without killing or writing `stop.json` to live detached run hosts.
 * - `POST /v1/liveness/prove-absence` fails closed (`owned-subprocesses-unknown`) and rejects caller
 *   evidence with `400`; `POST /v1/liveness/prove-holder-gone` proves live vs dead holders against SQLite.
 * - `bridgeEngineToPort` + `PortEngineChannel` bridges requests and pushed events across a `MessageChannel`.
 */
import { tgit } from "../test/flexible-thread-world.js";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, statSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { MessageChannel } from "node:worker_threads";
import { afterEach, describe, expect, test } from "vitest";
import {
  bridgeEngineToPort,
  EngineRoleClient,
  OwnEngine,
  PortEngineChannel,
  proveRunAbsentViaEngine,
  proveRunnerHolderGoneViaEngine,
  registerRunHostLaunch,
  resolveEngineBinary,
  setActiveEngineClient,
  setEngineBinaryForTests,
  spawnEngine,
  type EngineChannel,
  type RolePushEvent,
  type SpawnedEngine,
} from "./engine-launch.js";
import { acquire, currentClaim, reap } from "./claim.js";
import { addApprover, approve, propose } from "./scope.js";
import type { Runner } from "./worktree.js";
import { storeEvidence } from "./evidence.js";
import { confirmRunHost, invokeAgent } from "./invoke.js";
import { saveProviderKey } from "./keys.js";
import {
  createRunHostDir,
  discardAbortedHostPointer,
  inspectRunHost,
  listRunHostRecords,
  liveRunHostRuntimes,
  pruneClosedRunHostRecords,
  readRunHostRecord,
  RUN_HOST_PROTOCOL_VERSION,
  runHostEventsPath,
  runHostExitPath,
  runHostPointerPath,
  runHostProcess,
  runHostSpecPath,
  runHostStopPath,
  scanRunHosts,
  spawnRunHost,
  superviseRunHost,
  tailLegacyRunHost,
  writeRunHostRecord,
  type RunHostEvent,
  type RunHostRecord,
  type RunHostSpec,
} from "./run-host.js";
import { confirmLegacyHandoff, launchWitnessedRunHost, legacyRunHostCustodyCallbacks, runHostCustodyCallbacks } from "./process-custody.js";
import {
  credentialDigest,
  processStart,
  realProcessProbe,
  runnerProcessFile,
  sealRunnerProcessRecord,
  writeRunnerProcessRecord,
  type RunnerProcessRecord,
} from "./runner-process.js";
import { register } from "./runner.js";
import { adoptStartupRunsForRepo, recoverFailedTurn } from "./operate.js";
import { adoptableRunsOfRunner, isDatabaseBusy, openStore, rebindAdoptedRunClaim, retireCrashedRunHost, shortWriterWait } from "./store.js";
import { hostedLeaseHeld, hostIdentityKey, isEngineOwnedHost, runOccupancyProblem } from "./host-custody.js";
import { requestTaskStop } from "./task-control.js";
import { pruneRuntimes, resumeRuntimeUpdate, startRuntimeUpdate, workerAdoptedIfApplicable, type RuntimeUpdateJournal } from "./toolroll-update.js";
import { durableJson, readWorkerAdoptionMarker, recordWorkerAdoptionDone } from "./update-primitives.js";
import { PACKAGE_VERSION } from "./version.js";
import { atStartGate, builtHost, createRunHostTracker, hostGuard, outlivingHost, fixture as updateFixture, sandboxAwareProbe, waitForHostExit } from "../test/toolroll-update-kit.js";
import { fakePid } from "../test/fake-pid.js";
import { bareLegacy } from "../test/route-fixture.js";
import { allowWhereUnfenced } from "../test/unfenced-test-support.js";

const dirs: string[] = [];
const engines: { engine: SpawnedEngine; clients: EngineRoleClient[] }[] = [];
const hosts = createRunHostTracker();

function reviewLaunch(repo: string, poolRoot: string) {
  if (!existsSync(join(repo, ".git"))) {
    tgit(repo, "init", "-q");
    tgit(repo, "commit", "--allow-empty", "-qm", "review source");
  }
  mkdirSync(poolRoot, { recursive: true });
  const checkout = join(poolRoot, "review");
  tgit(repo, "worktree", "add", "-q", "--detach", checkout, "HEAD");
  return { repo, poolRoot, checkout };
}

function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tr-s2-sup-")));
  chmodSync(dir, 0o700);
  dirs.push(dir);
  return dir;
}

/**
 * Probe whether a surviving process group has provably exited.
 * - `ESRCH` proves exit (`"exited"`).
 * - `EPERM` proves exit ONLY when `startFn(pid)` returns a known, non-null start time differing from `recordedStart`
 *   (PID/PGID reused by another user's process). Unknown (`null`) start is `"unknown"`, never proof of exit.
 */
/** The agent a run host starts, once its journal names it. Ends early only if the host itself is gone; the test's own limit bounds the rest. */
async function agentSpawned(eventsPath: string, host: { pid: number }): Promise<{ pid: number; started: string | null }> {
  for (;;) {
    let hostGone = false;
    try { process.kill(host.pid, 0); } catch { hostGone = true; }
    for (const line of existsSync(eventsPath) ? readFileSync(eventsPath, "utf8").split("\n").slice(0, -1) : []) {
      const ev = JSON.parse(line) as { kind?: unknown; pid?: unknown };
      if (ev.kind === "agent-spawned" && typeof ev.pid === "number" && ev.pid > 0) return { pid: ev.pid, started: realProcessProbe.start(ev.pid) };
    }
    if (hostGone) throw new Error("The run host ended before it started its agent.");
    await new Promise(r => setTimeout(r, 25)); // guard: bound poll interval waiting for agent-spawned in events.jsonl
  }
}

function probeGroupExitState(
  pid: number,
  recordedStart: string | null,
  killFn: (target: number, sig: 0) => void = (target, sig) => { process.kill(target, sig); },
  startFn: (target: number) => string | null = target => realProcessProbe.start(target),
): "exited" | "alive" | "unknown" {
  try {
    killFn(-pid, 0);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ESRCH") return "exited";
    if (code !== "EPERM") throw error;
    const current = startFn(pid);
    return recordedStart !== null && current !== null && current !== recordedStart ? "exited" : "unknown";
  }
  if (recordedStart !== null) {
    const current = startFn(pid);
    if (current !== null && current !== recordedStart) return "exited";
  }
  return "alive";
}

function bindEngineLaunch(
  store: ReturnType<typeof openStore>,
  launch: { runId: number; pid: number; started: string; specDigest: string; hostDir?: string },
  at: Date,
): void {
  store.handle.prepare(
    `INSERT INTO housekeeping_cursor(key, value, updated_at) VALUES(?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(
    `run_launch:${launch.runId}`,
    JSON.stringify({
      phase: "host-launch-started",
      hostDirName: launch.hostDir ? basename(launch.hostDir) : `run-${launch.runId}`,
      specDigest: launch.specDigest,
      pid: launch.pid,
      started: launch.started,
    }),
    at.toISOString(),
  );
}

function sealMockEngineTerminal(
  store: ReturnType<typeof openStore>,
  launch: { runId: number; pid: number; started: string; specDigest: string },
  kind: "run_host.exited" | "run_host.crashed",
  hostSeq: number,
  at: Date,
): void {
  const digest = hostIdentityKey(launch);
  const evSeq = Number(store.handle.prepare(
    `INSERT INTO engine_event(kind, run_id, payload_json, created_at) VALUES(?, ?, ?, ?)`,
  ).run(kind, launch.runId, JSON.stringify({ runId: launch.runId, hostSeq }), at.toISOString()).lastInsertRowid);
  store.handle.prepare(
    `INSERT INTO housekeeping_cursor(key, value, updated_at) VALUES(?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(
    `run_host_cursor:${launch.runId}:${digest}`,
    JSON.stringify({ terminal: true, hostSeq, engineEventSeq: evSeq, eventGap: null }),
    at.toISOString(),
  );
}

async function startDualRoleEngine(stateDir: string) {
  const dbPath = join(stateDir, "orders.db");
  openStore(dbPath).close();
  const engine = await spawnEngine({
    dbPath,
    stateDir,
    cliSocketPath: join(stateDir, "cli.sock"),
    withConsole: true,
    withExecutor: true,
    disableCheckpointer: true,
  });
  const consoleClient = new EngineRoleClient(engine.consoleStream!, engine.consoleToken!);
  const executorClient = new EngineRoleClient(engine.executorStream!, engine.executorToken!);
  engines.push({ engine, clients: [consoleClient, executorClient] });
  return { dbPath, engine, consoleClient, executorClient };
}

function makeRecord(
  stateDir: string,
  runId: number,
  hostDir: string,
  spawned: Pick<ReturnType<typeof spawnRunHost>, "pid" | "started" | "specPath" | "specDigest">,
): RunHostRecord {
  return {
    v: RUN_HOST_PROTOCOL_VERSION,
    runId,
    hostDir,
    specPath: spawned.specPath,
    specDigest: spawned.specDigest,
    runtimeDist: join(stateDir, "dist"),
    pid: spawned.pid,
    started: spawned.started,
    role: "builder",
    provider: "claude",
    model: null,
    taskRef: 1,
    taskId: `task-${runId}`,
    leaseId: `lease-${runId}`,
    branch: null,
    worktree: null,
    phase: "build",
    lastSeq: 0,
    createdAt: new Date().toISOString(),
  };
}

afterEach(async () => {
  await hosts.cleanup();
  for (const item of engines.splice(0)) {
    for (const c of item.clients) c.close();
    await item.engine.stop();
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("Slice 2 engine supervision, liveness, and role isolation", () => {
  test("Executor supervises live host end-to-end while Console gets summary-only events and 403 on mutations", async () => {
    const stateDir = scratch();
    const { consoleClient, executorClient } = await startDualRoleEngine(stateDir);
    const consoleEvents: RolePushEvent[] = [];
    let resolveConsoleExited!: () => void;
    const consoleExited = new Promise<void>(resolve => { resolveConsoleExited = resolve; });
    const offConsole = consoleClient.onEvent(ev => {
      consoleEvents.push(ev);
      if (ev.event === "run_host.exited") resolveConsoleExited();
    });

    try {
      // Console is denied every Executor-only supervision and liveness route.
      for (const [method, path, body] of [
        ["POST", "/v1/supervise/runs/1/launch", { phase: "before-host-spawn" }],
        ["POST", "/v1/supervise/runs/1/ack", { seq: 1 }],
        ["POST", "/v1/supervise/runs/1/stop", { reason: "test", mode: "safe-point" }],
        ["GET", "/v1/supervise/runs/1/exit", null],
        ["GET", "/v1/supervise/runs/1/events?afterSeq=0", null],
        ["POST", "/v1/supervise/reconcile", null],
        ["POST", "/v1/supervise/handoff", null],
        ["POST", "/v1/liveness/prove-absence", { runId: 1, mode: "processless-claim" }],
        ["POST", "/v1/liveness/prove-holder-gone", { runner: "w-1" }],
      ] as const) {
        const denied = await consoleClient.request(method, path, body);
        expect(denied.status, `${method} ${path} must be 403 for Console`).toBe(403);
      }

      const runId = 501;
      const hostDir = createRunHostDir(stateDir, runId);
      const probe = sandboxAwareProbe();
      const spawned = spawnRunHost({
        ...hostGuard(stateDir),
        v: RUN_HOST_PROTOCOL_VERSION,
        runId,
        runtimeDist: join(stateDir, "dist"),
        hostDir,
        transport: "plain",
        file: process.execPath,
        args: ["-e", "process.stdout.write('SECRET_AGENT_STDOUT_LINE\\n'); process.stderr.write('SECRET_AGENT_STDERR_LINE\\n'); process.exit(0);"],
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
        secretEnv: [],
        owner: "s2-test-501",
        processGroup: true,
        timeoutMs: 10_000,
      }, { probe, command: builtHost });
      hosts.track({ pid: spawned.pid, started: spawned.started, hostDir }, probe);
      const record = makeRecord(stateDir, runId, hostDir, spawned);
      const registered = await registerRunHostLaunch(executorClient, runId, {
        phase: "host-launch-started",
        hostDirName: basename(hostDir),
        specDigest: spawned.specDigest,
        pid: spawned.pid,
        started: spawned.started,
      });
      expect(registered.ok).toBe(true);
      writeRunHostRecord(stateDir, record);

      // Conflicting rebind with a different specDigest must be refused with 409.
      const conflict = await registerRunHostLaunch(executorClient, runId, {
        phase: "host-launch-started",
        hostDirName: basename(hostDir),
        specDigest: "f".repeat(64),
        pid: spawned.pid,
        started: spawned.started,
      });
      expect(conflict.ok).toBe(false);
      expect(conflict.status).toBe(409);

      await atStartGate(spawned, probe);
      spawned.releaseGate();

      const execSeen: RunHostEvent[] = [];
      const outcome = await superviseRunHost(stateDir, record, {
        engine: executorClient,
        deadlineMs: 12_000,
        onEvent: ev => execSeen.push(ev),
      }).catch((error: unknown) => {
        // Capture the host's progress before cleanup removes the journal. Never print agent output.
        const size = (path: string) => {
          try { return statSync(path, { throwIfNoEntry: false })?.size ?? "absent"; }
          catch { return "unreadable"; }
        };
        const journal = size(runHostEventsPath(hostDir)), exit = size(runHostExitPath(hostDir));
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`${message} Host journal bytes=${journal}, exit bytes=${exit}, Executor events=${execSeen.length}, Console events=${consoleEvents.length}.`, { cause: error });
      });
      expect(outcome.kind).toBe("exited");
      if (outcome.kind !== "exited") throw Error("expected exited");
      expect(outcome.exit.code).toBe(0);
      if (process.platform === "darwin") {
        expect(record.started).toMatch(/^darwin:[0-9a-f-]{36}:\d+:\d{1,6}$/);
        expect(outcome.exit.hostStarted).toBe(record.started);
      }
      expect(outcome.exit.stdout).toContain("SECRET_AGENT_STDOUT_LINE");
      expect(outcome.exit.stderr).toContain("SECRET_AGENT_STDERR_LINE");
      expect(execSeen.some(ev => ev.kind === "host-started")).toBe(true);
      expect(execSeen.some(ev => ev.kind === "exited")).toBe(true);

      // Wait for Console stream to receive the pushed summary `run_host.exited` event (event-driven).
      await consoleExited;
      expect(consoleEvents.some(e => e.event === "run_host.exited")).toBe(true);
      // Console MUST NEVER receive raw run_host.event, runner_process.changed, spurious storage errors, or stdout/stderr payloads.
      for (const ev of consoleEvents) {
        expect(ev.event).not.toBe("run_host.event");
        expect(ev.event).not.toBe("runner_process.changed");
        expect(ev.event).not.toBe("run_host.storage_error");
        const wire = JSON.stringify(ev);
        expect(wire).not.toContain("SECRET_AGENT_STDOUT_LINE");
        expect(wire).not.toContain("SECRET_AGENT_STDERR_LINE");
      }

      // Console CAN read summary-only run status (200), still with zero raw stdout/stderr.
      const summaryRes = await consoleClient.request<Record<string, unknown>>("GET", `/v1/supervise/runs/${runId}`);
      expect(summaryRes.status).toBe(200);
      expect(summaryRes.body["status"]).toBe("exited");
      expect(JSON.stringify(summaryRes.body)).not.toContain("SECRET_AGENT_STDOUT_LINE");

      // Engine metrics record run-host detection lag samples.
      const metricsRes = await executorClient.request<{ run_host_event_lag_ms?: { count?: number; max?: number } }>("GET", "/v1/metrics");
      expect(metricsRes.status).toBe(200);
      expect(metricsRes.body.run_host_event_lag_ms?.count ?? 0).toBeGreaterThan(0);

      expect(await waitForHostExit(record, probe, 5_000)).toBe(true);
    } finally {
      offConsole();
    }
  }, 20_000);

  test("SIGKILLed host without exit.json emits run_host.crashed via EVFILT_PROC", async () => {
    const stateDir = scratch();
    const { executorClient } = await startDualRoleEngine(stateDir);
    const runId = 502;
    const hostDir = createRunHostDir(stateDir, runId);
    const probe = sandboxAwareProbe();
    const spawned = spawnRunHost({
      ...hostGuard(stateDir),
      v: RUN_HOST_PROTOCOL_VERSION,
      runId,
      runtimeDist: join(stateDir, "dist"),
      hostDir,
      transport: "plain",
      file: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
      secretEnv: [],
      owner: "s2-test-502",
      processGroup: true,
      timeoutMs: 15_000,
    }, { probe, command: builtHost });
    hosts.track({ pid: spawned.pid, started: spawned.started, hostDir }, probe);
    const record = makeRecord(stateDir, runId, hostDir, spawned);
    writeRunHostRecord(stateDir, record);
    await atStartGate(spawned, probe);
    spawned.releaseGate();

    let killed = false;
    const outcome = await superviseRunHost(stateDir, record, {
      engine: executorClient,
      deadlineMs: 10_000,
      onEvent: ev => {
        if (!killed && (ev.kind === "host-started" || ev.kind === "agent-spawned")) {
          killed = true;
          try { process.kill(-spawned.pid, "SIGKILL"); } catch { /* gone */ }
        }
      },
    });
    expect(outcome.kind).toBe("crashed");
    expect(await waitForHostExit(record, probe, 5_000)).toBe(true);
    expect(inspectRunHost(stateDir, runId, probe).status).toBe("crashed");
  }, 20_000);

  test("POST /v1/supervise/handoff releases watches without stopping or killing the live detached host", async () => {
    const stateDir = scratch();
    const { executorClient } = await startDualRoleEngine(stateDir);
    const runId = 503;
    const hostDir = createRunHostDir(stateDir, runId);
    const probe = sandboxAwareProbe();
    const spawned = spawnRunHost({
      ...hostGuard(stateDir),
      v: RUN_HOST_PROTOCOL_VERSION,
      runId,
      runtimeDist: join(stateDir, "dist"),
      hostDir,
      transport: "plain",
      file: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
      secretEnv: [],
      owner: "s2-test-503",
      processGroup: true,
      timeoutMs: 15_000,
    }, { probe, command: builtHost });
    hosts.track({ pid: spawned.pid, started: spawned.started, hostDir }, probe);
    const record = makeRecord(stateDir, runId, hostDir, spawned);
    writeRunHostRecord(stateDir, record);
    await atStartGate(spawned, probe);
    spawned.releaseGate();

    let handoffSent = false;
    const outcome = await superviseRunHost(stateDir, record, {
      engine: executorClient,
      deadlineMs: 10_000,
      onEvent: ev => {
        if (!handoffSent && (ev.kind === "host-started" || ev.kind === "agent-spawned")) {
          handoffSent = true;
          void executorClient.request("POST", "/v1/supervise/handoff", null, 5_000);
        }
      },
    });
    expect(outcome.kind).toBe("handed-off");
    expect(existsSync(runHostStopPath(hostDir))).toBe(false);
    expect(inspectRunHost(stateDir, runId, probe).status).toBe("alive");
  }, 20_000);

  test("liveness IPC routes prove-absence (fails closed + rejects caller evidence) and prove-holder-gone", async () => {
    const stateDir = scratch();
    const { dbPath, executorClient } = await startDualRoleEngine(stateDir);

    // Caller-supplied evidence fields are rejected with 400.
    const badReq = await executorClient.request("POST", "/v1/liveness/prove-absence", {
      runId: 1,
      mode: "processless-claim",
      providerStartedAt: null,
    });
    expect(badReq.status).toBe(400);

    // Fails closed with owned-subprocesses-unknown until Rust owns direct subprocess tracking.
    const absence = await proveRunAbsentViaEngine(executorClient, 999, "processless-claim");
    expect(absence.outcome).toBe("not-proven");
    if (absence.outcome === "not-proven") {
      expect(absence.blockers.some(b => b.code === "owned-subprocesses-unknown")).toBe(true);
    }

    // prove-holder-gone over Executor IPC against real SQLite + signed record + live/killed child.
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      await new Promise<void>(resolve => child.once("spawn", () => resolve()));
      const started = processStart(child.pid!)!;
      const store = openStore(dbPath);
      try {
        register(store, { name: "ipc-runner", host: hostname(), now: new Date() });
        const registered = store.getRunner("ipc-runner")!;
        const rec: RunnerProcessRecord = {
          v: 1,
          runner: "ipc-runner",
          host: hostname(),
          registeredAt: registered.runner.registeredAt,
          credential: credentialDigest(registered.credentialHash),
          processes: [{ pid: child.pid!, role: "up", started }],
        };
        writeRunnerProcessRecord(runnerProcessFile(dbPath, "ipc-runner"), sealRunnerProcessRecord(rec, registered.credentialHash));
      } finally { store.close(); }

      const whileAlive = await proveRunnerHolderGoneViaEngine(executorClient, "ipc-runner");
      expect(whileAlive.gone).toBe(false);

      child.kill("SIGKILL");
      await new Promise<void>(resolve => child.once("exit", () => resolve()));
      const afterExit = await proveRunnerHolderGoneViaEngine(executorClient, "ipc-runner");
      expect(afterExit.gone).toBe(true);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  }, 20_000);

  test("bridgeEngineToPort and PortEngineChannel forward both requests and pushed events", async () => {
    const stateDir = scratch();
    const { executorClient } = await startDualRoleEngine(stateDir);
    const { port1, port2 } = new MessageChannel();
    const unbridge = bridgeEngineToPort(executorClient, port1);
    const bridged = new PortEngineChannel(port2);
    try {
      const pushed: RolePushEvent[] = [];
      let resolveReady!: () => void;
      const gotReady = new Promise<void>(resolve => { resolveReady = resolve; });
      const off = bridged.onEvent(ev => {
        pushed.push(ev);
        if (ev.event === "dispatch.ready") resolveReady();
      });
      const health = await bridged.request<{ ok?: boolean }>("GET", "/v1/health");
      expect(health.status).toBe(200);
      expect(health.body.ok).toBe(true);

      const poke = await bridged.request<{ ok?: boolean }>("POST", "/v1/dispatch/poke");
      expect(poke.status).toBe(200);
      await gotReady;
      expect(pushed.some(ev => ev.event === "dispatch.ready")).toBe(true);
      off();
    } finally {
      bridged.close();
      unbridge();
    }
  }, 15_000);

  test("Finding 1: live run host with malformed/missing spec.json, DB lookup errors, and no orders.db guessing fail closed", () => {
    const stateDir = scratch();
    openStore(join(stateDir, "orders.db")).close();
    const runId = 601;
    const hostDir = createRunHostDir(stateDir, runId);
    const probe = sandboxAwareProbe();
    const spawned = spawnRunHost({
      ...hostGuard(stateDir),
      v: RUN_HOST_PROTOCOL_VERSION,
      runId,
      runtimeDist: join(stateDir, "dist"),
      hostDir,
      transport: "plain",
      file: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
      secretEnv: [],
      owner: "s2-f1-601",
      processGroup: true,
      timeoutMs: 15_000,
    }, { probe, command: builtHost });
    hosts.track({ pid: spawned.pid, started: spawned.started, hostDir }, probe);
    const record = makeRecord(stateDir, runId, hostDir, spawned);
    writeRunHostRecord(stateDir, record);
    spawned.releaseGate();

    // Put a conflicting durable binding in orders.db while testing custom DB / no-DB paths:
    // the offline path MUST NOT guess orders.db when no databaseFile is passed.
    const ordersDb = join(stateDir, "orders.db");
    const ordersStore = openStore(ordersDb);
    try {
      ordersStore.handle.prepare(
        "INSERT INTO housekeeping_cursor (key, value, updated_at) VALUES (?, ?, ?)",
      ).run(`run_launch:${runId}`, "{corrupt-json", new Date().toISOString());
    } finally { ordersStore.close(); }

    // Without databaseFile, inspectRunHost does NOT guess orders.db, so the valid live host is still "alive".
    expect(inspectRunHost(stateDir, runId, probe).status).toBe("alive");
    // Passing ordersDb explicitly reads the corrupt durable launch row and fails closed as storage-error (never unbound).
    expect(inspectRunHost(stateDir, runId, probe, ordersDb).status).toBe("storage-error");

    // A corrupt/unreadable explicit databaseFile also fails closed as storage-error.
    const corruptDb = join(stateDir, "corrupt.db");
    writeFileSync(corruptDb, "not a sqlite database");
    expect(inspectRunHost(stateDir, runId, probe, corruptDb).status).toBe("storage-error");

    // Malformed or missing spec.json with a live PID fails closed as storage-error (NEVER crashed),
    // and adoptableRunsOfRunner preserves the run instead of letting recovery retire it.
    const planeDb = join(stateDir, "plane.db");
    const planeStore = openStore(planeDb);
    try {
      const now = new Date("2026-12-08T10:00:00.000Z");
      const taskRef = planeStore.refFor("built-in", "T-F1").id;
      planeStore.handle.prepare(
        "INSERT INTO claim (lease_id, task_ref, lease_generation, runner, acquired_at, heartbeat_at, expires_at) VALUES ('lease-f1', ?, 1, 'w-f1', ?, ?, ?)",
      ).run(taskRef, now.toISOString(), now.toISOString(), now.toISOString());
      planeStore.handle.prepare(
        "INSERT INTO run (id, task_ref, role, lease_id, runner, provider, branch, worktree, started_at) VALUES (?, ?, 'builder', 'lease-f1', 'w-f1', 'claude', 'task/f1', ?, ?)",
      ).run(runId, taskRef, stateDir, now.toISOString());

      writeFileSync(runHostSpecPath(hostDir), "{corrupt", { mode: 0o600 });
      expect(inspectRunHost(stateDir, runId, probe, planeDb).status).toBe("storage-error");
      expect(adoptableRunsOfRunner(planeStore, "w-f1", probe).runIds.has(runId)).toBe(true);

      rmSync(runHostSpecPath(hostDir), { force: true });
      expect(inspectRunHost(stateDir, runId, probe, planeDb).status).toBe("storage-error");
      expect(adoptableRunsOfRunner(planeStore, "w-f1", probe).runIds.has(runId)).toBe(true);
    } finally { planeStore.close(); }
  });

  test("Finding 2: superviseRunHost rejects wrong exit evidence when engine refuses exit (no disk fallback on runId+specDigest alone)", async () => {
    const stateDir = scratch();
    const runId = 602;
    const hostDir = createRunHostDir(stateDir, runId);
    const specDigest = "a".repeat(64);
    const record: RunHostRecord = {
      v: RUN_HOST_PROTOCOL_VERSION,
      runId,
      hostDir,
      specPath: runHostSpecPath(hostDir),
      specDigest,
      runtimeDist: join(stateDir, "dist"),
      pid: 424242,
      started: "darwin:0f6a3c1e-2b4d-4e5f-8a9b-0c1d2e3f4a5b:1796718000:111111",
      role: "builder",
      provider: "claude",
      model: null,
      taskRef: 1,
      taskId: "t-602",
      leaseId: "lease-602",
      branch: null,
      worktree: null,
      phase: "build",
      lastSeq: 0,
      createdAt: new Date().toISOString(),
    };
    // Write a forged/wrong-host exit.json on disk with matching runId & specDigest but wrong hostPid & hostStarted.
    writeFileSync(runHostExitPath(hostDir), JSON.stringify({
      v: 1,
      runId,
      hostPid: 999999,
      hostStarted: "darwin:0f6a3c1e-2b4d-4e5f-8a9b-0c1d2e3f4a5b:1796718000:999999",
      specDigest,
      code: 0,
      timedOut: false,
      notFound: false,
      stopped: false,
      stoppedByPlane: false,
      stdout: "forged",
      stderr: "",
      sessionId: null,
      lastSeq: 0,
      egressCounts: null,
      finishedAt: new Date().toISOString(),
      error: null,
    }), { mode: 0o600 });

    const mockEngine: EngineChannel = {
      async request<T>(method: "GET" | "POST" | "DELETE", path: string): Promise<{ status: number; body: T }> {
        if (method === "POST" && path.endsWith("/launch")) return { status: 200, body: { ok: true } as T };
        if (method === "GET" && path.includes("/events")) {
          return {
            status: 200,
            body: {
              runId,
              summary: { runId, lastSeq: 0, status: "exited" },
              events: [],
            } as T,
          };
        }
        if (method === "GET" && path.endsWith("/exit")) {
          return { status: 409, body: { error: "exit.json version/runId/specDigest/host mismatch" } as T };
        }
        return { status: 404, body: {} as T };
      },
      onEvent() { return () => {}; },
    };

    await expect(superviseRunHost(stateDir, record, { engine: mockEngine, deadlineMs: 2_000 })).rejects.toThrow();

    // Even if GET /exit returns 200, mismatched hostPid or null/wrong hostStarted is rejected.
    const wrong200Engine: EngineChannel = {
      async request<T>(method: "GET" | "POST" | "DELETE", path: string): Promise<{ status: number; body: T }> {
        if (method === "POST" && path.endsWith("/launch")) return { status: 200, body: { ok: true } as T };
        if (method === "GET" && path.includes("/events")) {
          return { status: 200, body: { runId, summary: { runId, lastSeq: 0, status: "exited" }, events: [] } as T };
        }
        if (method === "GET" && path.endsWith("/exit")) {
          return {
            status: 200,
            body: {
              v: 1, runId, hostPid: record.pid, hostStarted: null, specDigest,
              code: 0, timedOut: false, notFound: false, stopped: false, stoppedByPlane: false,
              stdout: "bad-start", stderr: "", sessionId: null, lastSeq: 0,
              egressCounts: null, finishedAt: new Date().toISOString(), error: null,
            } as T,
          };
        }
        return { status: 404, body: {} as T };
      },
      onEvent() { return () => {}; },
    };
    await expect(superviseRunHost(stateDir, record, { engine: wrong200Engine, deadlineMs: 2_000 })).rejects.toThrow(/host identity/);
  });

  test("Finding 3: superviseRunHost survives transient engine outage on initial registration via reconnect/retry", async () => {
    const stateDir = scratch();
    const runId = 603;
    const hostDir = createRunHostDir(stateDir, runId);
    const specDigest = "b".repeat(64);
    const started = "darwin:0f6a3c1e-2b4d-4e5f-8a9b-0c1d2e3f4a5b:1796718000:222222";
    const record: RunHostRecord = {
      v: RUN_HOST_PROTOCOL_VERSION,
      runId,
      hostDir,
      specPath: runHostSpecPath(hostDir),
      specDigest,
      runtimeDist: join(stateDir, "dist"),
      pid: 424243,
      started,
      role: "builder",
      provider: "claude",
      model: null,
      taskRef: 1,
      taskId: "t-603",
      leaseId: "lease-603",
      branch: null,
      worktree: null,
      phase: "build",
      lastSeq: 0,
      createdAt: new Date().toISOString(),
    };

    const listeners: ((ev: RolePushEvent) => void)[] = [];
    let launchCalls = 0;
    let engineUp = false;
    const mockEngine: EngineChannel = {
      async request<T>(method: "GET" | "POST" | "DELETE", path: string): Promise<{ status: number; body: T }> {
        if (!engineUp) {
          if (method === "POST" && path.endsWith("/launch")) {
            launchCalls += 1;
            setImmediate(() => {
              engineUp = true;
              for (const h of listeners) h({ event: "dispatch.ready", payload: { reason: "restart" } });
            });
          }
          throw new Error("engine channel closed");
        }
        if (method === "POST" && path.endsWith("/launch")) {
          launchCalls += 1;
          return { status: 200, body: { ok: true } as T };
        }
        if (method === "GET" && path.includes("/events")) {
          return {
            status: 200,
            body: {
              runId,
              summary: { runId, lastSeq: 0, status: "exited" },
              events: [],
            } as T,
          };
        }
        if (method === "GET" && path.endsWith("/exit")) {
          return {
            status: 200,
            body: {
              v: 1, runId, hostPid: record.pid, hostStarted: started, specDigest,
              code: 0, timedOut: false, notFound: false, stopped: false, stoppedByPlane: false,
              stdout: "reconnected", stderr: "", sessionId: null, lastSeq: 0,
              egressCounts: null, finishedAt: new Date().toISOString(), error: null,
            } as T,
          };
        }
        return { status: 200, body: { ok: true } as T };
      },
      onEvent(h) {
        listeners.push(h);
        return () => { const i = listeners.indexOf(h); if (i >= 0) listeners.splice(i, 1); };
      },
    };

    const outcome = await superviseRunHost(stateDir, record, { engine: mockEngine, controlPollMs: 25, deadlineMs: 3_000 });
    expect(outcome.kind).toBe("exited");
    expect(launchCalls).toBeGreaterThanOrEqual(2);

    // With alreadyRegistered: true, superviseRunHost makes zero duplicate POST /launch requests.
    launchCalls = 0;
    const outcome2 = await superviseRunHost(stateDir, record, {
      engine: mockEngine,
      alreadyRegistered: true,
      controlPollMs: 25,
      deadlineMs: 3_000,
    });
    expect(outcome2.kind).toBe("exited");
    expect(launchCalls).toBe(0);
  });

  test.each(["registering", "waiting", "registered", "resuming", "refused", "overlap"] as const)(
    "a delayed first replay cannot hide committed events or bypass launch and cursor checks (%s)", async phase => {
      const stateDir = scratch();
      const runId = 501;
      const hostDir = createRunHostDir(stateDir, runId);
      const record = makeRecord(stateDir, runId, hostDir, {
        pid: fakePid(501), started: "2026-12-08T12:00:00.000Z",
        specDigest: "b".repeat(64), specPath: runHostSpecPath(hostDir),
      });
      const launchKey = `run_host_cursor:${runId}:${hostIdentityKey(record)}`;
      const identity = { hostPid: record.pid, hostStarted: record.started };
      const at = record.createdAt;
      const result = { code: 0, stopped: false, stoppedByPlane: false, timedOut: false, notFound: false };
      const events: RunHostEvent[] = [
        { v: 1, seq: 1, at, kind: "host-started", ...identity },
        { v: 1, seq: 2, at, kind: "stdout", data: "fixture" },
        { v: 1, seq: 3, at, kind: "exited", ...result },
      ];
      const exit = {
        v: 1, runId, ...identity, specDigest: record.specDigest, ...result, lastSeq: 3,
        stdout: "fixture", stderr: "", sessionId: null, egressCounts: null, finishedAt: at, error: null,
      };
      const registration = Promise.withResolvers<number>();
      const reading = Promise.withResolvers<void>();
      const replay = Promise.withResolvers<void>();
      const replaySent = Promise.withResolvers<void>();
      const exitAvailable = Promise.withResolvers<void>();
      const applied: RunHostEvent[] = [];
      const acknowledged: number[] = [];
      const sealed: number[] = [];
      const stops: unknown[] = [];
      let stop = phase !== "registered" && phase !== "overlap";
      let exitRequested = false;
      let push!: (ev: RolePushEvent) => void;
      const engine: EngineChannel = {
        onEvent(handler) {
          push = handler;
          return () => { push = () => {}; };
        },
        async request<T>(method: string, path: string, body: unknown) {
          if (method === "POST" && path.endsWith("/launch")) {
            return { status: await registration.promise, body: {} as T };
          }
          if (method === "POST" && path.endsWith("/stop")) {
            stops.push({ path, body });
            return { status: 200, body: {} as T };
          }
          if (method === "GET" && path.includes("/events?")) {
            reading.resolve();
            await replay.promise;
            replaySent.resolve();
            const after = Number(path.split("afterSeq=")[1]);
            return { status: 200, body: {
              runId, appliedSeq: phase === "resuming" ? 1 : 0,
              summary: { runId, lastSeq: 3, status: "exited" },
              events: events.filter(e => e.seq > after).map(event => ({ seq: event.seq, event })),
            } as T };
          }
          if (method === "POST" && path.endsWith("/ack")) {
            acknowledged.push((body as { seq: number }).seq);
            return { status: 200, body: {} as T };
          }
          if (method === "GET" && path.endsWith("/exit")) {
            exitRequested = true;
            await exitAvailable.promise;
            return { status: 200, body: exit as T };
          }
          return { status: 404, body: {} as T };
        },
      };
      const abort = new AbortController();
      const outcome = superviseRunHost(stateDir, record, {
        engine, signal: abort.signal, alreadyRegistered: phase === "registered" || phase === "resuming",
        resumeFromCursor: phase === "resuming", onEvent: event => applied.push(event),
        shouldStopRun: () => stop ? "stopped by alex" : null,
        sealExit: seq => sealed.push(seq),
      });
      const send = (event: RunHostEvent, key: string | null = launchKey) => push({
        event: "run_host.event", payload: { runId, seq: event.seq, event, ...(key && { launchKey: key }) },
      });
      try {
        if (phase === "registered") {
          send(events[0]!, "other-launch");
          send(events[0]!, null);
          send(events[1]!);
          push({ event: "run_host.exited", payload: { runId, launchKey: "other-launch", lastSeq: 3 } });
          expect(applied).toEqual([]);
          expect(exitRequested).toBe(false);
        }
        if (phase !== "waiting") send(events[0]!);
        if (phase !== "resuming") expect(stops).toEqual([]);
        if (phase !== "registered") {
          expect(applied).toEqual([]);
          expect(acknowledged).toEqual([]);
        }
        if (phase === "refused") {
          registration.resolve(409);
          await expect(outcome).rejects.toThrow(/register durable launch/);
          expect(stops).toEqual([]);
          expect(applied).toEqual([]);
          expect(acknowledged).toEqual([]);
          return;
        }
        registration.resolve(200);
        await reading.promise;
        const expectedStop = {
          path: `/v1/supervise/runs/${runId}/stop`,
          body: { launchKey, reason: "stopped by alex", mode: "safe-point" },
        };
        expect(stops).toEqual(stop ? [expectedStop] : []);
        if (phase === "waiting") send(events[0]!);
        if (phase !== "resuming") expect(applied).toEqual([events[0]]);
        if (phase === "registered") stop = true;
        send(events[1]!);
        expect(stops).toEqual(stop ? [expectedStop] : []);
        send(events[2]!);
        if (phase === "overlap") {
          replay.resolve();
          await replaySent.promise;
        }
        push({ event: "run_host.exited", payload: { runId, launchKey, lastSeq: 3 } });
        exitAvailable.resolve();
        if (phase === "resuming") {
          expect(applied).toEqual([]);
          expect(acknowledged).toEqual([]);
          expect(exitRequested).toBe(false);
          replay.resolve();
        } else {
          expect(applied).toEqual(events);
          expect(exitRequested).toBe(true);
        }
        await expect(outcome).resolves.toEqual({ kind: "exited", exit, lastSeq: 3 });
        expect(applied).toEqual(events.slice(phase === "resuming" ? 1 : 0));
        expect(acknowledged.at(-1)).toBe(3);
        expect(sealed).toEqual([3]);
        expect(stops).toEqual(stop ? [expectedStop] : []);
      } finally {
        abort.abort();
        exitAvailable.resolve();
        replay.resolve();
        await outcome.catch(() => {});
      }
    },
  );

  test("Finding 3b: standalone OwnEngine automatically restarts and reconnects supervision after engine SIGKILL", async () => {
    const stateDir = scratch();
    const dbPath = join(stateDir, "orders.db");
    openStore(dbPath).close();
    const own = await OwnEngine.start({
      dbPath,
      stateDir,
      disableCheckpointer: true,
      restartBackoffMs: [50, 100],
    });
    try {
      const runId = 609;
      const hostDir = createRunHostDir(stateDir, runId);
      const probe = sandboxAwareProbe();
      const spawned = spawnRunHost({
        ...hostGuard(stateDir),
        v: RUN_HOST_PROTOCOL_VERSION,
        runId,
        runtimeDist: join(stateDir, "dist"),
        hostDir,
        transport: "plain",
        file: process.execPath,
        args: ["-e", "setTimeout(() => { process.stdout.write('SURVIVED_ENGINE_KILL\\n'); process.exit(0); }, 450);"],
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
        secretEnv: [],
        owner: "s2-f3-609",
        processGroup: true,
        timeoutMs: 12_000,
      }, { probe, command: builtHost });
      hosts.track({ pid: spawned.pid, started: spawned.started, hostDir }, probe);
      const record = makeRecord(stateDir, runId, hostDir, spawned);
      const reg = await registerRunHostLaunch(own, runId, {
        phase: "host-launch-started",
        hostDirName: basename(hostDir),
        specDigest: spawned.specDigest,
        pid: spawned.pid,
        started: spawned.started,
      });
      expect(reg.ok).toBe(true);
      writeRunHostRecord(stateDir, record);
      expect((await own.request("POST", "/v1/supervise/reconcile", null, 5_000)).status).toBe(200);
      await atStartGate(spawned, probe);
      spawned.releaseGate();

      let killedEngine = false;
      const outcome = await superviseRunHost(stateDir, record, {
        engine: own,
        alreadyRegistered: true,
        controlPollMs: 40,
        deadlineMs: 12_000,
        onEvent: ev => {
          if (!killedEngine && ev.kind === "host-started") {
            killedEngine = true;
            // Simulate abrupt ephemeral engine crash mid-run.
            const child = (own as unknown as { engine: SpawnedEngine }).engine.child;
            child.kill("SIGKILL");
          }
        },
      });
      expect(killedEngine).toBe(true);
      expect(outcome.kind).toBe("exited");
      if (outcome.kind === "exited") {
        expect(outcome.exit.code).toBe(0);
        expect(outcome.exit.stdout).toContain("SURVIVED_ENGINE_KILL");
      }
    } finally {
      await own.stop();
    }
  }, 20_000);

  test("Finding 3c: invokeAgent aborts gate before release on reconcile failure and preserves launch resources if supervision rejects after release", async () => {
    const stateDir = scratch();
    const dbPath = join(stateDir, "orders.db");
    const repoDir = join(stateDir, "repo");
    const home = join(stateDir, "home");
    const binDir = join(scratch(), "bin");
    mkdirSync(repoDir, { recursive: true, mode: 0o700 });
    mkdirSync(home, { recursive: true, mode: 0o700 });
    mkdirSync(binDir, { recursive: true, mode: 0o700 });
    saveProviderKey("gemini", "AIzaFakeKeyForTesting123", home);
    // A dedicated reviewer runs Claude or Codex (Gemini reviewers are refused before anything starts, invoke.ts).
    saveProviderKey("claude", "sk-ant-FakeClaudeKeyForTesting1", home);
    const ranMarker = join(binDir, "agent-ran.txt");
    const fakeGemini = join(binDir, "gemini");
    writeFileSync(
      fakeGemini,
      `#!/bin/sh\necho ran >> ${JSON.stringify(ranMarker)}\nsleep 10\n`,
      { mode: 0o700 },
    );
    writeFileSync(join(binDir, "claude"), `#!/bin/sh\necho ran >> ${JSON.stringify(ranMarker)}\nsleep 10\n`, { mode: 0o700 });

    const store = openStore(dbPath);
    const prevPath = process.env["PATH"];
    process.env["PATH"] = `${binDir}:${prevPath ?? "/usr/bin:/bin"}`;
    const probe = sandboxAwareProbe();
    const now = new Date("2026-12-08T10:00:00.000Z");
    try {
      register(store, { name: "w-f3c", host: hostname(), capacity: 4, repos: [repoDir], now, newToken: () => "tok-f3c" });
      store.createTask({ id: "T-F3C", title: "Finding 3c test" }, now);
      const taskRef = store.refFor("built-in", "T-F3C").id;
      store.placeTask(taskRef, repoDir);
      const took = acquire(store, taskRef, "w-f3c", { now, token: "tok-f3c", newLeaseId: () => "lease-f3c", ttlMs: 3_600_000 });
      expect(took.ok).toBe(true);
      const sourceRun = store.startRun({
        taskRef,
        leaseId: "lease-f3c",
        runner: "w-f3c",
        branch: "task/f3c-src",
        worktree: repoDir,
        provider: "gemini",
        model: "gemini-2.5-pro",
        ...bareLegacy("build", "gemini", "gemini-2.5-pro"),
        now,
      });
      store.finishRun(sourceRun, { outcome: "built", reason: "done", now });
      storeEvidence(store, join(stateDir, "evidence"), sourceRun, "terminal-diff", "terminal-diff.patch", Buffer.from("diff --git a/x b/x\n"), "git diff (exit 0)", now, { captureStatus: "ok" });
      const revReqA = store.requestReview(sourceRun, "alex", now);
      if (!revReqA.ok) throw Error(`review request A failed: ${revReqA.reason}`);

      // Case A: reconcile fails before gate opens -> host gate is aborted, agent never runs, pointer removed.
      const runA = store.startRun({
        taskRef,
        role: "reviewer",
        parentRun: sourceRun,
        request: revReqA.id,
        leaseId: "lease-f3c",
        runner: "w-f3c",
        provider: "claude",
        model: "claude-sonnet-4-6",
        ...bareLegacy("review", "claude", "claude-sonnet-4-6"),
        now,
      });
      let waited = 0; // The engine's silence uses up the launch's patience on the test's clock.
      const failReconcileEngine: EngineChannel = {
        async request<T>(method: "GET" | "POST" | "DELETE", path: string): Promise<{ status: number; body: T }> {
          if (method === "POST" && path.endsWith("/launch")) return { status: 200, body: { ok: true } as T };
          if (method === "POST" && path === "/v1/supervise/reconcile") { waited += 10_000; return { status: 503, body: { error: "engine unavailable" } as T }; }
          return { status: 404, body: {} as T };
        },
        onEvent() { return () => {}; },
      };
      setActiveEngineClient(failReconcileEngine);
      const launchA = reviewLaunch(repoDir, join(stateDir, "review-worktrees", String(runA)));
      // Another process holds the database just before the host is reserved: no host, no agent, and no start on record.
      const other = openStore(dbPath), refById = store.refById.bind(store);
      shortWriterWait(store, 1);
      store.refById = id => { store.refById = refById; other.raw().exec("BEGIN IMMEDIATE"); return refById(id); };
      const busy = await invokeAgent(
        store,
        runA,
        { provider: "claude", model: "claude-sonnet-4-6" },
        { phase: "review", brief: "do it", maxTurns: 2, permissionMode: "auto", skipPermissions: false, resumeSession: null },
        {
          reviewLaunch: launchA,
          keyHome: home,
          clock: () => now,
          hostProbe: probe,
          versionProbe: async () => ({ code: 0, stdout: "0.57.0\n" }),
        },
      ).catch((error: unknown) => error);
      other.raw().exec("ROLLBACK");
      other.close();
      expect(isDatabaseBusy(busy)).toBe(true);
      expect(store.getRun(runA)?.providerStartedAt).toBeNull();
      expect(store.openRunProcessCount(runA, now)).toBe(0);
      await expect(invokeAgent(
        store,
        runA,
        { provider: "claude", model: "claude-sonnet-4-6" },
        { phase: "review", brief: "do it", maxTurns: 2, permissionMode: "auto", skipPermissions: false, resumeSession: null },
        {
          reviewLaunch: launchA,
          keyHome: home,
          clock: () => new Date(now.getTime() + waited),
          hostProbe: probe,
          versionProbe: async () => ({ code: 0, stdout: "0.57.0\n" }),
        },
      )).rejects.toThrow(/arm supervision/);
      expect(existsSync(runHostPointerPath(stateDir, runA))).toBe(false);
      expect(existsSync(ranMarker)).toBe(false);
      store.finishRun(runA, { outcome: "failed", reason: "aborted", now });

      // Case B: reconcile succeeds, gate opens, then supervision rejects (e.g. engine rejects exit with 409) ->
      // invokeAgent's finally MUST NOT remove host-owned private directories while the host may still run.
      const revReqB = store.requestReview(sourceRun, "alex", now);
      if (!revReqB.ok) throw Error(`review request B failed: ${revReqB.reason}`);
      const runB = store.startRun({
        taskRef,
        role: "reviewer",
        parentRun: sourceRun,
        request: revReqB.id,
        leaseId: "lease-f3c",
        runner: "w-f3c",
        provider: "claude",
        model: "claude-sonnet-4-6",
        ...bareLegacy("review", "claude", "claude-sonnet-4-6"),
        now,
      });
      let launchCallsB = 0;
      let launchedBodyB: Record<string, unknown> = {};
      const rejectAfterReleaseEngine: EngineChannel = {
        async request<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<{ status: number; body: T }> {
          if (method === "POST" && path.endsWith("/launch")) {
            launchCallsB += 1;
            launchedBodyB = (body ?? {}) as Record<string, unknown>;
            return { status: 200, body: { ok: true } as T };
          }
          if (method === "POST" && path === "/v1/supervise/reconcile") {
            return {
              status: 200,
              body: {
                runs: [{
                  runId: runB,
                  pid: launchedBodyB["pid"],
                  started: launchedBodyB["started"],
                  specDigest: launchedBodyB["specDigest"],
                  status: "alive",
                  lastSeq: 0,
                }],
              } as T,
            };
          }
          if (method === "GET" && path.includes("/events")) {
            return { status: 200, body: { runId: runB, summary: { runId: runB, lastSeq: 0, status: "exited" }, events: [] } as T };
          }
          if (method === "GET" && path.endsWith("/exit")) {
            return { status: 409, body: { error: "rejected exit" } as T };
          }
          return { status: 404, body: {} as T };
        },
        onEvent() { return () => {}; },
      };
      setActiveEngineClient(rejectAfterReleaseEngine);
      await expect(invokeAgent(
        store,
        runB,
        { provider: "claude", model: "claude-sonnet-4-6" },
        { phase: "review", brief: "do it", maxTurns: 2, permissionMode: "auto", skipPermissions: false, resumeSession: null },
        {
          reviewLaunch: reviewLaunch(repoDir, join(stateDir, "review-worktrees", String(runB))),
          keyHome: home,
          clock: () => now,
          hostProbe: probe,
          versionProbe: async () => ({ code: 0, stdout: "0.57.0\n" }),
        },
      )).rejects.toThrow(/rejected/);
      // Fresh launch registered once before gate release (never a second registration inside superviseRunHost).
      expect(launchCallsB).toBe(1);
      const recB = readRunHostRecord(stateDir, runB);
      expect(recB).not.toBeNull();
      hosts.track(recB, probe);
      const specB = JSON.parse(readFileSync(recB!.specPath, "utf8")) as RunHostSpec;
      expect((specB.ownedPaths ?? []).length).toBeGreaterThan(0);
      for (const owned of specB.ownedPaths ?? []) {
        expect(existsSync(owned), `host-owned launch resource ${owned} must not be deleted while host may run`).toBe(true);
      }
    } finally {
      setActiveEngineClient(null);
      if (prevPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = prevPath;
      store.close();
    }
  }, 20_000);

  test("Finding 4a & 4b: thrown custody write does not advance lastSeq and exit waits until replay reaches exit.lastSeq", async () => {
    const stateDir = scratch();
    const runId = 604;
    const hostDir = createRunHostDir(stateDir, runId);
    const specDigest = "c".repeat(64);
    const started = "darwin:0f6a3c1e-2b4d-4e5f-8a9b-0c1d2e3f4a5b:1796718000:333333";
    const record: RunHostRecord = {
      v: RUN_HOST_PROTOCOL_VERSION,
      runId,
      hostDir,
      specPath: runHostSpecPath(hostDir),
      specDigest,
      runtimeDist: join(stateDir, "dist"),
      pid: 424244,
      started,
      role: "builder",
      provider: "claude",
      model: null,
      taskRef: 1,
      taskId: "t-604",
      leaseId: "lease-604",
      branch: null,
      worktree: null,
      phase: "build",
      lastSeq: 0,
      createdAt: new Date().toISOString(),
    };

    const pidA = fakePid(10);
    const pidB = fakePid(11);
    const allEvents = [
      { seq: 1, event: { v: 1, seq: 1, at: new Date().toISOString(), kind: "host-started", hostPid: record.pid, hostStarted: started } },
      { seq: 2, event: { v: 1, seq: 2, at: new Date().toISOString(), kind: "agent-spawned", pid: pidA, group: true } },
      { seq: 3, event: { v: 1, seq: 3, at: new Date().toISOString(), kind: "descendant", pid: pidB, group: false } },
    ];
    let eventsCalls = 0;
    const mockEngine: EngineChannel = {
      async request<T>(method: "GET" | "POST" | "DELETE", path: string): Promise<{ status: number; body: T }> {
        if (method === "POST" && path.endsWith("/launch")) return { status: 200, body: { ok: true } as T };
        if (method === "POST" && path.endsWith("/ack")) return { status: 200, body: { ok: true } as T };
        if (method === "GET" && path.includes("/events")) {
          eventsCalls += 1;
          const afterSeq = Number(new URL(`http://x${path}`).searchParams.get("afterSeq") ?? "0");
          // Call 1 (initial sync): returns seq 1..2 while alive (callback will throw on seq 2).
          if (eventsCalls === 1) {
            return {
              status: 200,
              body: { runId, summary: { runId, lastSeq: 3, status: "exited" }, events: allEvents.filter(e => e.seq > afterSeq && e.seq <= 2) } as T,
            };
          }
          // Call 2: transient read failure on closeout replay (must hold and retry, NOT finish exited!).
          if (eventsCalls === 2) {
            return { status: 500, body: { error: "SQLITE_BUSY" } as T };
          }
          // Call 3: returns only up to seq 2 (still short of exit.lastSeq=3 — must hold and retry!).
          if (eventsCalls === 3) {
            return {
              status: 200,
              body: { runId, summary: { runId, lastSeq: 3, status: "exited" }, events: allEvents.filter(e => e.seq > afterSeq && e.seq <= 2) } as T,
            };
          }
          // Call 4+: returns full events through seq 3.
          return {
            status: 200,
            body: { runId, summary: { runId, lastSeq: 3, status: "exited" }, events: allEvents.filter(e => e.seq > afterSeq) } as T,
          };
        }
        if (method === "GET" && path.endsWith("/exit")) {
          return {
            status: 200,
            body: {
              v: 1, runId, hostPid: record.pid, hostStarted: started, specDigest,
              code: 0, timedOut: false, notFound: false, stopped: false, stoppedByPlane: false,
              stdout: "done", stderr: "", sessionId: null, lastSeq: 3,
              egressCounts: null, finishedAt: new Date().toISOString(), error: null,
            } as T,
          };
        }
        return { status: 404, body: {} as T };
      },
      onEvent() { return () => {}; },
    };

    let threwOnce = false;
    const appliedPids: number[] = [];
    const outcome = await superviseRunHost(stateDir, record, {
      engine: mockEngine,
      controlPollMs: 25,
      deadlineMs: 3_000,
      onAgentSpawn: pid => {
        if (!threwOnce) {
          threwOnce = true;
          throw new Error("transient custody SQLITE_BUSY");
        }
        appliedPids.push(pid);
      },
      onDescendant: pid => {
        appliedPids.push(pid);
      },
    });
    expect(outcome.kind).toBe("exited");
    expect(outcome.lastSeq).toBe(3);
    expect(appliedPids).toEqual([pidA, pidB]);
    expect(eventsCalls).toBeGreaterThanOrEqual(4);
  });

  test("Finding 4c: replaying custody callbacks after abrupt restart does not duplicate run_process witnesses", () => {
    const stateDir = scratch();
    const dbPath = join(stateDir, "orders.db");
    const store = openStore(dbPath);
    try {
      const now = new Date("2026-12-08T10:00:00.000Z");
      const taskRef = store.refFor("built-in", "T-CUST-1").id;
      store.handle.prepare(
        "INSERT INTO claim (lease_id, task_ref, lease_generation, runner, acquired_at, heartbeat_at, expires_at) VALUES ('lease-c1', ?, 1, 'w-1', ?, ?, ?)",
      ).run(taskRef, now.toISOString(), now.toISOString(), now.toISOString());
      const runId = Number(store.handle.prepare(
        "INSERT INTO run (task_ref, role, lease_id, runner, provider, branch, worktree, started_at) VALUES (?, 'builder', 'lease-c1', 'w-1', 'claude', 'task/c1', ?, ?)",
      ).run(taskRef, stateDir, now.toISOString()).lastInsertRowid);
      const launchPid = fakePid(12);
      const agentPid = fakePid(13);
      const childPid = fakePid(14);
      const launch = { runId, pid: launchPid, started: "darwin:0f6a3c1e-2b4d-4e5f-8a9b-0c1d2e3f4a5b:1796718000:1", specDigest: "a".repeat(64) };
      bindEngineLaunch(store, launch, now);
      const cb = runHostCustodyCallbacks(store, runId, () => now, launch);

      // Apply once with monotonic seqs, mark descendant exited, then replay the exact same custody events as on abrupt worker restart.
      cb.onAgentSpawn(agentPid, true, 2);
      cb.onDescendant(childPid, false, 3);
      cb.onDescendantExit(childPid, false, 4);
      cb.onContainer({ backend: "cgroup", id: "cg-1", identity: "id-1" }, 5);
      cb.onContainerEmpty({ backend: "cgroup", id: "cg-1", identity: "id-1" }, 6);
      cb.onUnknown(7);
      // Replay pass: must insert zero duplicates and must not resurrect the exited descendant.
      cb.onAgentSpawn(agentPid, true, 2);
      cb.onDescendant(childPid, false, 3);
      cb.onDescendantExit(childPid, false, 4);
      cb.onContainer({ backend: "cgroup", id: "cg-1", identity: "id-1" }, 5);
      cb.onContainerEmpty({ backend: "cgroup", id: "cg-1", identity: "id-1" }, 6);
      cb.onUnknown(7);
      const rows = store.handle.prepare("SELECT pid, containment, container, container_empty_at FROM run_process WHERE run = ? ORDER BY id").all(runId) as {
        pid: number | null; containment: string | null; container: string | null; container_empty_at: string | null;
      }[];
      expect(rows.filter(r => r.pid === agentPid)).toHaveLength(1);
      expect(rows.filter(r => r.pid === childPid)).toHaveLength(1);
      expect(rows.filter(r => r.container === "cg-1")).toHaveLength(1);
      expect(rows.find(r => r.container === "cg-1")?.container_empty_at).not.toBeNull();
      expect(rows.filter(r => r.pid === null && r.container === null)).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  test("Finding 4d: abrupt restart adoption with stale disk pointer resumes from durable engine appliedSeq", async () => {
    const stateDir = scratch();
    const { executorClient } = await startDualRoleEngine(stateDir);
    const runId = 608;
    const hostDir = createRunHostDir(stateDir, runId);
    const probe = sandboxAwareProbe();
    const spawned = spawnRunHost({
      ...hostGuard(stateDir),
      v: RUN_HOST_PROTOCOL_VERSION,
      runId,
      runtimeDist: join(stateDir, "dist"),
      hostDir,
      transport: "plain",
      file: process.execPath,
      args: ["-e", "process.stdout.write('ABRUPT_CURSOR_OK\\n'); process.exit(0);"],
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
      secretEnv: [],
      owner: "s2-f4d-608",
      processGroup: true,
      timeoutMs: 10_000,
    }, { probe, command: builtHost });
    hosts.track({ pid: spawned.pid, started: spawned.started, hostDir }, probe);
    const record = makeRecord(stateDir, runId, hostDir, spawned);
    expect((await registerRunHostLaunch(executorClient, runId, {
      phase: "host-launch-started",
      hostDirName: basename(hostDir),
      specDigest: spawned.specDigest,
      pid: spawned.pid,
      started: spawned.started,
    })).ok).toBe(true);
    writeRunHostRecord(stateDir, record);
    await atStartGate(spawned, probe);
    spawned.releaseGate();

    const firstEvents: RunHostEvent[] = [];
    const first = await superviseRunHost(stateDir, record, {
      engine: executorClient,
      alreadyRegistered: true,
      deadlineMs: 12_000,
      onEvent: ev => firstEvents.push(ev),
    });
    expect(first.kind).toBe("exited");
    expect(first.lastSeq).toBeGreaterThanOrEqual(2);

    // Simulate abrupt restart where disk pointer `record.lastSeq` is still 0 (never handed off):
    // adoption with resumeFromCursor: true resumes from the engine's durable appliedSeq and replays 0 duplicates.
    const replayEvents: RunHostEvent[] = [];
    const adopted = await superviseRunHost(stateDir, { ...record, lastSeq: 0 }, {
      engine: executorClient,
      resumeFromCursor: true,
      deadlineMs: 12_000,
      onEvent: ev => replayEvents.push(ev),
    }, 0);
    expect(adopted.kind).toBe("exited");
    expect(adopted.lastSeq).toBe(first.lastSeq);
    expect(replayEvents).toEqual([]);
  }, 20_000);

  test("Finding 6: transient non-200 stop response retries POST /stop until 200", async () => {
    const stateDir = scratch();
    const runId = 606;
    const hostDir = createRunHostDir(stateDir, runId);
    const specDigest = "d".repeat(64);
    const started = "darwin:0f6a3c1e-2b4d-4e5f-8a9b-0c1d2e3f4a5b:1796718000:444444";
    const record: RunHostRecord = {
      v: RUN_HOST_PROTOCOL_VERSION,
      runId,
      hostDir,
      specPath: runHostSpecPath(hostDir),
      specDigest,
      runtimeDist: join(stateDir, "dist"),
      pid: 424246,
      started,
      role: "builder",
      provider: "claude",
      model: null,
      taskRef: 1,
      taskId: "t-606",
      leaseId: "lease-606",
      branch: null,
      worktree: null,
      phase: "build",
      lastSeq: 0,
      createdAt: new Date().toISOString(),
    };

    const listeners: ((ev: RolePushEvent) => void)[] = [];
    let stopAttempts = 0;
    let exited = false;
    const mockEngine: EngineChannel = {
      async request<T>(method: "GET" | "POST" | "DELETE", path: string): Promise<{ status: number; body: T }> {
        if (method === "POST" && path.endsWith("/launch")) return { status: 200, body: { ok: true } as T };
        if (method === "POST" && path.endsWith("/stop")) {
          stopAttempts += 1;
          if (stopAttempts === 1) return { status: 503, body: { error: "engine restarting" } as T };
          if (stopAttempts === 2) return { status: 409, body: { error: "not reconciled yet" } as T };
          exited = true;
          setImmediate(() => {
            for (const h of listeners) h({ event: "run_host.exited", payload: { runId, lastSeq: 0 } });
          });
          return { status: 200, body: { ok: true } as T };
        }
        if (method === "GET" && path.includes("/events")) {
          return {
            status: 200,
            body: { runId, summary: { runId, lastSeq: 0, status: exited ? "exited" : "alive" }, events: [] } as T,
          };
        }
        if (method === "GET" && path.endsWith("/exit")) {
          return {
            status: 200,
            body: {
              v: 1, runId, hostPid: record.pid, hostStarted: started, specDigest,
              code: 143, timedOut: false, notFound: false, stopped: true, stoppedByPlane: true,
              stdout: "", stderr: "", sessionId: null, lastSeq: 0,
              egressCounts: null, finishedAt: new Date().toISOString(), error: null,
            } as T,
          };
        }
        return { status: 404, body: {} as T };
      },
      onEvent(h) {
        listeners.push(h);
        return () => { const i = listeners.indexOf(h); if (i >= 0) listeners.splice(i, 1); };
      },
    };

    const outcome = await superviseRunHost(stateDir, record, {
      engine: mockEngine,
      controlPollMs: 25,
      deadlineMs: 2_500,
      shouldStopRun: () => "operator stop",
    });
    expect(outcome.kind).toBe("exited");
    expect(stopAttempts).toBe(3);
  });

  test("Finding 7: failed or timed-out native census returns 'unknown' and updater refuses to prune or spare nothing", async () => {
    const stateDir = scratch();
    const staged = join(stateDir, "staged-upgrades");
    mkdirSync(staged, { recursive: true });
    const dirsToKeep: string[] = [];
    for (const name of ["release-0.9.149-aaaa", "release-0.9.150-bbbb", "release-0.9.151-cccc", "release-0.9.152-dddd"]) {
      const d = join(staged, name);
      mkdirSync(d, { recursive: true });
      dirsToKeep.push(d);
    }

    const fakeBin = join(stateDir, "failing-engine");
    writeFileSync(fakeBin, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    const slowBin = join(stateDir, "slow-engine");
    writeFileSync(slowBin, "#!/bin/sh\nsleep 5\n", { mode: 0o700 });
    // Security invariant: environment TOOLROLL_ENGINE_BIN must NEVER hijack production liveness/census resolution.
    const prevEnvBin = process.env["TOOLROLL_ENGINE_BIN"];
    process.env["TOOLROLL_ENGINE_BIN"] = fakeBin;
    try {
      expect(resolveEngineBinary()).not.toBe(fakeBin);
      expect(scanRunHosts(stateDir).status).toBe("ok");
    } finally {
      if (prevEnvBin === undefined) delete process.env["TOOLROLL_ENGINE_BIN"];
      else process.env["TOOLROLL_ENGINE_BIN"] = prevEnvBin;
    }
    setEngineBinaryForTests(fakeBin);
    try {
      expect(scanRunHosts(stateDir).status).toBe("unknown");
      expect(liveRunHostRuntimes(stateDir)).toBe("unknown");
      expect(listRunHostRecords(stateDir)).toBe("unknown");
      // Timed-out native scan is also 'unknown', never empty/zero.
      setEngineBinaryForTests(slowBin);
      expect(scanRunHosts(stateDir, { timeoutMs: 80 }).status).toBe("unknown");

      // With an unavailable census, pruneRuntimes MUST refuse to delete any staged runtimes.
      setEngineBinaryForTests(fakeBin);
      expect(pruneRuntimes(stateDir, [])).toEqual([]);
      for (const d of dirsToKeep) expect(existsSync(d)).toBe(true);

      // Updater handoff (stopServices -> keptRunHostTrees) MUST refuse when census is 'unknown'
      // instead of sparing nothing and stopping the service.
      const f = updateFixture();
      dirs.push(f.root);
      const outcome = await startRuntimeUpdate({
        stateDir: f.stateDir,
        databaseFile: f.databaseFile,
        actor: "alex",
        current: { version: "0.6.0", dist: f.oldDist },
        version: "0.7.0",
        when: "now",
      }, f.system);
      expect(outcome.ok).toBe(false);
      expect(outcome.phase).toBe("refused");
      expect(outcome.message).toMatch(/live running agents/i);
      expect(f.calls.filter(c => c.startsWith("stop:"))).toEqual([]);
    } finally {
      setEngineBinaryForTests(null);
    }
  });

  test("Round-2 R1-1: startup recovery must confirm stop before handing back a live unsupported-version host", async () => {
    const stateDir = scratch();
    const dbPath = join(stateDir, "orders.db");
    const repoDir = join(stateDir, "repo");
    mkdirSync(repoDir, { recursive: true, mode: 0o700 });
    const store = openStore(dbPath);
    const now = new Date("2026-12-08T12:00:00.000Z");
    const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000);"], {
      detached: true,
      stdio: "ignore",
    });
    const probe = sandboxAwareProbe();
    let stopFlag = false;
    try {
      expect(sleeper.pid).toBeDefined();
      const pid = sleeper.pid!;
      const started = probe.start(pid);
      expect(started).not.toBeNull();
      register(store, { name: "w-r2-r1", host: hostname(), capacity: 4, repos: [repoDir], now, newToken: () => "tok-r2-r1" });
      store.createTask({ id: "T-R2-R1", title: "Round 2 R1-1" }, now);
      const taskRef = store.refFor("built-in", "T-R2-R1").id;
      store.placeTask(taskRef, repoDir);
      const took = acquire(store, taskRef, "w-r2-r1", { now, token: "tok-r2-r1", newLeaseId: () => "lease-r2-r1", ttlMs: 3_600_000 });
      expect(took.ok).toBe(true);
      const runId = store.startRun({
        taskRef,
        leaseId: "lease-r2-r1",
        runner: "w-r2-r1",
        branch: "task/r2-r1",
        worktree: repoDir,
        provider: "claude",
        model: "claude-sonnet-4-6",
        ...bareLegacy("build", "claude", "claude-sonnet-4-6"),
        now,
      });
      const hostDir = createRunHostDir(stateDir, runId);
      const specPath = runHostSpecPath(hostDir);
      const v99Spec = JSON.stringify({ v: 99, runId, hostDir, runtimeDist: join(stateDir, "dist") });
      writeFileSync(specPath, v99Spec, { mode: 0o600 });
      const specDigest = createHash("sha256").update(v99Spec).digest("hex");
      writeRunHostRecord(stateDir, {
        v: RUN_HOST_PROTOCOL_VERSION,
        runId,
        hostDir,
        specPath,
        specDigest,
        runtimeDist: join(stateDir, "dist"),
        pid,
        started: started!,
        role: "builder",
        provider: "claude",
        model: "claude-sonnet-4-6",
        taskRef,
        taskId: "T-R2-R1",
        leaseId: "lease-r2-r1",
        branch: "task/r2-r1",
        worktree: repoDir,
        phase: "build",
        lastSeq: 0,
        createdAt: now.toISOString(),
      });

      const adoption = await adoptStartupRunsForRepo(store, {
        stateDir,
        repo: repoDir,
        runner: "w-r2-r1",
        token: "tok-r2-r1",
        incarnation: "inc-r2-r1",
        pool: join(stateDir, "pool"),
        evidenceRoot: join(stateDir, "evidence"),
        clock: () => now,
        shouldStop: () => stopFlag,
        shouldHandoff: () => false,
        hostProbe: probe,
        progress: () => {},
      });

      // Stop was requested, but because the live host has NOT exited yet, the run MUST stay open
      // and the pointer MUST remain intact.
      expect(existsSync(runHostStopPath(hostDir))).toBe(true);
      expect(store.getRun(runId)?.outcome).toBeNull();
      expect(existsSync(runHostPointerPath(stateDir, runId))).toBe(true);

      // Once the host actually exits, startup recovery confirms stop and hands the run back.
      try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
      await waitForHostExit({ pid, started: started! }, probe, 3_000);
      await Promise.all(adoption.tasks);
      expect(store.getRun(runId)?.outcome).toBe("failed");
      expect(store.getRun(runId)?.reason).toBe("interrupted");
      expect(existsSync(runHostPointerPath(stateDir, runId))).toBe(false);
    } finally {
      stopFlag = true;
      if (sleeper.pid !== undefined) {
        try { process.kill(-sleeper.pid, "SIGKILL"); } catch { /* ignore */ }
      }
      store.close();
    }
  }, 15_000);

  test.each(["confirmed", "exited", "updating", "restarting", "unknown"] as const)(
    "a gated launch retries missing supervision and respects host custody (%s)", async ending => {
      const repo = scratch();
      const databaseFile = join(repo, "orders.db");
      const store = openStore(databaseFile);
      const start = new Date("2026-12-08T12:05:00.000Z");
      let now = start;
      const clock = () => now;
      const runner = "gate-worker", token = "gate-token", id = "T-GATE", leaseId = "gate-lease";
      const worktree = join(repo, "checkout"), branch = "task/gate";
      mkdirSync(worktree, { mode: 0o700 });
      try {
        register(store, { name: runner, host: hostname(), capacity: 1, repos: [repo], now, newToken: () => token });
        store.createTask({ id, title: "Retry a busy launch" }, now);
        const taskRef = store.refFor("built-in", id).id;
        store.placeTask(taskRef, repo);
        expect(acquire(store, taskRef, runner, { now, token, newLeaseId: () => leaseId }).ok).toBe(true);
        store.raw().prepare("UPDATE task SET state = 'running' WHERE id = ?").run(id);
        store.saveWorktree({ path: worktree, repo, branch, runner, taskRef, createdAt: now.toISOString(),
          leasedAt: now.toISOString(), releasedAt: null, verified: true });
        const attempt = { taskRef, runner, branch, worktree, provider: "claude", model: "claude-sonnet-4-6",
          ...bareLegacy("build", "claude", "claude-sonnet-4-6") };
        const runId = store.startRun({ ...attempt, leaseId, now });
        store.stampProviderStart(runId, now);
        const launch = { runId, pid: fakePid(71), started: "proc:00000000-0000-0000-0000-000000000000:13", specDigest: "a".repeat(64) };
        const exits = ending !== "confirmed" && ending !== "unknown";
        let requests = 0, opened = 0, aborted = 0;
        const engine: EngineChannel = {
          onEvent: () => () => {},
          async request<T>() {
            requests++;
            const ready = { ...launch, status: "alive" };
            const body = requests === 1 ? { runs: [] }
              : requests === 2 || exits ? { runs: [{ ...ready, pid: fakePid(70), status: "exited" }], failed: [{ runId, reason: "adoption busy\nprivate agent output", transient: true }] }
              : { runs: [ending === "unknown" ? { ...ready, started: "different" } : ready] };
            return { status: 200, body: body as T };
          },
        };
        const hostDir = createRunHostDir(repo, runId);
        const child = {
          ...launch, specPath: runHostSpecPath(hostDir),
          releaseGate: () => { opened++; }, abortGate: async () => { aborted++; return exits; },
        };
        const record = { ...makeRecord(repo, runId, hostDir, child), taskRef, taskId: id, leaseId, branch, worktree };
        const gated = launchWitnessedRunHost(store, runId, clock, () => child, async spawned => {
          bindEngineLaunch(store, record, now);
          writeRunHostRecord(repo, record);
          await confirmRunHost(engine, spawned, {
            clock, stopping: () => false, wait: async ms => { now = new Date(now.getTime() + ms); },
          });
        }, () => discardAbortedHostPointer(repo, store, record));
        if (ending === "confirmed") {
          await gated;
          expect([requests, opened, aborted]).toEqual([3, 1, 0]);
          return;
        }
        const error: unknown = await gated.catch((reason: unknown) => reason);
        if (!(error instanceof Error)) throw Error("gate opened without confirmation");
        expect(existsSync(runHostPointerPath(repo, runId))).toBe(ending === "unknown");
        expect([opened, aborted]).toEqual([0, 1]);
        if (ending === "restarting") store.workerShutdown = { handoff: false };
        const log: string[] = [], replies: string[] = [];
        await recoverFailedTurn({ store, databaseFile, clock, evidenceRoot: repo, json: true,
          write: line => replies.push(line), workerLog: line => log.push(line),
          shouldStop: () => ending === "unknown", shouldHandoff: () => ending === "updating" }, runId, error, { repo, runner, token, pool: repo, incarnation: "worker" });
        expect(replies).toEqual([]);
        expect(log).toEqual([expect.stringMatching(new RegExp(`run #${runId} was interrupted.*supervision`))]);
        expect(log.join("")).not.toContain("private agent output");
        if (ending === "unknown") {
          expect(requests).toBe(3);
          expect(store.serviceCursor(`host-reserved:${runId}`)).toBe(1);
          expect(isEngineOwnedHost(store, runId)).toBe(true);
          expect(hostedLeaseHeld(store, leaseId, now)).toBe(true);
          expect(store.getRun(runId)?.outcome).toBeNull();
          expect(currentClaim(store, taskRef, now)?.leaseId).toBe(leaseId);
          expect(store.getWorktree(worktree)?.releasedAt).toBeNull();
          return;
        }
        expect(error.message).toContain("adoption busy");
        expect(requests).toBeGreaterThan(2);
        expect(now.getTime() - start.getTime()).toBeLessThanOrEqual(10_000);
        expect(isEngineOwnedHost(store, runId)).toBe(false);
        expect(store.getRun(runId)).toMatchObject({ outcome: "failed", reason: "interrupted" });
        expect(store.openRunProcessCount(runId, now)).toBe(0);
        expect(currentClaim(store, taskRef, now)).toBeNull();
        expect(store.getWorktree(worktree)).toMatchObject({ releasedAt: now.toISOString(), verified: false });
        expect(store.getTask(id)?.state).toBe("queued");
        expect(store.lookupRef(id)?.strikes).toBe(0);
        if (ending !== "restarting") {
          // An update's handoff still waits: work can be taken while it is on.
          expect(store.activeHold(taskRef, now)?.ownerKind).toBe("backoff");
          now = new Date(now.getTime() + 60_000);
        }
        expect(store.activeHold(taskRef, now)).toBeNull();
        expect(acquire(store, taskRef, runner, { now, token, newLeaseId: () => "next" }).ok).toBe(true);
        expect(store.startRun({ ...attempt, leaseId: "next", now })).toBeGreaterThan(runId);
      } finally { store.close(); }
    },
  );

  test("Round-2 R1-5: invokeAgent refuses to open start gate when reconcile 200 omits or misidentifies this host", async () => {
    const stateDir = scratch();
    const dbPath = join(stateDir, "orders.db");
    const repoDir = join(stateDir, "repo");
    const home = join(stateDir, "home");
    const binDir = join(scratch(), "bin");
    mkdirSync(repoDir, { recursive: true, mode: 0o700 });
    mkdirSync(home, { recursive: true, mode: 0o700 });
    mkdirSync(binDir, { recursive: true, mode: 0o700 });
    saveProviderKey("gemini", "AIzaFakeKeyForTesting123", home);
    // A dedicated reviewer runs Claude or Codex (Gemini reviewers are refused before anything starts, invoke.ts).
    saveProviderKey("claude", "sk-ant-FakeClaudeKeyForTesting1", home);
    const ranMarker = join(binDir, "agent-ran-r1-5.txt");
    writeFileSync(
      join(binDir, "gemini"),
      `#!/bin/sh\necho ran >> ${JSON.stringify(ranMarker)}\nsleep 10\n`,
      { mode: 0o700 },
    );
    writeFileSync(join(binDir, "claude"), `#!/bin/sh\necho ran >> ${JSON.stringify(ranMarker)}\nsleep 10\n`, { mode: 0o700 });

    const store = openStore(dbPath);
    const prevPath = process.env["PATH"];
    process.env["PATH"] = `${binDir}:${prevPath ?? "/usr/bin:/bin"}`;
    const probe = sandboxAwareProbe();
    const now = new Date("2026-12-08T12:05:00.000Z");
    try {
      register(store, { name: "w-r2-r5", host: hostname(), capacity: 4, repos: [repoDir], now, newToken: () => "tok-r2-r5" });
      store.createTask({ id: "T-R2-R5", title: "Round 2 R1-5" }, now);
      const taskRef = store.refFor("built-in", "T-R2-R5").id;
      store.placeTask(taskRef, repoDir);
      expect(acquire(store, taskRef, "w-r2-r5", { now, token: "tok-r2-r5", newLeaseId: () => "lease-r2-r5", ttlMs: 3_600_000 }).ok).toBe(true);
      const sourceRun = store.startRun({
        taskRef, leaseId: "lease-r2-r5", runner: "w-r2-r5", branch: "task/r2-r5-src",
        worktree: repoDir, provider: "gemini", model: "gemini-2.5-pro",
        ...bareLegacy("build", "gemini", "gemini-2.5-pro"), now,
      });
      store.finishRun(sourceRun, { outcome: "built", reason: "done", now });
      storeEvidence(store, join(stateDir, "evidence"), sourceRun, "terminal-diff", "terminal-diff.patch", Buffer.from("diff --git a/x b/x\n"), "git diff (exit 0)", now, { captureStatus: "ok" });

      const cases: { label: string; reconcileRuns: (runId: number, reg: Record<string, unknown>) => unknown[] }[] = [
        { label: "absent from runs", reconcileRuns: () => [] },
        { label: "handed-off status", reconcileRuns: (runId, reg) => [{ runId, pid: reg["pid"], started: reg["started"], specDigest: reg["specDigest"], status: "handed-off", lastSeq: 0 }] },
        { label: "wrong pid", reconcileRuns: (runId, reg) => [{ runId, pid: Number(reg["pid"]) + 1, started: reg["started"], specDigest: reg["specDigest"], status: "alive", lastSeq: 0 }] },
      ];

      for (const c of cases) {
        const revReq = store.requestReview(sourceRun, "alex", now);
        if (!revReq.ok) throw Error(`review request failed: ${revReq.reason}`);
        const runId = store.startRun({
          taskRef, role: "reviewer", parentRun: sourceRun, request: revReq.id,
          leaseId: "lease-r2-r5", runner: "w-r2-r5", provider: "claude", model: "claude-sonnet-4-6",
          ...bareLegacy("review", "claude", "claude-sonnet-4-6"), now,
        });
        let registeredBody: Record<string, unknown> = {};
        let waited = 0;
        const engine: EngineChannel = {
          async request<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<{ status: number; body: T }> {
            if (method === "POST" && path.endsWith("/launch")) {
              registeredBody = (body ?? {}) as Record<string, unknown>;
              return { status: 200, body: { ok: true } as T };
            }
            if (method === "POST" && path === "/v1/supervise/reconcile") {
              waited += 10_000;
              return { status: 200, body: { runs: c.reconcileRuns(runId, registeredBody) } as T };
            }
            return { status: 404, body: {} as T };
          },
          onEvent() { return () => {}; },
        };
        setActiveEngineClient(engine);
        await expect(invokeAgent(
          store,
          runId,
          { provider: "claude", model: "claude-sonnet-4-6" },
          { phase: "review", brief: "do it", maxTurns: 2, permissionMode: "auto", skipPermissions: false, resumeSession: null },
          {
            reviewLaunch: reviewLaunch(repoDir, join(stateDir, "review-worktrees", String(runId))),
            keyHome: home,
            clock: () => new Date(now.getTime() + waited),
            hostProbe: probe,
            versionProbe: async () => ({ code: 0, stdout: "0.57.0\n" }),
          },
        ), `case ${c.label}`).rejects.toThrow(/supervision/i);
        expect(existsSync(runHostPointerPath(stateDir, runId)), `pointer cleaned for ${c.label}`).toBe(false);
        expect(existsSync(ranMarker), `gated agent never ran for ${c.label}`).toBe(false);
        store.finishRun(runId, { outcome: "failed", reason: "aborted", now });
      }
    } finally {
      setActiveEngineClient(null);
      if (prevPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = prevPath;
      store.close();
    }
  }, 20_000);

  test("Round-2 R1-6: superviseRunHost rejects interior event sequence gap [1, 3] instead of returning exited", async () => {
    const stateDir = scratch();
    const runId = 706;
    const hostDir = createRunHostDir(stateDir, runId);
    const specDigest = "e".repeat(64);
    const started = "darwin:0f6a3c1e-2b4d-4e5f-8a9b-0c1d2e3f4a5b:1796724000:111";
    const record: RunHostRecord = {
      v: RUN_HOST_PROTOCOL_VERSION,
      runId,
      hostDir,
      specPath: runHostSpecPath(hostDir),
      specDigest,
      runtimeDist: join(stateDir, "dist"),
      pid: 424706,
      started,
      role: "builder",
      provider: "claude",
      model: null,
      taskRef: 1,
      taskId: "t-706",
      leaseId: "lease-706",
      branch: null,
      worktree: null,
      phase: "build",
      lastSeq: 0,
      createdAt: new Date().toISOString(),
    };
    const gapEvents = [
      { seq: 1, event: { v: 1, seq: 1, at: new Date().toISOString(), kind: "host-started", hostPid: record.pid, hostStarted: started } },
      // seq 2 is missing!
      { seq: 3, event: { v: 1, seq: 3, at: new Date().toISOString(), kind: "descendant", pid: fakePid(15), group: false } },
    ];
    const mockEngine: EngineChannel = {
      async request<T>(method: "GET" | "POST" | "DELETE", path: string): Promise<{ status: number; body: T }> {
        if (method === "POST" && path.endsWith("/launch")) return { status: 200, body: { ok: true } as T };
        if (method === "POST" && path.endsWith("/ack")) return { status: 200, body: { ok: true } as T };
        if (method === "GET" && path.includes("/events")) {
          const afterSeq = Number(new URL(`http://x${path}`).searchParams.get("afterSeq") ?? "0");
          return {
            status: 200,
            body: {
              runId,
              summary: { runId, lastSeq: 3, status: "exited" },
              events: gapEvents.filter(e => e.seq > afterSeq),
            } as T,
          };
        }
        if (method === "GET" && path.endsWith("/exit")) {
          return {
            status: 200,
            body: {
              v: 1, runId, hostPid: record.pid, hostStarted: started, specDigest,
              code: 0, timedOut: false, notFound: false, stopped: false, stoppedByPlane: false,
              stdout: "done", stderr: "", sessionId: null, lastSeq: 3,
              egressCounts: null, finishedAt: new Date().toISOString(), error: null,
            } as T,
          };
        }
        return { status: 404, body: {} as T };
      },
      onEvent() { return () => {}; },
    };

    const appliedSeqs: number[] = [];
    await expect(superviseRunHost(stateDir, record, {
      engine: mockEngine,
      controlPollMs: 25,
      deadlineMs: 2_000,
      onEvent: ev => appliedSeqs.push(ev.seq),
    })).rejects.toThrow(/gap|sequence/i);
    expect(appliedSeqs).toEqual([1]);
  });

  test("Round-2 New-2: custody replay preserves reused PID witness and marks only the witnessed container empty", () => {
    const stateDir = scratch();
    const dbPath = join(stateDir, "orders.db");
    const store = openStore(dbPath);
    try {
      const now = new Date("2026-12-08T12:10:00.000Z");
      const taskRef = store.refFor("built-in", "T-CUST-R2").id;
      store.handle.prepare(
        "INSERT INTO claim (lease_id, task_ref, lease_generation, runner, acquired_at, heartbeat_at, expires_at) VALUES ('lease-c2', ?, 1, 'w-1', ?, ?, ?)",
      ).run(taskRef, now.toISOString(), now.toISOString(), now.toISOString());
      const runId = Number(store.handle.prepare(
        "INSERT INTO run (task_ref, role, lease_id, runner, provider, branch, worktree, started_at) VALUES (?, 'builder', 'lease-c2', 'w-1', 'claude', 'task/c2', ?, ?)",
      ).run(taskRef, stateDir, now.toISOString()).lastInsertRowid);

      const launchPid = fakePid(16);
      const reusedPid = fakePid(17);
      const launch = { runId, pid: launchPid, started: "darwin:0f6a3c1e-2b4d-4e5f-8a9b-0c1d2e3f4a5b:1796724500:1", specDigest: "b".repeat(64) };
      bindEngineLaunch(store, launch, now);
      const cb = runHostCustodyCallbacks(store, runId, () => now, launch);
      // 1) PID spawns (seq 2), exits (seq 3), then is reused by a genuinely new process (seq 4).
      cb.onAgentSpawn(reusedPid, true, 2);
      cb.onDescendantExit(reusedPid, true, 3);
      cb.onDescendant(reusedPid, true, 4);
      const openForReused = store.handle.prepare(
        "SELECT COUNT(*) AS n FROM run_process WHERE run = ? AND pid = ? AND exited_at IS NULL",
      ).get(runId, reusedPid) as { n: number };
      expect(openForReused.n).toBe(1);

      // Replaying seq 2, 3, 4 after an abrupt restart must neither duplicate nor let replayed seq 3 close seq 4's open witness.
      cb.onAgentSpawn(reusedPid, true, 2);
      cb.onDescendantExit(reusedPid, true, 3);
      cb.onDescendant(reusedPid, true, 4);
      const allForReused = store.handle.prepare(
        "SELECT exited_at FROM run_process WHERE run = ? AND pid = ? ORDER BY id",
      ).all(runId, reusedPid) as { exited_at: string | null }[];
      expect(allForReused).toHaveLength(2);
      expect(allForReused[0]!.exited_at).not.toBeNull();
      expect(allForReused[1]!.exited_at).toBeNull();

      // 2) Two containers open concurrently: targeted container-empty marks ONLY cg-r2-1 empty, leaving cg-r2-2 open.
      cb.onContainer({ backend: "cgroup", id: "cg-r2-1", identity: "id-1" }, 5);
      cb.onContainer({ backend: "cgroup", id: "cg-r2-2", identity: "id-2" }, 6);
      cb.onContainerEmpty({ backend: "cgroup", id: "cg-r2-1", identity: "id-1" }, 7);
      const containersAfterTargeted = store.handle.prepare(
        "SELECT container, container_empty_at FROM run_process WHERE run = ? AND container IS NOT NULL ORDER BY id",
      ).all(runId) as { container: string; container_empty_at: string | null }[];
      expect(containersAfterTargeted).toHaveLength(2);
      expect(containersAfterTargeted[0]!.container).toBe("cg-r2-1");
      expect(containersAfterTargeted[0]!.container_empty_at).not.toBeNull();
      expect(containersAfterTargeted[1]!.container).toBe("cg-r2-2");
      expect(containersAfterTargeted[1]!.container_empty_at).toBeNull();

      // 3) Re-opening a container after cg-r2-1 emptied creates a brand-new open witness (seq 8).
      cb.onContainer({ backend: "cgroup", id: "cg-r2-1", identity: "id-1" }, 8);
      // 4) Targeted container-empty with non-matching identity leaves both open containers intact.
      cb.onContainerEmpty({ backend: "cgroup", id: "cg-r2-1", identity: "id-other" }, 9);
      const stillOpen = store.handle.prepare(
        "SELECT container FROM run_process WHERE run = ? AND container IS NOT NULL AND container_empty_at IS NULL ORDER BY id",
      ).all(runId) as { container: string }[];
      expect(stillOpen.map(r => r.container)).toEqual(["cg-r2-2", "cg-r2-1"]);

      // 5) Legacy (pre-engine) hosts stay on the legacy callback path above record.lastSeq and never replay or duplicate settled witnesses.
      const legacyLaunch = { runId, pid: launchPid, started: launch.started, specDigest: "c".repeat(64) };
      const legacyCb = legacyRunHostCustodyCallbacks(store, runId, () => now, legacyLaunch, 8);
      legacyCb.applyLegacyEvent({ v: 1, seq: 2, at: now.toISOString(), kind: "agent-spawned", pid: reusedPid, group: true }, () => legacyCb.onAgentSpawn(reusedPid, true));
      legacyCb.applyLegacyEvent({ v: 1, seq: 3, at: now.toISOString(), kind: "descendant-exit", pid: reusedPid, group: true }, () => legacyCb.onDescendantExit(reusedPid, true));
      legacyCb.applyLegacyEvent({ v: 1, seq: 4, at: now.toISOString(), kind: "descendant", pid: reusedPid, group: true }, () => legacyCb.onDescendant(reusedPid, true));
      legacyCb.applyLegacyEvent({ v: 1, seq: 8, at: now.toISOString(), kind: "container", backend: "cgroup", id: "cg-r2-1", identity: "id-1" }, () => legacyCb.onContainer({ backend: "cgroup", id: "cg-r2-1", identity: "id-1" }));
      expect(legacyCb.appliedThrough()).toBe(8);
      const afterLegacySkip = store.handle.prepare(
        "SELECT COUNT(*) AS n FROM run_process WHERE run = ? AND pid = ?",
      ).get(runId, reusedPid) as { n: number };
      expect(afterLegacySkip.n).toBe(2);
      const cgAfterLegacySkip = store.handle.prepare(
        "SELECT COUNT(*) AS n FROM run_process WHERE run = ? AND container = 'cg-r2-1' AND container_empty_at IS NULL",
      ).get(runId) as { n: number };
      expect(cgAfterLegacySkip.n).toBe(1);
    } finally {
      store.close();
    }
  });

  test("Round-2 New-3: persistent stop refusal backs off independently of healthy event reads", async () => {
    const stateDir = scratch();
    const runId = 703;
    const hostDir = createRunHostDir(stateDir, runId);
    const specDigest = "f".repeat(64);
    const started = "darwin:0f6a3c1e-2b4d-4e5f-8a9b-0c1d2e3f4a5b:1796724100:222";
    const record: RunHostRecord = {
      v: RUN_HOST_PROTOCOL_VERSION,
      runId,
      hostDir,
      specPath: runHostSpecPath(hostDir),
      specDigest,
      runtimeDist: join(stateDir, "dist"),
      pid: 424703,
      started,
      role: "builder",
      provider: "claude",
      model: null,
      taskRef: 1,
      taskId: "t-703",
      leaseId: "lease-703",
      branch: null,
      worktree: null,
      phase: "build",
      lastSeq: 0,
      createdAt: new Date().toISOString(),
    };

    let stopCalls = 0;
    let eventCalls = 0;
    const ac = new AbortController();
    const mockEngine: EngineChannel = {
      async request<T>(method: "GET" | "POST" | "DELETE", path: string): Promise<{ status: number; body: T }> {
        if (method === "POST" && path.endsWith("/launch")) return { status: 200, body: { ok: true } as T };
        if (method === "POST" && path.endsWith("/stop")) {
          stopCalls += 1;
          if (stopCalls >= 25) ac.abort();
          return { status: 503, body: { error: "persistent refusal" } as T };
        }
        if (method === "GET" && path.includes("/events")) {
          eventCalls += 1;
          return {
            status: 200,
            body: { runId, summary: { runId, lastSeq: 0, status: "alive" }, events: [] } as T,
          };
        }
        return { status: 404, body: {} as T };
      },
      onEvent() { return () => {}; },
    };

    await expect(superviseRunHost(stateDir, record, {
      engine: mockEngine,
      controlPollMs: 250,
      deadlineMs: 220,
      signal: ac.signal,
      shouldStopRun: () => "operator stop",
    })).rejects.toThrow(/Timed out|Aborted/);
    expect(stopCalls).toBeGreaterThanOrEqual(1);
    expect(stopCalls).toBeLessThanOrEqual(4);
    expect(eventCalls).toBeLessThanOrEqual(6);
  });

  test("Round-2 New-4: terminal-with-gap fails closed immediately instead of retrying forever", async () => {
    const stateDir = scratch();
    const runId = 704;
    const hostDir = createRunHostDir(stateDir, runId);
    const specDigest = "a".repeat(64);
    const started = "darwin:0f6a3c1e-2b4d-4e5f-8a9b-0c1d2e3f4a5b:1796724200:333";
    const record: RunHostRecord = {
      v: RUN_HOST_PROTOCOL_VERSION,
      runId,
      hostDir,
      specPath: runHostSpecPath(hostDir),
      specDigest,
      runtimeDist: join(stateDir, "dist"),
      pid: 424704,
      started,
      role: "builder",
      provider: "claude",
      model: null,
      taskRef: 1,
      taskId: "t-704",
      leaseId: "lease-704",
      branch: null,
      worktree: null,
      phase: "build",
      lastSeq: 0,
      createdAt: new Date().toISOString(),
    };

    const partialEvents = [
      { seq: 1, event: { v: 1, seq: 1, at: new Date().toISOString(), kind: "host-started", hostPid: record.pid, hostStarted: started } },
      { seq: 2, event: { v: 1, seq: 2, at: new Date().toISOString(), kind: "agent-spawned", pid: fakePid(18), group: true } },
    ];
    let eventCalls = 0;
    const acked: number[] = [];
    const mockEngine: EngineChannel = {
      async request<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<{ status: number; body: T }> {
        if (method === "POST" && path.endsWith("/launch")) return { status: 200, body: { ok: true } as T };
        if (method === "POST" && path.endsWith("/ack")) {
          const seq = (body as { seq?: number } | null)?.seq;
          if (typeof seq === "number") acked.push(seq);
          return { status: 200, body: { ok: true } as T };
        }
        if (method === "GET" && path.includes("/events")) {
          eventCalls += 1;
          const afterSeq = Number(new URL(`http://x${path}`).searchParams.get("afterSeq") ?? "0");
          return {
            status: 200,
            body: {
              runId,
              summary: {
                runId,
                lastSeq: 2,
                status: "exited",
                eventGap: { committedSeq: 2, exitLastSeq: 3 },
              },
              events: partialEvents.filter(e => e.seq > afterSeq),
            } as T,
          };
        }
        if (method === "GET" && path.endsWith("/exit")) {
          return {
            status: 200,
            body: {
              v: 1, runId, hostPid: record.pid, hostStarted: started, specDigest,
              code: 0, timedOut: false, notFound: false, stopped: false, stoppedByPlane: false,
              stdout: "done", stderr: "", sessionId: null, lastSeq: 3,
              egressCounts: null, finishedAt: new Date().toISOString(), error: null,
            } as T,
          };
        }
        return { status: 404, body: {} as T };
      },
      onEvent() { return () => {}; },
    };

    const appliedSeqs: number[] = [];
    await expect(superviseRunHost(stateDir, record, {
      engine: mockEngine,
      controlPollMs: 25,
      deadlineMs: 2_000,
      onEvent: ev => appliedSeqs.push(ev.seq),
    })).rejects.toThrow(/event gap/i);
    expect(appliedSeqs).toEqual([1, 2]);
    expect(acked).toContain(2);
    expect(eventCalls).toBeLessThanOrEqual(4);
  });

  test("Round-2 New-1: replacement engine adopts live host after prior handoff without re-handing off", async () => {
    const stateDir = scratch();
    const dbPath = join(stateDir, "orders.db");
    openStore(dbPath).close();
    const probe = sandboxAwareProbe();
    const runId = 708;
    const hostDir = createRunHostDir(stateDir, runId);
    const markerFile = join(stateDir, "checkout", "release-r2-new1.txt");
    const spawned = spawnRunHost({
      ...hostGuard(stateDir),
      v: RUN_HOST_PROTOCOL_VERSION,
      runId,
      runtimeDist: join(stateDir, "dist"),
      hostDir,
      transport: "plain",
      file: process.execPath,
      args: [
        "-e",
        `const fs = require('node:fs'); const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(markerFile)})) { clearInterval(t); process.stdout.write('ADOPTED_AFTER_HANDOFF\\n'); process.exit(0); } }, 30);`,
      ],
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
      secretEnv: [],
      owner: "s2-r2-new1-708",
      processGroup: true,
      timeoutMs: 12_000,
    }, { probe, command: builtHost });
    hosts.track({ pid: spawned.pid, started: spawned.started, hostDir }, probe);
    const record = makeRecord(stateDir, runId, hostDir, spawned);

    const engineA = await OwnEngine.start({ dbPath, stateDir, disableCheckpointer: true });
    let engineB: OwnEngine | null = null;
    try {
      const reg = await registerRunHostLaunch(engineA, runId, {
        phase: "host-launch-started",
        hostDirName: basename(hostDir),
        specDigest: spawned.specDigest,
        pid: spawned.pid,
        started: spawned.started,
      });
      expect(reg.ok).toBe(true);
      writeRunHostRecord(stateDir, record);
      const recA = await engineA.request<{ runs: Record<string, unknown>[] }>("POST", "/v1/supervise/reconcile", null, 5_000);
      expect(recA.status).toBe(200);
      expect(recA.body.runs.some(r => r["runId"] === runId && r["status"] === "alive" && r["pid"] === spawned.pid)).toBe(true);
      await atStartGate(spawned, probe);
      spawned.releaseGate();

      // Engine A hands off run 708 -> writes run_host.handed_off into SQLite.
      const ho = await engineA.request<{ handedOff: number[] }>("POST", "/v1/supervise/handoff", {}, 5_000);
      expect(ho.status).toBe(200);
      expect(ho.body.handedOff).toContain(runId);
      // Handed-off Engine A refuses new reconciles with 503.
      expect((await engineA.request("POST", "/v1/supervise/reconcile", null, 5_000)).status).toBe(503);
      await engineA.stop();

      // Replacement Engine B starts on same DB and adopts live host 708 -> must finish exited, NOT handed-off!
      engineB = await OwnEngine.start({ dbPath, stateDir, disableCheckpointer: true });
      const supPromise = superviseRunHost(stateDir, record, {
        engine: engineB,
        alreadyRegistered: true,
        resumeFromCursor: true,
        controlPollMs: 40,
        deadlineMs: 12_000,
      });
      // Confirm Engine B sees run 708 as Alive (not overwritten by Engine A's handed_off).
      const recB = await engineB.request<{ runs: Record<string, unknown>[] }>("POST", "/v1/supervise/reconcile", null, 5_000);
      expect(recB.status).toBe(200);
      expect(recB.body.runs.find(r => r["runId"] === runId)?.["status"]).toBe("alive");

      // Now let the host exit cleanly and verify Engine B's superviseRunHost resolves exited (not handed-off).
      writeFileSync(markerFile, "go\n");
      const outcome = await supPromise;
      expect(outcome.kind).toBe("exited");
      if (outcome.kind === "exited") {
        expect(outcome.exit.code).toBe(0);
        expect(outcome.exit.stdout).toContain("ADOPTED_AFTER_HANDOFF");
      }
    } finally {
      await engineA.stop().catch(() => {});
      if (engineB !== null) await engineB.stop().catch(() => {});
    }
  }, 20_000);

  test("Round-2 New-4b: real Rust engine and TS superviseRunHost agree on permanent missing final event", async () => {
    const stateDir = scratch();
    const dbPath = join(stateDir, "orders.db");
    openStore(dbPath).close();
    const runId = 709;
    const hostDir = createRunHostDir(stateDir, runId);
    const specPath = runHostSpecPath(hostDir);
    const specObj = {
      v: RUN_HOST_PROTOCOL_VERSION,
      runId,
      runtimeDist: join(stateDir, "dist"),
      hostDir,
      transport: "plain",
      file: process.execPath,
      args: ["-e", "process.exit(0)"],
      env: {},
      secretEnv: [],
      owner: "s2-r2-new4b-709",
    };
    const specRaw = JSON.stringify(specObj);
    writeFileSync(specPath, specRaw, { mode: 0o600 });
    const specDigest = createHash("sha256").update(specRaw).digest("hex");
    const started = processStart(process.pid)!;
    const record: RunHostRecord = {
      v: RUN_HOST_PROTOCOL_VERSION,
      runId,
      hostDir,
      specPath,
      specDigest,
      runtimeDist: join(stateDir, "dist"),
      pid: process.pid,
      started,
      role: "builder",
      provider: "claude",
      model: null,
      taskRef: 1,
      taskId: "t-709",
      leaseId: "lease-709",
      branch: null,
      worktree: null,
      phase: "build",
      lastSeq: 0,
      createdAt: new Date().toISOString(),
    };
    const ev1 = JSON.stringify({ v: 1, seq: 1, at: new Date().toISOString(), kind: "host-started", hostPid: process.pid, hostStarted: started });
    const ev2 = JSON.stringify({ v: 1, seq: 2, at: new Date().toISOString(), kind: "agent-spawned", pid: fakePid(19), group: true });
    // seq 3 is permanently missing while exit.json claims lastSeq: 3.
    writeFileSync(join(hostDir, "events.jsonl"), `${ev1}\n${ev2}\n`, { mode: 0o600 });
    writeFileSync(runHostExitPath(hostDir), JSON.stringify({
      v: 1, runId, hostPid: process.pid, hostStarted: started, specDigest,
      code: 0, timedOut: false, notFound: false, stopped: false, stoppedByPlane: false,
      stdout: "done", stderr: "", sessionId: null, lastSeq: 3,
      egressCounts: null, finishedAt: new Date().toISOString(), error: null,
    }), { mode: 0o600 });
    writeRunHostRecord(stateDir, record);

    const engine = await OwnEngine.start({ dbPath, stateDir, disableCheckpointer: true });
    try {
      const reg = await registerRunHostLaunch(engine, runId, {
        phase: "host-launch-started",
        hostDirName: basename(hostDir),
        specDigest,
        pid: process.pid,
        started,
      });
      expect(reg.ok).toBe(true);
      const appliedSeqs: number[] = [];
      await expect(superviseRunHost(stateDir, record, {
        engine,
        alreadyRegistered: true,
        controlPollMs: 50,
        deadlineMs: 12_000,
        onEvent: ev => appliedSeqs.push(ev.seq),
      })).rejects.toThrow(/event gap/i);
      expect(appliedSeqs).toEqual([1, 2]);
    } finally {
      await engine.stop();
    }
  }, 20_000);

  test("Round-3 Blocker 1a: startup replays crashed host agent-spawned custody events and holds claim/pointer while detached agent survives", async () => {
    const stateDir = scratch();
    const dbPath = join(stateDir, "orders.db");
    const repoDir = join(stateDir, "repo");
    const wtDir = join(stateDir, "wt-b1a");
    mkdirSync(repoDir, { recursive: true, mode: 0o700 });
    mkdirSync(wtDir, { recursive: true, mode: 0o700 });
    const store = openStore(dbPath);
    const now = new Date("2026-12-08T14:00:00.000Z");
    const probe = sandboxAwareProbe();
    let stopFlag = false;
    let survivingAgentPid: number | null = null;
    let survivingAgentStarted: string | null = null;
    try {
      register(store, { name: "w-r3-b1a", host: hostname(), capacity: 4, repos: [repoDir], now, newToken: () => "tok-r3-b1a" });
      store.createTask({ id: "T-R3-B1A", title: "Round 3 Blocker 1a" }, now);
      const taskRef = store.refFor("built-in", "T-R3-B1A").id;
      store.placeTask(taskRef, repoDir);
      const took = acquire(store, taskRef, "w-r3-b1a", { now, token: "tok-r3-b1a", newLeaseId: () => "lease-r3-b1a", ttlMs: 3_600_000 });
      expect(took.ok).toBe(true);
      store.raw().prepare("UPDATE task SET state = 'running' WHERE id = 'T-R3-B1A'").run();
      store.saveWorktree({
        path: wtDir,
        repo: repoDir,
        branch: "task/r3-b1a",
        runner: "w-r3-b1a",
        taskRef,
        createdAt: now.toISOString(),
        leasedAt: now.toISOString(),
        releasedAt: null,
        verified: false,
      });
      const runId = store.startRun({
        taskRef,
        leaseId: "lease-r3-b1a",
        runner: "w-r3-b1a",
        branch: "task/r3-b1a",
        worktree: wtDir,
        provider: "claude",
        model: "claude-sonnet-4-6",
        ...bareLegacy("build", "claude", "claude-sonnet-4-6"),
        now,
      });
      const hostDir = createRunHostDir(stateDir, runId);
      const older = outlivingHost(stateDir, wtDir);
      const launched = spawnRunHost({
        ...older.spec,
        v: RUN_HOST_PROTOCOL_VERSION,
        runId,
        runtimeDist: join(stateDir, "dist"),
        hostDir,
        transport: "plain",
        file: process.execPath,
        args: ["-e", "setTimeout(() => process.exit(0), 25_000);"],
        env: { PATH: process.env["PATH"] ?? "" },
        secretEnv: [],
        owner: `r3-b1a-${runId}`,
        processGroup: true,
        timeoutMs: 30_000,
      }, { probe, command: older.command ?? builtHost });
      hosts.track({ pid: launched.pid, started: launched.started, hostDir }, probe);
      store.recordRunProcess(runId, launched.pid, now, true);
      const record: RunHostRecord = {
        v: RUN_HOST_PROTOCOL_VERSION,
        runId,
        hostDir,
        specPath: launched.specPath,
        specDigest: launched.specDigest,
        runtimeDist: join(stateDir, "dist"),
        pid: launched.pid,
        started: launched.started,
        role: "builder",
        provider: "claude",
        model: "claude-sonnet-4-6",
        taskRef,
        taskId: "T-R3-B1A",
        leaseId: "lease-r3-b1a",
        branch: "task/r3-b1a",
        worktree: wtDir,
        phase: "build",
        lastSeq: 0,
        createdAt: now.toISOString(),
      };
      writeRunHostRecord(stateDir, record);
      bindEngineLaunch(store, record, now);
      launched.releaseGate();

      // Wait until the detached host has spawned the agent in its own process group and recorded `agent-spawned`.
      const eventsPath = join(hostDir, "events.jsonl");
      ({ pid: survivingAgentPid, started: survivingAgentStarted } = await agentSpawned(eventsPath, launched));

      // Kill ONLY the detached host process (NOT the agent's process group!) so exit.json is never written
      // while the agent survives in its own process group.
      process.kill(launched.pid, "SIGKILL");
      expect(await waitForHostExit({ pid: launched.pid, started: launched.started }, probe, 5_000)).toBe(true);
      expect(existsSync(runHostExitPath(hostDir))).toBe(false);
      // Confirm the agent process group survived the host crash.
      expect(() => process.kill(-survivingAgentPid!, 0)).not.toThrow();

      // Recovery before adoption MUST also preserve crashed hosts so recoverIncarnation/recoverDead cannot skip replay.
      expect(adoptableRunsOfRunner(store, "w-r3-b1a", probe).runIds.has(runId)).toBe(true);

      const adoption = await adoptStartupRunsForRepo(store, {
        stateDir,
        repo: repoDir,
        runner: "w-r3-b1a",
        token: "tok-r3-b1a",
        incarnation: "inc-r3-b1a-2",
        pool: join(stateDir, "pool"),
        evidenceRoot: join(stateDir, "evidence"),
        clock: () => now,
        shouldStop: () => stopFlag,
        shouldHandoff: () => false,
        hostProbe: probe,
        progress: () => {},
      });

      // Custody ledger MUST have received agent-spawned from the crashed host's events.jsonl,
      // and while the agent is still alive, the run, claim, worktree, and pointer MUST stay held.
      const rows = store.raw().prepare("SELECT pid, process_group, exited_at FROM run_process WHERE run = ? ORDER BY id").all(runId) as {
        pid: number | null; process_group: number; exited_at: string | null;
      }[];
      const agentRow = rows.find(r => r.pid === survivingAgentPid);
      expect(agentRow).toBeDefined();
      expect(agentRow?.exited_at).toBeNull();
      expect(store.getRun(runId)?.outcome).toBeNull();
      const claimRow = store.raw().prepare("SELECT released_at FROM claim WHERE lease_id = 'lease-r3-b1a'").get() as { released_at: string | null };
      expect(claimRow.released_at).toBeNull();
      expect(store.getTask("T-R3-B1A")?.state).toBe("running");
      expect(store.getWorktree(wtDir)?.releasedAt).toBeNull();
      expect(existsSync(runHostPointerPath(stateDir, runId))).toBe(true);

      // Once the surviving agent actually exits, the crashed run retires cleanly and removes its pointer.
      if (survivingAgentPid !== null && survivingAgentStarted !== null && realProcessProbe.start(survivingAgentPid) === survivingAgentStarted) {
        try { process.kill(-survivingAgentPid, "SIGKILL"); } catch { /* ignore */ }
      }
      const exitWait = Date.now() + 5_000;
      while (survivingAgentPid !== null && Date.now() < exitWait) {
        if (probeGroupExitState(survivingAgentPid, survivingAgentStarted) === "exited") {
          survivingAgentPid = null;
          break;
        }
        await new Promise(r => setTimeout(r, 25)); // guard: bound poll interval while waiting for surviving agent group ESRCH
      }
      await Promise.race([
        Promise.all(adoption.tasks),
        new Promise<never>((_, rej) => setTimeout(() => rej(Error("timed out waiting for crashed-host retirement after agent exit")), 8_000)), // guard: bound failure ceiling for crashed-host retirement wait
      ]);
      expect(store.getRun(runId)?.outcome).toBe("failed");
      expect(store.getRun(runId)?.reason).toBe("interrupted");
      const claimAfter = store.raw().prepare("SELECT released_at FROM claim WHERE lease_id = 'lease-r3-b1a'").get() as { released_at: string | null };
      expect(claimAfter.released_at).not.toBeNull();
      expect(store.getTask("T-R3-B1A")?.state).toBe("queued");
      expect(existsSync(runHostPointerPath(stateDir, runId))).toBe(false);
    } finally {
      stopFlag = true;
      if (survivingAgentPid !== null && survivingAgentStarted !== null && realProcessProbe.start(survivingAgentPid) === survivingAgentStarted) {
        try { process.kill(-survivingAgentPid, "SIGKILL"); } catch { /* ignore */ }
      }
      store.close();
    }
  }, 25_000);

  test("Round-3 Blocker 1b: startup replays crashed host agent-spawned into custody ledger before retiring even when agent already exited", async () => {
    const stateDir = scratch();
    const dbPath = join(stateDir, "orders.db");
    const repoDir = join(stateDir, "repo");
    mkdirSync(repoDir, { recursive: true, mode: 0o700 });
    const store = openStore(dbPath);
    const now = new Date("2026-12-08T14:05:00.000Z");
    const probe = sandboxAwareProbe();
    try {
      register(store, { name: "w-r3-b1b", host: hostname(), capacity: 4, repos: [repoDir], now, newToken: () => "tok-r3-b1b" });
      store.createTask({ id: "T-R3-B1B", title: "Round 3 Blocker 1b" }, now);
      const taskRef = store.refFor("built-in", "T-R3-B1B").id;
      store.placeTask(taskRef, repoDir);
      const took = acquire(store, taskRef, "w-r3-b1b", { now, token: "tok-r3-b1b", newLeaseId: () => "lease-r3-b1b", ttlMs: 3_600_000 });
      expect(took.ok).toBe(true);
      store.raw().prepare("UPDATE task SET state = 'running' WHERE id = 'T-R3-B1B'").run();
      const runId = store.startRun({
        taskRef,
        leaseId: "lease-r3-b1b",
        runner: "w-r3-b1b",
        branch: "task/r3-b1b",
        worktree: repoDir,
        provider: "claude",
        model: "claude-sonnet-4-6",
        ...bareLegacy("build", "claude", "claude-sonnet-4-6"),
        now,
      });

      // Spawn a real process for the dead host and another short-lived process for the dead agent, then kill both.
      const deadHost = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10_000);"], { detached: true, stdio: "ignore" });
      const deadAgent = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10_000);"], { detached: true, stdio: "ignore" });
      const hostPid = deadHost.pid!;
      const agentPid = deadAgent.pid!;
      const hostStarted = probe.start(hostPid)!;
      try { process.kill(-hostPid, "SIGKILL"); } catch { /* ignore */ }
      try { process.kill(-agentPid, "SIGKILL"); } catch { /* ignore */ }
      expect(await waitForHostExit({ pid: hostPid, started: hostStarted }, probe, 5_000)).toBe(true);
      const agentWait = Date.now() + 5_000;
      while (Date.now() < agentWait) {
        try { process.kill(-agentPid, 0); } catch { break; }
        await new Promise(r => setTimeout(r, 20)); // guard: bound poll interval while waiting for killed agent group ESRCH
      }

      const hostDir = createRunHostDir(stateDir, runId);
      const specPath = runHostSpecPath(hostDir);
      const specRaw = JSON.stringify({
        v: RUN_HOST_PROTOCOL_VERSION,
        runId,
        runtimeDist: join(stateDir, "dist"),
        hostDir,
        transport: "plain",
        file: process.execPath,
        args: ["-e", "process.exit(0)"],
        env: {},
        secretEnv: [],
        owner: `r3-b1b-${runId}`,
      });
      writeFileSync(specPath, specRaw, { mode: 0o600 });
      const specDigest = createHash("sha256").update(specRaw).digest("hex");
      const ev1 = JSON.stringify({ v: 1, seq: 1, at: now.toISOString(), kind: "host-started", hostPid, hostStarted });
      const ev2 = JSON.stringify({ v: 1, seq: 2, at: now.toISOString(), kind: "agent-spawned", pid: agentPid, group: true });
      writeFileSync(join(hostDir, "events.jsonl"), `${ev1}\n${ev2}\n`, { mode: 0o600 });
      writeRunHostRecord(stateDir, {
        v: RUN_HOST_PROTOCOL_VERSION,
        runId,
        hostDir,
        specPath,
        specDigest,
        runtimeDist: join(stateDir, "dist"),
        pid: hostPid,
        started: hostStarted,
        role: "builder",
        provider: "claude",
        model: "claude-sonnet-4-6",
        taskRef,
        taskId: "T-R3-B1B",
        leaseId: "lease-r3-b1b",
        branch: "task/r3-b1b",
        worktree: repoDir,
        phase: "build",
        lastSeq: 0,
        createdAt: now.toISOString(),
      });

      const adoption = await adoptStartupRunsForRepo(store, {
        stateDir,
        repo: repoDir,
        runner: "w-r3-b1b",
        token: "tok-r3-b1b",
        incarnation: "inc-r3-b1b",
        pool: join(stateDir, "pool"),
        evidenceRoot: join(stateDir, "evidence"),
        clock: () => now,
        shouldStop: () => false,
        shouldHandoff: () => false,
        hostProbe: probe,
        progress: () => {},
      });
      expect(adoption.carried.retired).toBe(1);
      const rows = store.raw().prepare("SELECT pid, exited_at FROM run_process WHERE run = ? ORDER BY id").all(runId) as {
        pid: number | null; exited_at: string | null;
      }[];
      const agentRow = rows.find(r => r.pid === agentPid);
      expect(agentRow).toBeDefined();
      expect(agentRow?.exited_at).not.toBeNull();
      expect(store.getRun(runId)?.outcome).toBe("failed");
      expect(store.getTask("T-R3-B1B")?.state).toBe("queued");
      expect(existsSync(runHostPointerPath(stateDir, runId))).toBe(false);
    } finally {
      store.close();
    }
  }, 20_000);

  test("Round-3 Blocker 2: unsupported-version summary or unconfirmed crash never returns crashed or removes pointer for a live PID", async () => {
    const stateDir = scratch();
    const dbPath = join(stateDir, "orders.db");
    const repoDir = join(stateDir, "repo");
    const home = join(stateDir, "home");
    mkdirSync(repoDir, { recursive: true, mode: 0o700 });
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const store = openStore(dbPath);
    const now = new Date("2026-12-08T14:10:00.000Z");
    const livePid = process.pid;
    const liveStarted = processStart(livePid)!;
    expect(liveStarted).not.toBeNull();
    try {
      register(store, { name: "w-r3-b2", host: hostname(), capacity: 4, repos: [repoDir], now, newToken: () => "tok-r3-b2" });
      store.createTask({ id: "T-R3-B2", title: "Round 3 Blocker 2" }, now);
      const taskRef = store.refFor("built-in", "T-R3-B2").id;
      store.placeTask(taskRef, repoDir);
      const took = acquire(store, taskRef, "w-r3-b2", { now, token: "tok-r3-b2", newLeaseId: () => "lease-r3-b2", ttlMs: 3_600_000 });
      expect(took.ok).toBe(true);
      const runId = store.startRun({
        taskRef,
        leaseId: "lease-r3-b2",
        runner: "w-r3-b2",
        branch: "task/r3-b2",
        worktree: repoDir,
        provider: "claude",
        model: "claude-sonnet-4-6",
        ...bareLegacy("build", "claude", "claude-sonnet-4-6"),
        now,
      });
      const hostDir = createRunHostDir(stateDir, runId);
      const specPath = runHostSpecPath(hostDir);
      const specRaw = JSON.stringify({
        v: RUN_HOST_PROTOCOL_VERSION,
        runId,
        runtimeDist: join(stateDir, "dist"),
        hostDir,
        transport: "plain",
        file: process.execPath,
        args: ["-e", "process.exit(0)"],
        env: {},
        secretEnv: [],
        owner: `r3-b2-${runId}`,
      });
      writeFileSync(specPath, specRaw, { mode: 0o600 });
      const specDigest = createHash("sha256").update(specRaw).digest("hex");
      const record: RunHostRecord = {
        v: RUN_HOST_PROTOCOL_VERSION,
        runId,
        hostDir,
        specPath,
        specDigest,
        runtimeDist: join(stateDir, "dist"),
        pid: livePid,
        started: liveStarted,
        role: "builder",
        provider: "claude",
        model: "claude-sonnet-4-6",
        taskRef,
        taskId: "T-R3-B2",
        leaseId: "lease-r3-b2",
        branch: "task/r3-b2",
        worktree: repoDir,
        phase: "build",
        lastSeq: 0,
        createdAt: now.toISOString(),
      };
      writeRunHostRecord(stateDir, record);
      bindEngineLaunch(store, record, now);

      const mockUnsupportedEngine: EngineChannel = {
        async request<T = unknown>(method: string, path: string): Promise<{ status: number; body: T }> {
          if (method === "POST" && path.endsWith("/launch")) return { status: 200, body: { ok: true } as T };
          if (method === "GET" && path.includes("/events")) {
            return {
              status: 200,
              body: {
                runId,
                appliedSeq: 0,
                ingestedSeq: 0,
                summary: {
                  runId,
                  pid: livePid,
                  lastSeq: 0,
                  appliedSeq: 0,
                  status: "unsupported-version",
                  hostGone: false,
                  detail: "Unsupported run-host protocol version 2; runtime speaks v1.",
                },
                events: [],
              } as T,
            };
          }
          return { status: 200, body: { ok: true } as T };
        },
        onEvent() { return () => {}; },
      };

      // 1. Direct consumer probe: unsupported-version with a live PID MUST reject, NEVER return { kind: "crashed" }.
      await expect(superviseRunHost(stateDir, record, {
        engine: mockUnsupportedEngine,
        controlPollMs: 25,
        deadlineMs: 2_000,
      })).rejects.toThrow(/unsupported/i);

      // 2. Adopting caller (invokeAgent with adoptHost) MUST fail closed and NEVER remove run-<id>.json.
      setActiveEngineClient(mockUnsupportedEngine);
      try {
        await expect(invokeAgent(
          store,
          runId,
          { provider: "claude", model: "claude-sonnet-4-6" },
          {
            brief: "adopt test",
            phase: "build",
            maxTurns: 2,
            permissionMode: "auto",
            skipPermissions: false,
            resumeSession: null,
          },
          {
            keyHome: home,
            clock: () => now,
            adoptHost: { record, context: null },
          },
        )).rejects.toThrow(/unsupported/i);
      } finally {
        setActiveEngineClient(null);
      }
      expect(existsSync(runHostPointerPath(stateDir, runId))).toBe(true);

      // 3. Even a claimed `crashed` summary MUST require confirmed host death (live PID rejects instead of false crash).
      const mockFalseCrashEngine: EngineChannel = {
        async request<T = unknown>(method: string, path: string): Promise<{ status: number; body: T }> {
          if (method === "POST" && path.endsWith("/launch")) return { status: 200, body: { ok: true } as T };
          if (method === "GET" && path.includes("/events")) {
            return {
              status: 200,
              body: {
                runId,
                appliedSeq: 0,
                ingestedSeq: 0,
                summary: {
                  runId,
                  pid: livePid,
                  lastSeq: 0,
                  appliedSeq: 0,
                  status: "crashed",
                  detail: "spurious crash report for live PID",
                },
                events: [],
              } as T,
            };
          }
          return { status: 200, body: { ok: true } as T };
        },
        onEvent() { return () => {}; },
      };
      await expect(superviseRunHost(stateDir, record, {
        engine: mockFalseCrashEngine,
        controlPollMs: 25,
        deadlineMs: 2_000,
      })).rejects.toThrow(/not confirmed/i);
    } finally {
      store.close();
    }
  }, 15_000);

  test("Round-4 Blocker 1: crash custody replay timeout renews claim against reap and schedules background retry until custody replays and retires", async () => {
    const stateDir = scratch();
    const dbPath = join(stateDir, "orders.db");
    const repoDir = join(stateDir, "repo");
    const wtDir = join(stateDir, "wt-r4-b1");
    mkdirSync(repoDir, { recursive: true, mode: 0o700 });
    mkdirSync(wtDir, { recursive: true, mode: 0o700 });
    const store = openStore(dbPath);
    const t0 = new Date("2026-12-08T14:00:00.000Z");
    const now = new Date("2026-12-08T14:05:00.000Z");
    const probe = sandboxAwareProbe();
    let stopFlag = false;
    let survivingAgentPid: number | null = null;
    let survivingAgentStarted: string | null = null;
    try {
      register(store, { name: "w-r4-b1", host: hostname(), capacity: 4, repos: [repoDir], now: t0, newToken: () => "tok-r4-b1" });
      store.createTask({ id: "T-R4-B1", title: "Round 4 Blocker 1" }, t0);
      const taskRef = store.refFor("built-in", "T-R4-B1").id;
      store.placeTask(taskRef, repoDir);
      // Acquire a lease that is ALREADY expired by `now` (t0 + 5m) so any failure to renew lets reap() release it immediately.
      const took = acquire(store, taskRef, "w-r4-b1", { now: t0, token: "tok-r4-b1", newLeaseId: () => "lease-r4-b1", ttlMs: 1_000 });
      expect(took.ok).toBe(true);
      store.raw().prepare("UPDATE task SET state = 'running' WHERE id = 'T-R4-B1'").run();
      store.saveWorktree({
        path: wtDir,
        repo: repoDir,
        branch: "task/r4-b1",
        runner: "w-r4-b1",
        taskRef,
        createdAt: t0.toISOString(),
        leasedAt: t0.toISOString(),
        releasedAt: null,
        verified: false,
      });
      const runId = store.startRun({
        taskRef,
        leaseId: "lease-r4-b1",
        runner: "w-r4-b1",
        branch: "task/r4-b1",
        worktree: wtDir,
        provider: "claude",
        model: "claude-sonnet-4-6",
        ...bareLegacy("build", "claude", "claude-sonnet-4-6"),
        now: t0,
      });
      const hostDir = createRunHostDir(stateDir, runId);
      const older = outlivingHost(stateDir, wtDir);
      const launched = spawnRunHost({
        ...older.spec,
        v: RUN_HOST_PROTOCOL_VERSION,
        runId,
        runtimeDist: join(stateDir, "dist"),
        hostDir,
        transport: "plain",
        file: process.execPath,
        args: ["-e", "setTimeout(() => process.exit(0), 30_000);"],
        env: { PATH: process.env["PATH"] ?? "" },
        secretEnv: [],
        owner: `r4-b1-${runId}`,
        processGroup: true,
        timeoutMs: 35_000,
      }, { probe, command: older.command ?? builtHost });
      hosts.track({ pid: launched.pid, started: launched.started, hostDir }, probe);
      store.recordRunProcess(runId, launched.pid, t0, true);
      const record: RunHostRecord = {
        v: RUN_HOST_PROTOCOL_VERSION,
        runId,
        hostDir,
        specPath: launched.specPath,
        specDigest: launched.specDigest,
        runtimeDist: join(stateDir, "dist"),
        pid: launched.pid,
        started: launched.started,
        role: "builder",
        provider: "claude",
        model: "claude-sonnet-4-6",
        taskRef,
        taskId: "T-R4-B1",
        leaseId: "lease-r4-b1",
        branch: "task/r4-b1",
        worktree: wtDir,
        phase: "build",
        lastSeq: 0,
        createdAt: t0.toISOString(),
      };
      writeRunHostRecord(stateDir, record);
      bindEngineLaunch(store, record, t0);
      launched.releaseGate();

      const eventsPath = join(hostDir, "events.jsonl");
      ({ pid: survivingAgentPid, started: survivingAgentStarted } = await agentSpawned(eventsPath, launched));

      // Kill ONLY the detached host process so exit.json is never written while the agent survives.
      process.kill(launched.pid, "SIGKILL");
      expect(await waitForHostExit({ pid: launched.pid, started: launched.started }, probe, 5_000)).toBe(true);
      expect(existsSync(runHostExitPath(hostDir))).toBe(false);
      expect(() => process.kill(-survivingAgentPid!, 0)).not.toThrow();

      // Inject a replay timeout on the first supervision attempt (10s default deadline), then serve the real events on retry.
      let allowReplay = false;
      const parsedEvents = readFileSync(eventsPath, "utf8")
        .split("\n")
        .filter(l => l.trim().length > 0)
        .map(line => JSON.parse(line) as { seq: number });
      const maxSeq = parsedEvents.reduce((m, e) => Math.max(m, e.seq), 0);
      const mockEngine: EngineChannel = {
        async request<T = unknown>(method: string, path: string): Promise<{ status: number; body: T }> {
          if (method === "POST" && path.endsWith("/launch")) return { status: 200, body: { ok: true } as T };
          if (method === "GET" && path.includes("/events")) {
            if (!allowReplay) {
              return await new Promise<{ status: number; body: T }>(() => { /* intentionally stalls past the 10s replay deadline */ });
            }
            return {
              status: 200,
              body: {
                runId,
                appliedSeq: 0,
                ingestedSeq: maxSeq,
                summary: {
                  runId,
                  pid: launched.pid,
                  started: launched.started,
                  specDigest: launched.specDigest,
                  lastSeq: maxSeq,
                  appliedSeq: 0,
                  status: "crashed",
                  detail: `Run host ${launched.pid} exited without exit.json.`,
                },
                events: parsedEvents.map(ev => ({ seq: ev.seq, event: ev })),
              } as T,
            };
          }
          return { status: 200, body: { ok: true } as T };
        },
        onEvent() { return () => {}; },
      };

      setActiveEngineClient(mockEngine);
      try {
        const adoption = await adoptStartupRunsForRepo(store, {
          stateDir,
          repo: repoDir,
          runner: "w-r4-b1",
          token: "tok-r4-b1",
          incarnation: "inc-r4-b1-2",
          pool: join(stateDir, "pool"),
          evidenceRoot: join(stateDir, "evidence"),
          clock: () => now,
          shouldStop: () => stopFlag,
          shouldHandoff: () => false,
          hostProbe: probe,
          progress: () => {},
        });

        // After replay timeout, startup MUST have scheduled a recovery task AND renewed the claim so reap() cannot release it.
        expect(adoption.tasks.length).toBeGreaterThan(0);
        const claimAfterTimeout = store.raw().prepare(
          "SELECT released_at, expires_at, heartbeat_at, incarnation FROM claim WHERE lease_id = 'lease-r4-b1'",
        ).get() as { released_at: string | null; expires_at: string; heartbeat_at: string; incarnation: string | null };
        expect(claimAfterTimeout.released_at).toBeNull();
        expect(claimAfterTimeout.expires_at > now.toISOString()).toBe(true);
        expect(claimAfterTimeout.heartbeat_at).toBe(now.toISOString());
        expect(claimAfterTimeout.incarnation).toBe("inc-r4-b1-2");
        expect(reap(store, now)).toEqual([]);
        expect(existsSync(runHostPointerPath(stateDir, runId))).toBe(true);

        // Once the engine becomes reachable, the scheduled retry replays agent-spawned, holds while the agent lives, and retires after exit.
        sealMockEngineTerminal(store, record, "run_host.crashed", maxSeq, now);
        allowReplay = true;
        const replayWait = Date.now() + 8_000;
        let agentRecorded = false;
        while (Date.now() < replayWait) {
          const rows = store.raw().prepare("SELECT pid, exited_at FROM run_process WHERE run = ?").all(runId) as { pid: number | null; exited_at: string | null }[];
          if (rows.some(r => r.pid === survivingAgentPid && r.exited_at === null)) {
            agentRecorded = true;
            break;
          }
          await new Promise(r => setTimeout(r, 50)); // guard: bound poll interval waiting for scheduled crash replay retry
        }
        expect(agentRecorded).toBe(true);
        expect(store.getRun(runId)?.outcome).toBeNull();
        expect((store.raw().prepare("SELECT released_at FROM claim WHERE lease_id = 'lease-r4-b1'").get() as { released_at: string | null }).released_at).toBeNull();
        expect(existsSync(runHostPointerPath(stateDir, runId))).toBe(true);

        // Kill the surviving agent group; the held watcher retires the crashed run and removes the pointer.
        if (survivingAgentPid !== null && survivingAgentStarted !== null && realProcessProbe.start(survivingAgentPid) === survivingAgentStarted) {
          try { process.kill(-survivingAgentPid, "SIGKILL"); } catch { /* ignore */ }
        }
        const exitWait = Date.now() + 5_000;
        while (survivingAgentPid !== null && Date.now() < exitWait) {
          try { process.kill(-survivingAgentPid, 0); } catch { survivingAgentPid = null; break; }
          if (survivingAgentStarted !== null) {
            const cur = realProcessProbe.start(survivingAgentPid);
            if (cur !== null && cur !== survivingAgentStarted) { survivingAgentPid = null; break; }
          }
          await new Promise(r => setTimeout(r, 25)); // guard: bound poll interval waiting for surviving agent group ESRCH
        }
        await Promise.race([
          Promise.all(adoption.tasks),
          new Promise<never>((_, rej) => setTimeout(() => rej(Error("timed out waiting for crash replay retry task to finish")), 8_000)), // guard: bound ceiling for crash replay retry task
        ]);
        expect(store.getRun(runId)?.outcome).toBe("failed");
        expect(store.getRun(runId)?.reason).toBe("interrupted");
        expect((store.raw().prepare("SELECT released_at FROM claim WHERE lease_id = 'lease-r4-b1'").get() as { released_at: string | null }).released_at).not.toBeNull();
        expect(store.getTask("T-R4-B1")?.state).toBe("queued");
        expect(existsSync(runHostPointerPath(stateDir, runId))).toBe(false);
      } finally {
        setActiveEngineClient(null);
      }
    } finally {
      stopFlag = true;
      if (survivingAgentPid !== null && survivingAgentStarted !== null && realProcessProbe.start(survivingAgentPid) === survivingAgentStarted) {
        try { process.kill(-survivingAgentPid, "SIGKILL"); } catch { /* ignore */ }
      }
      store.close();
    }
  }, 35_000);

  test("Round-4 Additional Blocker: adopted host crashing while its agent survives keeps claim, worktree, and pointer held until custody proves agent gone", async () => {
    const stateDir = scratch();
    const dbPath = join(stateDir, "orders.db");
    const repoDir = join(stateDir, "repo");
    const wtDir = join(stateDir, "wt-r4-new");
    const evidenceDir = join(stateDir, "evidence");
    mkdirSync(repoDir, { recursive: true, mode: 0o700 });
    mkdirSync(wtDir, { recursive: true, mode: 0o700 });
    mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
    const store = allowWhereUnfenced(openStore(dbPath));
    let now = new Date("2026-12-08T14:20:00.000Z");
    const probe = sandboxAwareProbe();
    let stopFlag = false;
    let survivingAgentPid: number | null = null;
    let survivingAgentStarted: string | null = null;
    try {
      store.setPhaseConfig("installation", "build", "claude", "claude-sonnet-4-6", "test", new Date("2026-12-08T12:00:00.000Z"));
      store.setPhaseConfig("installation", "plan", "claude", "claude-sonnet-4-6", "test", new Date("2026-12-08T12:00:00.000Z"));
      store.setPhaseConfig("installation", "review", "claude", "claude-sonnet-4-6", "test", new Date("2026-12-08T12:00:00.000Z"));
      const added = addApprover(store, "alex", now);
      if (!added.ok) throw Error("bootstrap approver failed");
      register(store, { name: "w-r4-new", host: hostname(), capacity: 4, repos: [repoDir], now, newToken: () => "tok-r4-new" });
      store.createTask({ id: "T-R4-NEW", title: "Round 4 Additional Blocker" }, now);
      const taskRef = store.refFor("built-in", "T-R4-NEW").id;
      store.placeTask(taskRef, repoDir);
      propose(store, { taskId: "T-R4-NEW", goal: "hold claim when adopted host crashes with surviving agent", now });
      approve(store, "T-R4-NEW", "alex", now, store.getScope("T-R4-NEW")!.digest, added.token);
      const took = acquire(store, taskRef, "w-r4-new", { now, token: "tok-r4-new", newLeaseId: () => "lease-r4-new", ttlMs: 300_000 });
      expect(took.ok).toBe(true);
      store.raw().prepare("UPDATE task SET state = 'running' WHERE id = 'T-R4-NEW'").run();
      store.saveWorktree({
        path: wtDir,
        repo: repoDir,
        branch: "task/r4-new",
        runner: "w-r4-new",
        taskRef,
        createdAt: now.toISOString(),
        leasedAt: now.toISOString(),
        releasedAt: null,
        verified: true,
      });
      const auth = store.routeAuthorityFor(taskRef, "builder", { provider: "claude", model: "claude-sonnet-4-6" });
      if (auth === null || !auth.ok) throw Error("missing route authority");
      const runId = store.startRun({
        taskRef,
        leaseId: "lease-r4-new",
        runner: "w-r4-new",
        branch: "task/r4-new",
        worktree: wtDir,
        provider: "claude",
        model: "claude-sonnet-4-6",
        route: auth.stamp,
        now,
      });

      const hostDir = createRunHostDir(stateDir, runId);
      const older = outlivingHost(stateDir, wtDir);
      const launched = spawnRunHost({
        ...older.spec,
        v: RUN_HOST_PROTOCOL_VERSION,
        runId,
        runtimeDist: join(stateDir, "dist"),
        hostDir,
        transport: "plain",
        file: process.execPath,
        args: ["-e", "setTimeout(() => process.exit(0), 30_000);"],
        env: { PATH: process.env["PATH"] ?? "" },
        secretEnv: [],
        owner: `r4-new-${runId}`,
        processGroup: true,
        timeoutMs: 35_000,
      }, { probe, command: older.command ?? builtHost });
      hosts.track({ pid: launched.pid, started: launched.started, hostDir }, probe);
      store.recordRunProcess(runId, launched.pid, now, true);
      const record: RunHostRecord = {
        v: RUN_HOST_PROTOCOL_VERSION,
        runId,
        hostDir,
        specPath: launched.specPath,
        specDigest: launched.specDigest,
        runtimeDist: join(stateDir, "dist"),
        pid: launched.pid,
        started: launched.started,
        role: "builder",
        provider: "claude",
        model: "claude-sonnet-4-6",
        taskRef,
        taskId: "T-R4-NEW",
        leaseId: "lease-r4-new",
        branch: "task/r4-new",
        worktree: wtDir,
        phase: "build",
        lastSeq: 0,
        createdAt: now.toISOString(),
      };
      writeRunHostRecord(stateDir, record);
      bindEngineLaunch(store, record, now);
      launched.releaseGate();

      // Wait until the live host spawns its detached agent and emits `agent-spawned` (host is STILL ALIVE at adoption!).
      const eventsPath = join(hostDir, "events.jsonl");
      ({ pid: survivingAgentPid, started: survivingAgentStarted } = await agentSpawned(eventsPath, launched));

      // Stub git so build() passes checkout/branch checks without needing an external git repo.
      const gitStub: Runner = async (_file, args) => {
        if (args.includes("rev-parse") && args.includes("--abbrev-ref")) return { code: 0, stdout: "task/r4-new\n", stderr: "", timedOut: false, notFound: false };
        if (args.includes("rev-parse") && args.includes("HEAD")) return { code: 0, stdout: "0123456789abcdef0123456789abcdef01234567\n", stderr: "", timedOut: false, notFound: false };
        if (args.includes("symbolic-ref")) {
          return args.includes("refs/remotes/origin/HEAD")
            ? { code: 1, stdout: "", stderr: "", timedOut: false, notFound: false }
            : { code: 0, stdout: "main\n", stderr: "", timedOut: false, notFound: false };
        }
        return { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };
      };

      const engine = await OwnEngine.start({ dbPath, stateDir, disableCheckpointer: true });
      setActiveEngineClient(engine);
      try {
        // Adopt the LIVE host through the real adopted-builder path (`adoptStartupRunsForRepo` -> `build` -> `invokeAgent`).
        const adoption = await adoptStartupRunsForRepo(store, {
          stateDir,
          repo: repoDir,
          runner: "w-r4-new",
          token: "tok-r4-new",
          incarnation: "inc-r4-new-2",
          pool: join(stateDir, "pool"),
          evidenceRoot: evidenceDir,
          clock: () => now,
          shouldStop: () => stopFlag,
          shouldHandoff: () => false,
          gitRunner: gitStub,
          hostProbe: probe,
          progress: () => {},
        });
        expect(adoption.carried.adopted).toBe(1);
        expect(adoption.tasks.length).toBe(1);

        // Wait until the adopted supervision has recorded the agent witness into run_process (proving invokeAgent is actively tailing).
        const adoptWait = Date.now() + 8_000;
        let adoptedWitnessed = false;
        while (Date.now() < adoptWait) {
          const rows = store.raw().prepare("SELECT pid, exited_at FROM run_process WHERE run = ?").all(runId) as { pid: number | null; exited_at: string | null }[];
          if (rows.some(r => r.pid === survivingAgentPid && r.exited_at === null)) {
            adoptedWitnessed = true;
            break;
          }
          await new Promise(r => setTimeout(r, 25)); // guard: bound poll interval waiting for adopted supervision to ingest agent-spawned
        }
        expect(adoptedWitnessed).toBe(true);

        // Now crash ONLY the adopted host process while its agent survives!
        process.kill(launched.pid, "SIGKILL");
        expect(await waitForHostExit({ pid: launched.pid, started: launched.started }, probe, 5_000)).toBe(true);
        expect(existsSync(runHostExitPath(hostDir))).toBe(false);
        expect(() => process.kill(-survivingAgentPid!, 0)).not.toThrow();

        // Wait until the host's own witness is recorded exited (proving supervision noticed the host crash),
        // and verify settleTask STILL does not finish or release the claim while the surviving agent runs.
        let settledEarly = false;
        const settleTask = Promise.all(adoption.tasks).then(() => { settledEarly = true; });
        const crashObserveDeadline = Date.now() + 8_000;
        while (Date.now() < crashObserveDeadline) {
          const hostRow = store.raw().prepare("SELECT exited_at FROM run_process WHERE run = ? AND pid = ?").get(runId, launched.pid) as { exited_at: string | null } | undefined;
          if (hostRow?.exited_at !== null) break;
          if (settledEarly) break;
          await new Promise(r => setTimeout(r, 50)); // guard: bound poll interval waiting for host exit witness observation
        }
        // Advance clock past initial lease TTL to also verify lease renewal keeps reap() from releasing it.
        await new Promise(r => setTimeout(r, 600)); // guard: bound settle window to detect premature failure/claim release while agent survives
        expect(settledEarly).toBe(false);
        const claimWhileAlive = store.raw().prepare("SELECT released_at, expires_at FROM claim WHERE lease_id = 'lease-r4-new'").get() as { released_at: string | null; expires_at: string };
        expect(claimWhileAlive.released_at).toBeNull();
        expect(store.getRun(runId)?.outcome).toBeNull();
        expect(store.getWorktree(wtDir)?.releasedAt).toBeNull();
        expect(existsSync(runHostPointerPath(stateDir, runId))).toBe(true);

        // Advance logical clock past the initial 5m lease and verify the crash-custody wait renews the claim against reap().
        now = new Date(now.getTime() + 6 * 60_000);
        const renewWait = Date.now() + 2_000;
        while (Date.now() < renewWait) {
          const c = store.raw().prepare("SELECT expires_at FROM claim WHERE lease_id = 'lease-r4-new'").get() as { expires_at: string };
          if (c.expires_at > now.toISOString()) break;
          await new Promise(r => setTimeout(r, 50)); // guard: bound poll interval waiting for lease renewal during post-adoption crash wait
        }
        expect(reap(store, now)).toEqual([]);
        expect((store.raw().prepare("SELECT released_at FROM claim WHERE lease_id = 'lease-r4-new'").get() as { released_at: string | null }).released_at).toBeNull();

        // Once the surviving agent actually exits, custody proves it gone and the adopted builder settles and removes the pointer.
        if (survivingAgentPid !== null && survivingAgentStarted !== null && realProcessProbe.start(survivingAgentPid) === survivingAgentStarted) {
          try { process.kill(-survivingAgentPid, "SIGKILL"); } catch { /* ignore */ }
        }
        const agentExitWait = Date.now() + 5_000;
        while (survivingAgentPid !== null && Date.now() < agentExitWait) {
          try { process.kill(-survivingAgentPid, 0); } catch { survivingAgentPid = null; break; }
          if (survivingAgentStarted !== null) {
            const cur = realProcessProbe.start(survivingAgentPid);
            if (cur !== null && cur !== survivingAgentStarted) { survivingAgentPid = null; break; }
          }
          await new Promise(r => setTimeout(r, 25)); // guard: bound poll interval waiting for surviving agent ESRCH
        }
        await Promise.race([
          settleTask,
          new Promise<never>((_, rej) => setTimeout(() => rej(Error("timed out waiting for adopted build to settle after surviving agent exited")), 8_000)), // guard: bound ceiling for adopted build settlement
        ]);
        expect(settledEarly).toBe(true);
        expect(store.getRun(runId)?.outcome).toBe("failed");
        expect((store.raw().prepare("SELECT released_at FROM claim WHERE lease_id = 'lease-r4-new'").get() as { released_at: string | null }).released_at).not.toBeNull();
        expect(existsSync(runHostPointerPath(stateDir, runId))).toBe(false);
      } finally {
        setActiveEngineClient(null);
        await engine.stop();
      }
    } finally {
      stopFlag = true;
      if (survivingAgentPid !== null && survivingAgentStarted !== null && realProcessProbe.start(survivingAgentPid) === survivingAgentStarted) {
        try { process.kill(-survivingAgentPid, "SIGKILL"); } catch { /* ignore */ }
      }
      store.close();
    }
  }, 35_000);

  test("Round-4 Additional Blocker (shutdown): worker stop while holding a post-adoption crashed host preserves claim, worktree, and pointer", async () => {
    const stateDir = scratch();
    const dbPath = join(stateDir, "orders.db");
    const repoDir = join(stateDir, "repo");
    const wtDir = join(stateDir, "wt-r4-new-stop");
    const evidenceDir = join(stateDir, "evidence");
    mkdirSync(repoDir, { recursive: true, mode: 0o700 });
    mkdirSync(wtDir, { recursive: true, mode: 0o700 });
    mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
    const store = allowWhereUnfenced(openStore(dbPath));
    const now = new Date("2026-12-08T14:25:00.000Z");
    const probe = sandboxAwareProbe();
    let stopFlag = false;
    let survivingAgentPid: number | null = null;
    let survivingAgentStarted: string | null = null;
    try {
      store.setPhaseConfig("installation", "build", "claude", "claude-sonnet-4-6", "test", new Date("2026-12-08T12:00:00.000Z"));
      store.setPhaseConfig("installation", "plan", "claude", "claude-sonnet-4-6", "test", new Date("2026-12-08T12:00:00.000Z"));
      store.setPhaseConfig("installation", "review", "claude", "claude-sonnet-4-6", "test", new Date("2026-12-08T12:00:00.000Z"));
      const added = addApprover(store, "alex", now);
      if (!added.ok) throw Error("bootstrap approver failed");
      register(store, { name: "w-r4-stop", host: hostname(), capacity: 4, repos: [repoDir], now, newToken: () => "tok-r4-stop" });
      store.createTask({ id: "T-R4-STOP", title: "Round 4 Additional Blocker Shutdown" }, now);
      const taskRef = store.refFor("built-in", "T-R4-STOP").id;
      store.placeTask(taskRef, repoDir);
      propose(store, { taskId: "T-R4-STOP", goal: "preserve claim on stop while surviving agent runs", now });
      approve(store, "T-R4-STOP", "alex", now, store.getScope("T-R4-STOP")!.digest, added.token);
      const took = acquire(store, taskRef, "w-r4-stop", { now, token: "tok-r4-stop", newLeaseId: () => "lease-r4-stop", ttlMs: 300_000 });
      expect(took.ok).toBe(true);
      store.raw().prepare("UPDATE task SET state = 'running' WHERE id = 'T-R4-STOP'").run();
      store.saveWorktree({
        path: wtDir,
        repo: repoDir,
        branch: "task/r4-stop",
        runner: "w-r4-stop",
        taskRef,
        createdAt: now.toISOString(),
        leasedAt: now.toISOString(),
        releasedAt: null,
        verified: true,
      });
      const auth = store.routeAuthorityFor(taskRef, "builder", { provider: "claude", model: "claude-sonnet-4-6" });
      if (auth === null || !auth.ok) throw Error("missing route authority");
      const runId = store.startRun({
        taskRef,
        leaseId: "lease-r4-stop",
        runner: "w-r4-stop",
        branch: "task/r4-stop",
        worktree: wtDir,
        provider: "claude",
        model: "claude-sonnet-4-6",
        route: auth.stamp,
        now,
      });

      const hostDir = createRunHostDir(stateDir, runId);
      const older = outlivingHost(stateDir, wtDir);
      const launched = spawnRunHost({
        ...older.spec,
        v: RUN_HOST_PROTOCOL_VERSION,
        runId,
        runtimeDist: join(stateDir, "dist"),
        hostDir,
        transport: "plain",
        file: process.execPath,
        args: ["-e", "setTimeout(() => process.exit(0), 30_000);"],
        env: { PATH: process.env["PATH"] ?? "" },
        secretEnv: [],
        owner: `r4-stop-${runId}`,
        processGroup: true,
        timeoutMs: 35_000,
      }, { probe, command: older.command ?? builtHost });
      hosts.track({ pid: launched.pid, started: launched.started, hostDir }, probe);
      store.recordRunProcess(runId, launched.pid, now, true);
      writeRunHostRecord(stateDir, {
        v: RUN_HOST_PROTOCOL_VERSION,
        runId,
        hostDir,
        specPath: launched.specPath,
        specDigest: launched.specDigest,
        runtimeDist: join(stateDir, "dist"),
        pid: launched.pid,
        started: launched.started,
        role: "builder",
        provider: "claude",
        model: "claude-sonnet-4-6",
        taskRef,
        taskId: "T-R4-STOP",
        leaseId: "lease-r4-stop",
        branch: "task/r4-stop",
        worktree: wtDir,
        phase: "build",
        lastSeq: 0,
        createdAt: now.toISOString(),
      });
      bindEngineLaunch(store, { runId, pid: launched.pid, started: launched.started, specDigest: launched.specDigest, hostDir }, now);
      launched.releaseGate();

      const eventsPath = join(hostDir, "events.jsonl");
      ({ pid: survivingAgentPid, started: survivingAgentStarted } = await agentSpawned(eventsPath, launched));

      const gitStub: Runner = async (_file, args) => {
        if (args.includes("rev-parse") && args.includes("--abbrev-ref")) return { code: 0, stdout: "task/r4-stop\n", stderr: "", timedOut: false, notFound: false };
        if (args.includes("rev-parse") && args.includes("HEAD")) return { code: 0, stdout: "0123456789abcdef0123456789abcdef01234567\n", stderr: "", timedOut: false, notFound: false };
        if (args.includes("symbolic-ref")) {
          return args.includes("refs/remotes/origin/HEAD")
            ? { code: 1, stdout: "", stderr: "", timedOut: false, notFound: false }
            : { code: 0, stdout: "main\n", stderr: "", timedOut: false, notFound: false };
        }
        return { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };
      };

      const engine = await OwnEngine.start({ dbPath, stateDir, disableCheckpointer: true });
      setActiveEngineClient(engine);
      try {
        const adoption = await adoptStartupRunsForRepo(store, {
          stateDir,
          repo: repoDir,
          runner: "w-r4-stop",
          token: "tok-r4-stop",
          incarnation: "inc-r4-stop-2",
          pool: join(stateDir, "pool"),
          evidenceRoot: evidenceDir,
          clock: () => now,
          shouldStop: () => stopFlag,
          shouldHandoff: () => false,
          gitRunner: gitStub,
          hostProbe: probe,
          progress: () => {},
        });
        const adoptWait = Date.now() + 8_000;
        while (Date.now() < adoptWait) {
          const rows = store.raw().prepare("SELECT pid, exited_at FROM run_process WHERE run = ?").all(runId) as { pid: number | null; exited_at: string | null }[];
          if (rows.some(r => r.pid === survivingAgentPid && r.exited_at === null)) break;
          await new Promise(r => setTimeout(r, 25)); // guard: bound poll interval waiting for adopted agent witness
        }
        process.kill(launched.pid, "SIGKILL");
        expect(await waitForHostExit({ pid: launched.pid, started: launched.started }, probe, 5_000)).toBe(true);
        const crashObs = Date.now() + 8_000;
        while (Date.now() < crashObs) {
          const hostRow = store.raw().prepare("SELECT exited_at FROM run_process WHERE run = ? AND pid = ?").get(runId, launched.pid) as { exited_at: string | null } | undefined;
          if (hostRow?.exited_at !== null) break;
          await new Promise(r => setTimeout(r, 50)); // guard: bound poll interval waiting for host exit witness
        }

        // Request worker stop while the agent STILL survives: task must exit cleanly via RunHostHandedOff
        // WITHOUT releasing the claim, worktree, run, or pointer.
        stopFlag = true;
        await Promise.race([
          Promise.all(adoption.tasks),
          new Promise<never>((_, rej) => setTimeout(() => rej(Error("timed out waiting for shutdown exit during crashed-host hold")), 5_000)), // guard: bound ceiling for shutdown exit
        ]);
        expect((store.raw().prepare("SELECT released_at FROM claim WHERE lease_id = 'lease-r4-stop'").get() as { released_at: string | null }).released_at).toBeNull();
        expect(store.getRun(runId)?.outcome).toBeNull();
        expect(store.getWorktree(wtDir)?.releasedAt).toBeNull();
        expect(existsSync(runHostPointerPath(stateDir, runId))).toBe(true);
      } finally {
        setActiveEngineClient(null);
        await engine.stop();
      }
    } finally {
      stopFlag = true;
      if (survivingAgentPid !== null && survivingAgentStarted !== null && realProcessProbe.start(survivingAgentPid) === survivingAgentStarted) {
        try { process.kill(-survivingAgentPid, "SIGKILL"); } catch { /* ignore */ }
      }
      store.close();
    }
  }, 25_000);

  test("Round-5 Blocker 1: busy claim renewals during crash replay timeout keep retrying with backoff so startup never proceeds or lets reap release the claim", async () => {
    const stateDir = scratch();
    const dbPath = join(stateDir, "orders.db");
    const repoDir = join(stateDir, "repo");
    const wtDir = join(stateDir, "wt-r5-b1");
    mkdirSync(repoDir, { recursive: true, mode: 0o700 });
    mkdirSync(wtDir, { recursive: true, mode: 0o700 });
    const store = openStore(dbPath);
    const t0 = new Date("2026-12-08T15:00:00.000Z");
    let now = new Date("2026-12-08T15:05:00.000Z");
    const probe = sandboxAwareProbe();
    let stopFlag = false;
    let survivingAgentPid: number | null = null;
    let survivingAgentStarted: string | null = null;
    try {
      register(store, { name: "w-r5-b1", host: hostname(), capacity: 4, repos: [repoDir], now: t0, newToken: () => "tok-r5-b1" });
      store.createTask({ id: "T-R5-B1", title: "Round 5 Blocker 1" }, t0);
      const taskRef = store.refFor("built-in", "T-R5-B1").id;
      store.placeTask(taskRef, repoDir);
      // Claim is ALREADY expired at `now` (t0 + 5m) so returning without a successful renewal lets reap() release it immediately.
      const took = acquire(store, taskRef, "w-r5-b1", { now: t0, token: "tok-r5-b1", newLeaseId: () => "lease-r5-b1", ttlMs: 1_000 });
      expect(took.ok).toBe(true);
      store.raw().prepare("UPDATE task SET state = 'running' WHERE id = 'T-R5-B1'").run();
      store.saveWorktree({
        path: wtDir,
        repo: repoDir,
        branch: "task/r5-b1",
        runner: "w-r5-b1",
        taskRef,
        createdAt: t0.toISOString(),
        leasedAt: t0.toISOString(),
        releasedAt: null,
        verified: false,
      });
      const runId = store.startRun({
        taskRef,
        leaseId: "lease-r5-b1",
        runner: "w-r5-b1",
        branch: "task/r5-b1",
        worktree: wtDir,
        provider: "claude",
        model: "claude-sonnet-4-6",
        ...bareLegacy("build", "claude", "claude-sonnet-4-6"),
        now: t0,
      });
      const hostDir = createRunHostDir(stateDir, runId);
      const older = outlivingHost(stateDir, wtDir);
      const launched = spawnRunHost({
        ...older.spec,
        v: RUN_HOST_PROTOCOL_VERSION,
        runId,
        runtimeDist: join(stateDir, "dist"),
        hostDir,
        transport: "plain",
        file: process.execPath,
        args: ["-e", "setTimeout(() => process.exit(0), 30_000);"],
        env: { PATH: process.env["PATH"] ?? "" },
        secretEnv: [],
        owner: `r5-b1-${runId}`,
        processGroup: true,
        timeoutMs: 35_000,
      }, { probe, command: older.command ?? builtHost });
      hosts.track({ pid: launched.pid, started: launched.started, hostDir }, probe);
      store.recordRunProcess(runId, launched.pid, t0, true);
      writeRunHostRecord(stateDir, {
        v: RUN_HOST_PROTOCOL_VERSION,
        runId,
        hostDir,
        specPath: launched.specPath,
        specDigest: launched.specDigest,
        runtimeDist: join(stateDir, "dist"),
        pid: launched.pid,
        started: launched.started,
        role: "builder",
        provider: "claude",
        model: "claude-sonnet-4-6",
        taskRef,
        taskId: "T-R5-B1",
        leaseId: "lease-r5-b1",
        branch: "task/r5-b1",
        worktree: wtDir,
        phase: "build",
        lastSeq: 0,
        createdAt: t0.toISOString(),
      });
      bindEngineLaunch(store, { runId, pid: launched.pid, started: launched.started, specDigest: launched.specDigest, hostDir }, t0);
      launched.releaseGate();

      const eventsPath = join(hostDir, "events.jsonl");
      ({ pid: survivingAgentPid, started: survivingAgentStarted } = await agentSpawned(eventsPath, launched));

      process.kill(launched.pid, "SIGKILL");
      expect(await waitForHostExit({ pid: launched.pid, started: launched.started }, probe, 5_000)).toBe(true);
      expect(existsSync(runHostExitPath(hostDir))).toBe(false);
      expect(() => process.kill(-survivingAgentPid!, 0)).not.toThrow();

      let allowReplay = false;
      let replayStarted = false;
      let preReplayBusyRemaining = 2;
      let postReplayBusyRemaining = 4;
      let claimRenewAttempts = 0;
      let enteredReplayWhileBusy = false;

      const parsedEvents = readFileSync(eventsPath, "utf8")
        .split("\n")
        .filter(l => l.trim().length > 0)
        .map(line => JSON.parse(line) as { seq: number });
      const maxSeq = parsedEvents.reduce((m, e) => Math.max(m, e.seq), 0);

      const mockEngine: EngineChannel = {
        async request<T = unknown>(method: string, path: string): Promise<{ status: number; body: T }> {
          if (method === "POST" && path.endsWith("/launch")) return { status: 200, body: { ok: true } as T };
          if (method === "GET" && path.includes("/events")) {
            if (!replayStarted) {
              replayStarted = true;
              if (preReplayBusyRemaining > 0) enteredReplayWhileBusy = true;
              // Advance logical clock past the pre-replay 5m lease so post-replay renewal MUST also succeed against reap().
              now = new Date(now.getTime() + 6 * 60_000);
            }
            if (!allowReplay) {
              return await new Promise<{ status: number; body: T }>(() => { /* stalls past crashReplayDeadlineMs */ });
            }
            return {
              status: 200,
              body: {
                runId,
                appliedSeq: 0,
                ingestedSeq: maxSeq,
                summary: {
                  runId,
                  pid: launched.pid,
                  started: launched.started,
                  specDigest: launched.specDigest,
                  lastSeq: maxSeq,
                  appliedSeq: 0,
                  status: "crashed",
                  detail: `Run host ${launched.pid} exited without exit.json.`,
                },
                events: parsedEvents.map(ev => ({ seq: ev.seq, event: ev })),
              } as T,
            };
          }
          return { status: 200, body: { ok: true } as T };
        },
        onEvent() { return () => {}; },
      };

      // Inject SQLITE_BUSY on the first two claim-renewal attempts before replay AND the first two after replay timeout.
      const origPrepare = store.handle.prepare.bind(store.handle);
      store.handle.prepare = ((sql: string) => {
        if (sql.includes("UPDATE claim SET runner = ?")) {
          claimRenewAttempts += 1;
          if (!replayStarted && preReplayBusyRemaining > 0) {
            preReplayBusyRemaining -= 1;
            throw Object.assign(new Error("database is locked"), { errcode: 5 });
          }
          if (replayStarted && postReplayBusyRemaining > 0) {
            postReplayBusyRemaining -= 1;
            throw Object.assign(new Error("database is locked"), { errcode: 5 });
          }
        }
        return origPrepare(sql);
      }) as typeof store.handle.prepare;

      setActiveEngineClient(mockEngine);
      try {
        const adoption = await Promise.race([
          adoptStartupRunsForRepo(store, {
            stateDir,
            repo: repoDir,
            runner: "w-r5-b1",
            token: "tok-r5-b1",
            incarnation: "inc-r5-b1-2",
            pool: join(stateDir, "pool"),
            evidenceRoot: join(stateDir, "evidence"),
            clock: () => now,
            shouldStop: () => stopFlag,
            shouldHandoff: () => false,
            hostProbe: probe,
            crashReplayDeadlineMs: 250,
            crashReplayRetryMs: 25,
            progress: () => {},
          }),
          new Promise<never>((_, rej) => setTimeout(() => rej(Error("timed out waiting for adoptStartupRunsForRepo to retry busy claim renewals")), 10_000)), // guard: bound ceiling for startup busy renewal backoff
        ]);

        // Startup MUST NOT have entered replay while pre-replay renewals were busy, MUST have retried post-replay busy renewals,
        // and MUST return with a fresh unexpired claim that real reap() cannot release.
        expect(enteredReplayWhileBusy).toBe(false);
        expect(preReplayBusyRemaining).toBe(0);
        expect(postReplayBusyRemaining).toBe(0);
        expect(claimRenewAttempts).toBeGreaterThanOrEqual(8);
        expect(adoption.tasks.length).toBeGreaterThan(0);

        const claimAfterTimeout = store.raw().prepare(
          "SELECT released_at, expires_at, heartbeat_at, incarnation FROM claim WHERE lease_id = 'lease-r5-b1'",
        ).get() as { released_at: string | null; expires_at: string; heartbeat_at: string; incarnation: string | null };
        expect(claimAfterTimeout.released_at).toBeNull();
        expect(claimAfterTimeout.expires_at > now.toISOString()).toBe(true);
        expect(claimAfterTimeout.heartbeat_at).toBe(now.toISOString());
        expect(claimAfterTimeout.incarnation).toBe("inc-r5-b1-2");
        expect(reap(store, now)).toEqual([]);
        expect(existsSync(runHostPointerPath(stateDir, runId))).toBe(true);

        // Once replay becomes available and the surviving agent exits, the scheduled recovery task retires cleanly.
        sealMockEngineTerminal(store, { runId, pid: launched.pid, started: launched.started, specDigest: launched.specDigest }, "run_host.crashed", maxSeq, now);
        allowReplay = true;
        const replayWait = Date.now() + 8_000;
        let agentRecorded = false;
        while (Date.now() < replayWait) {
          const rows = store.raw().prepare("SELECT pid, exited_at FROM run_process WHERE run = ?").all(runId) as { pid: number | null; exited_at: string | null }[];
          if (rows.some(r => r.pid === survivingAgentPid && r.exited_at === null)) {
            agentRecorded = true;
            break;
          }
          await new Promise(r => setTimeout(r, 25)); // guard: bound poll interval waiting for scheduled crash replay retry
        }
        expect(agentRecorded).toBe(true);
        expect(store.getRun(runId)?.outcome).toBeNull();

        if (survivingAgentPid !== null && survivingAgentStarted !== null && realProcessProbe.start(survivingAgentPid) === survivingAgentStarted) {
          try { process.kill(-survivingAgentPid, "SIGKILL"); } catch { /* ignore */ }
        }
        const exitWait = Date.now() + 5_000;
        while (survivingAgentPid !== null && Date.now() < exitWait) {
          if (probeGroupExitState(survivingAgentPid, survivingAgentStarted) === "exited") {
            survivingAgentPid = null;
            break;
          }
          await new Promise(r => setTimeout(r, 25)); // guard: bound poll interval waiting for surviving agent group ESRCH
        }
        await Promise.race([
          Promise.all(adoption.tasks),
          new Promise<never>((_, rej) => setTimeout(() => rej(Error("timed out waiting for busy-renewal crash recovery task to finish")), 8_000)), // guard: bound ceiling for crash replay recovery
        ]);
        expect(store.getRun(runId)?.outcome).toBe("failed");
        expect(store.getRun(runId)?.reason).toBe("interrupted");
        expect(existsSync(runHostPointerPath(stateDir, runId))).toBe(false);
      } finally {
        store.handle.prepare = origPrepare;
        setActiveEngineClient(null);
      }
    } finally {
      stopFlag = true;
      if (survivingAgentPid !== null && survivingAgentStarted !== null && realProcessProbe.start(survivingAgentPid) === survivingAgentStarted) {
        try { process.kill(-survivingAgentPid, "SIGKILL"); } catch { /* ignore */ }
      }
      store.close();
    }
  }, 30_000);

  test("Simplification + Blocker 2 + Defect 2: live unbound legacy host adopts behind activation gate without engine binding, writes claimed=true receipt, and never duplicates settled witnesses", async () => {
    const stateDir = scratch();
    const dbPath = join(stateDir, "orders.db");
    const repoDir = join(stateDir, "repo");
    const wtDir = join(stateDir, "wt-legacy-adopt");
    const distDir = join(stateDir, "dist-new");
    mkdirSync(repoDir, { recursive: true, mode: 0o700 });
    mkdirSync(wtDir, { recursive: true, mode: 0o700 });
    mkdirSync(distDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(distDir, "capabilities.json"), JSON.stringify({ v: 1, adoptRunHost: true, custodyReceipts: true }));
    const store = allowWhereUnfenced(openStore(dbPath));
    const t0 = new Date("2026-12-08T16:00:00.000Z");
    const tSwitch = new Date("2026-12-08T16:01:00.000Z");
    const tAdopt = new Date("2026-12-08T16:02:00.000Z");
    const probe = sandboxAwareProbe();
    let stopFlag = false;
    let engineCalled = false;
    const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 25_000);"], { detached: true, stdio: "ignore" });
    try {
      const hostPid = sleeper.pid!;
      const hostStarted = probe.start(hostPid)!;
      expect(hostStarted).not.toBeNull();
      hosts.track({ pid: hostPid, started: hostStarted }, probe);

      register(store, { name: "w-legacy", host: hostname(), capacity: 4, repos: [repoDir], now: tAdopt, newToken: () => "tok-legacy" });
      store.createTask({ id: "T-LEGACY-1", title: "Legacy 0.9.155 host" }, t0);
      const taskRef = store.refFor("built-in", "T-LEGACY-1").id;
      store.placeTask(taskRef, repoDir);
      const took = acquire(store, taskRef, "w-legacy", { now: t0, token: "tok-legacy", newLeaseId: () => "lease-legacy-1", ttlMs: 300_000 });
      expect(took.ok).toBe(true);
      store.raw().prepare("UPDATE task SET state = 'running' WHERE id = 'T-LEGACY-1'").run();
      const runId = store.startRun({
        taskRef,
        leaseId: "lease-legacy-1",
        runner: "w-legacy",
        branch: "task/legacy-1",
        worktree: wtDir,
        provider: "claude",
        model: "claude-sonnet-4-6",
        ...bareLegacy("build", "claude", "claude-sonnet-4-6"),
        now: t0,
      });
      // Legacy host: NO run_launch:<id> binding and NO host-reserved:<id>.
      expect(isEngineOwnedHost(store, runId)).toBe(false);
      const settledPid = fakePid(901);
      store.recordRunProcess(runId, settledPid, t0, true);
      store.recordRunProcessExits(runId, t0, { pid: settledPid, group: true });
      const hostDir = createRunHostDir(stateDir, runId);
      const specPath = runHostSpecPath(hostDir);
      const specRaw = JSON.stringify({
        v: RUN_HOST_PROTOCOL_VERSION,
        runId,
        runtimeDist: join(stateDir, "dist-old"),
        hostDir,
        transport: "plain",
        file: process.execPath,
        args: ["-e", "process.exit(0)"],
        env: {},
        secretEnv: [],
        owner: `legacy-${runId}`,
      });
      writeFileSync(specPath, specRaw, { mode: 0o600 });
      const specDigest = createHash("sha256").update(specRaw).digest("hex");
      // Events 1..3 were ALREADY settled by the legacy 0.9.155 worker (record.lastSeq = 3).
      writeFileSync(
        runHostEventsPath(hostDir),
        [
          { v: 1, seq: 1, at: t0.toISOString(), kind: "host-started", hostPid, hostStarted },
          { v: 1, seq: 2, at: t0.toISOString(), kind: "agent-spawned", pid: settledPid, group: true },
          { v: 1, seq: 3, at: t0.toISOString(), kind: "descendant-exit", pid: settledPid, group: true },
        ].map(e => JSON.stringify(e)).join("\n") + "\n",
        { mode: 0o600 },
      );
      const record: RunHostRecord = {
        v: RUN_HOST_PROTOCOL_VERSION,
        runId,
        hostDir,
        specPath,
        specDigest,
        runtimeDist: join(stateDir, "dist-old"),
        pid: hostPid,
        started: hostStarted,
        role: "builder",
        provider: "claude",
        model: "claude-sonnet-4-6",
        taskRef,
        taskId: "T-LEGACY-1",
        leaseId: "lease-legacy-1",
        branch: "task/legacy-1",
        worktree: wtDir,
        phase: "build",
        lastSeq: 3,
        createdAt: t0.toISOString(),
      };
      writeRunHostRecord(stateDir, record);
      const launchDigest = hostIdentityKey(record);
      const wsId = store.workspaceIdentity();
      const journal: RuntimeUpdateJournal = {
        version: 1,
        id: "upd-legacy-gated",
        stateDir,
        stageDir: join(stateDir, "stage"),
        kind: "update",
        databaseFile: dbPath,
        from: { version: "0.9.155", dist: join(stateDir, "dist-old") },
        to: { version: PACKAGE_VERSION, dist: distDir },
        when: "now",
        at: null,
        actor: "alex",
        phase: "health",
        detail: "",
        steps: [],
        startedAt: tSwitch.toISOString(),
        updatedAt: tSwitch.toISOString(),
        activation: true,
        timing: { stoppedAt: tSwitch.toISOString() },
        custody: [{
          runId, lease: "lease-legacy-1", generation: 1, launch: launchDigest,
          workspace: wsId.id, databaseGeneration: wsId.recoveryGeneration, applied: 0, legacy: true,
        }],
      };
      durableJson(join(stateDir, "toolroll-update.json"), journal);

      // Engine client throws if called — legacy adoption MUST NEVER require engine reconcile!
      setActiveEngineClient({
        async request() {
          engineCalled = true;
          throw Error("engine should not be queried for legacy host");
        },
        onEvent() { return () => {}; },
      });
      try {
        const adoption = await adoptStartupRunsForRepo(store, {
          stateDir,
          repo: repoDir,
          runner: "w-legacy",
          token: "tok-legacy",
          incarnation: "inc-legacy-new",
          pool: join(stateDir, "pool"),
          evidenceRoot: join(stateDir, "evidence"),
          clock: () => tAdopt,
          shouldStop: () => stopFlag,
          shouldHandoff: () => false,
          hostProbe: probe,
          progress: () => {},
        });
        recordWorkerAdoptionDone(stateDir, {
          version: PACKAGE_VERSION,
          runner: "w-legacy",
          repo: repoDir,
          carried: adoption.carried,
        }, tAdopt);
        const receiptKey = `host-accepted:${journal.id}:${launchDigest}`;
        const deadline = Date.now() + 5_000;
        let receiptRow: { value: string } | undefined;
        while (Date.now() < deadline) {
          receiptRow = store.handle.prepare("SELECT value FROM housekeeping_cursor WHERE key = ?").get(receiptKey) as { value: string } | undefined;
          if (receiptRow !== undefined) break;
          await new Promise(r => setTimeout(r, 25)); // guard: bound poll waiting for legacy host-accepted receipt
        }
        expect(receiptRow).toBeDefined();
        expect(JSON.parse(receiptRow!.value)).toMatchObject({ runner: "w-legacy", lease: "lease-legacy-1", claimed: true, supervised: true });
        expect(engineCalled).toBe(false);
        expect(workerAdoptedIfApplicable(journal)).toBe(true);
        // Settled historical witness (pid=settledPid) must NOT be duplicated.
        const witnessRows = store.handle.prepare("SELECT id FROM run_process WHERE run = ? AND pid = ?").all(runId, settledPid);
        expect(witnessRows).toHaveLength(1);
        // Active gated supervision: events emitted while activation === true are observed into custody,
        // and operator stop requests are forwarded immediately without waiting for activation to clear.
        const gatedDescPid = fakePid(731);
        appendFileSync(
          runHostEventsPath(hostDir),
          `${JSON.stringify({ v: RUN_HOST_PROTOCOL_VERSION, seq: 4, at: tAdopt.toISOString(), kind: "descendant", pid: gatedDescPid, group: false })}\n`,
        );
        const obsDeadline = Date.now() + 5_000;
        let gatedWitness: unknown;
        while (Date.now() < obsDeadline) {
          gatedWitness = store.handle.prepare("SELECT id FROM run_process WHERE run = ? AND pid = ?").get(runId, gatedDescPid);
          if (gatedWitness !== undefined) break;
          await new Promise(r => setTimeout(r, 25)); // guard: bound poll waiting for gated legacy supervisor event drain
        }
        expect(gatedWitness).toBeDefined();
        expect(store.serviceCursor(`legacy-host-seq:${runId}:${launchDigest}`)).toBe(4);
        const stopReq = requestTaskStop(store, { taskId: "T-LEGACY-1", runId, by: "alex", via: "cli" }, tAdopt);
        expect(stopReq.ok).toBe(true);
        const stopDeadline = Date.now() + 5_000;
        while (Date.now() < stopDeadline && !existsSync(runHostStopPath(hostDir))) {
          await new Promise(r => setTimeout(r, 25)); // guard: bound poll waiting for gated legacy supervisor stop forwarding
        }
        expect(existsSync(runHostStopPath(hostDir))).toBe(true);
        stopFlag = true;
        await Promise.race([
          Promise.all(adoption.tasks),
          new Promise<never>((_, rej) => setTimeout(() => rej(Error("timed out stopping legacy adoption job")), 5_000)), // guard: bound stop wait
        ]);
      } finally {
        setActiveEngineClient(null);
      }
    } finally {
      stopFlag = true;
      if (sleeper.pid !== undefined) {
        const real = realProcessProbe.start(sleeper.pid);
        if (real !== null) try { process.kill(-sleeper.pid, "SIGKILL"); } catch { /* ignore */ }
      }
      store.close();
    }
  }, 20_000);

  test("Blocker 3: superviseRunHost refuses to detach on empty or mismatched handoff response and detaches only on matching launchKey", async () => {
    const stateDir = scratch();
    const runId = 733;
    const hostDir = createRunHostDir(stateDir, runId);
    const specDigest = "e".repeat(64);
    const started = "darwin:0f6a3c1e-2b4d-4e5f-8a9b-0c1d2e3f4a5b:1796729000:33";
    const record: RunHostRecord = {
      v: RUN_HOST_PROTOCOL_VERSION,
      runId,
      hostDir,
      specPath: runHostSpecPath(hostDir),
      specDigest,
      runtimeDist: join(stateDir, "dist"),
      pid: fakePid(733),
      started,
      role: "builder",
      provider: "claude",
      model: null,
      taskRef: 1,
      taskId: "T-B3",
      leaseId: "lease-b3",
      branch: null,
      worktree: null,
      phase: "build",
      lastSeq: 0,
      createdAt: new Date().toISOString(),
    };
    const expectedKey = `run_host_cursor:${runId}:${hostIdentityKey(record)}`;
    let handoffCalls = 0;
    const mockEngine: EngineChannel = {
      async request<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<{ status: number; body: T }> {
        if (method === "POST" && path.endsWith("/handoff")) {
          handoffCalls += 1;
          expect(body).toEqual({ runId, launchKey: expectedKey });
          // Call 1: empty handedOff (must NOT detach).
          if (handoffCalls === 1) return { status: 200, body: { handedOff: [], handedOffLaunches: [] } as T };
          // Call 2: mismatched launchKey (must NOT detach).
          if (handoffCalls === 2) return { status: 200, body: { handedOff: [runId], handedOffLaunches: [{ runId, launchKey: "wrong-key" }] } as T };
          // Call 3: exact matching (runId, launchKey) -> detaches cleanly.
          return { status: 200, body: { handedOff: [runId], handedOffLaunches: [{ runId, launchKey: expectedKey }] } as T };
        }
        if (method === "GET" && path.includes("/events")) {
          return { status: 200, body: { runId, summary: { runId, pid: record.pid, started, specDigest, lastSeq: 0, status: "alive" }, events: [] } as T };
        }
        return { status: 200, body: { ok: true } as T };
      },
      onEvent() { return () => {}; },
    };
    const outcome = await superviseRunHost(stateDir, record, {
      engine: mockEngine,
      alreadyRegistered: true,
      shouldHandoff: () => true,
      controlPollMs: 25,
      deadlineMs: 4_000,
    });
    expect(outcome.kind).toBe("handed-off");
    expect(handoffCalls).toBe(3);
  });

  test("Blocker 5: corrupt live DB after restoredDatabase=true refuses pre-switch backup substitution on resume", async () => {
    const stateDir = scratch();
    const dbPath = join(stateDir, "orders.db");
    const stagedRoot = join(stateDir, "staged-upgrades");
    const stageDir = join(stagedRoot, "release-0.9.156");
    const backupPath = join(stageDir, "orders.backup.sqlite");
    const oldDist = join(stateDir, "dist-old");
    const newDist = join(stateDir, "dist-new");
    mkdirSync(stageDir, { recursive: true, mode: 0o700 });
    mkdirSync(oldDist, { recursive: true, mode: 0o700 });
    mkdirSync(newDist, { recursive: true, mode: 0o700 });
    writeFileSync(join(oldDist, "capabilities.json"), JSON.stringify({ v: 1, adoptRunHost: true, custodyReceipts: true }));
    writeFileSync(join(newDist, "capabilities.json"), JSON.stringify({ v: 1, adoptRunHost: true, custodyReceipts: true }));
    const store = openStore(dbPath);
    store.close();
    writeFileSync(backupPath, readFileSync(dbPath));
    const backupHash = createHash("sha256").update(readFileSync(backupPath)).digest("hex");
    // Corrupt the live DB AFTER admission had already opened (`restoredDatabase: true`, `activation: false`).
    writeFileSync(dbPath, "not a sqlite database at all");

    const now = new Date("2026-12-08T16:10:00.000Z");
    const journal: RuntimeUpdateJournal = {
      version: 1,
      id: randomUUID(),
      stateDir,
      stageDir,
      kind: "update",
      databaseFile: dbPath,
      from: { version: "0.9.155", dist: oldDist },
      to: { version: PACKAGE_VERSION, dist: newDist },
      when: "now",
      at: null,
      actor: "alex",
      phase: "rolling-back",
      detail: "Restoring previous version.",
      steps: [],
      startedAt: now.toISOString(),
      updatedAt: now.toISOString(),
      switched: { links: [], unit: null },
      restoredDatabase: true,
      activation: false,
      backupPath,
      backupHash,
    };
    // Create 4 old staged-upgrades folders; corrupt live DB after restoredDatabase=true MUST fail closed (prune 0, never substitute stale backup).
    for (let i = 1; i <= 4; i++) {
      mkdirSync(join(stagedRoot, `release-0.9.10${i}`), { recursive: true, mode: 0o700 });
    }
    durableJson(join(stateDir, "toolroll-update.json"), journal);
    expect(pruneRuntimes(stateDir, [oldDist, newDist], sandboxAwareProbe(), dbPath)).toEqual([]);
    expect(existsSync(join(stagedRoot, "release-0.9.101"))).toBe(true);
    // Resume must also fail closed rather than clearing custody with the stale backup.
    const fix = updateFixture({ oldAdopt: true, newAdopt: true });
    try {
      const outcome = await resumeRuntimeUpdate(stateDir, {
        ...fix.system,
        serviceUnit: () => null,
        commands: () => [],
      }, journal.id);
      expect(outcome.ok).toBe(false);
    } finally {
      fix.close();
    }
  });

  test("Blocker 7: adoptableRunsOfRunner preserves pointer and bound runs without invoking process probes under the writer lock", () => {
    const stateDir = scratch();
    const dbPath = join(stateDir, "orders.db");
    const repoDir = join(stateDir, "repo");
    mkdirSync(repoDir, { recursive: true, mode: 0o700 });
    const store = openStore(dbPath);
    const now = new Date("2026-12-08T16:15:00.000Z");
    try {
      register(store, { name: "w-b7", host: hostname(), capacity: 4, repos: [repoDir], now, newToken: () => "tok-b7" });
      store.createTask({ id: "T-B7-1", title: "Pointer run" }, now);
      store.createTask({ id: "T-B7-2", title: "Bound run without pointer" }, now);
      store.createTask({ id: "T-B7-3", title: "Plain non-hosted run" }, now);
      const r1 = store.refFor("built-in", "T-B7-1").id;
      const r2 = store.refFor("built-in", "T-B7-2").id;
      const r3 = store.refFor("built-in", "T-B7-3").id;
      for (const ref of [r1, r2, r3]) store.placeTask(ref, repoDir);
      const run1 = store.startRun({ taskRef: r1, leaseId: "l-b7-1", runner: "w-b7", branch: "t/1", worktree: repoDir, provider: "claude", model: "claude-sonnet-4-6", ...bareLegacy("build", "claude", "claude-sonnet-4-6"), now });
      const run2 = store.startRun({ taskRef: r2, leaseId: "l-b7-2", runner: "w-b7", branch: "t/2", worktree: repoDir, provider: "claude", model: "claude-sonnet-4-6", ...bareLegacy("build", "claude", "claude-sonnet-4-6"), now });
      const run3 = store.startRun({ taskRef: r3, leaseId: "l-b7-3", runner: "w-b7", branch: "t/3", worktree: repoDir, provider: "claude", model: "claude-sonnet-4-6", ...bareLegacy("build", "claude", "claude-sonnet-4-6"), now });
      // run1 has pointer file on disk; run2 has engine launch binding in SQLite; run3 has neither.
      const hostDir1 = createRunHostDir(stateDir, run1);
      writeRunHostRecord(stateDir, {
        v: RUN_HOST_PROTOCOL_VERSION, runId: run1, hostDir: hostDir1, specPath: runHostSpecPath(hostDir1), specDigest: "a".repeat(64),
        runtimeDist: join(stateDir, "dist"), pid: fakePid(701), started: now.toISOString(), role: "builder", provider: "claude", model: null,
        taskRef: r1, taskId: "T-B7-1", leaseId: "l-b7-1", branch: "t/1", worktree: repoDir, phase: "build", lastSeq: 0, createdAt: now.toISOString(),
      });
      bindEngineLaunch(store, { runId: run2, pid: fakePid(702), started: now.toISOString(), specDigest: "b".repeat(64) }, now);

      let probeCalls = 0;
      const forbiddenProbe = {
        exists: () => { probeCalls += 1; return "present" as const; },
        start: () => { probeCalls += 1; return now.toISOString(); },
      };
      const adoptable = adoptableRunsOfRunner(store, "w-b7", forbiddenProbe);
      expect(probeCalls).toBe(0);
      expect(adoptable.runIds.has(run1)).toBe(true);
      expect(adoptable.runIds.has(run2)).toBe(true);
      expect(adoptable.runIds.has(run3)).toBe(false);
    } finally {
      store.close();
    }
  });

  test("Blocker 9: spawn-reserved holds crashed-host retirement until spawn-failed or agent-spawned resolves the reservation", () => {
    const stateDir = scratch();
    const dbPath = join(stateDir, "orders.db");
    const repoDir = join(stateDir, "repo");
    mkdirSync(repoDir, { recursive: true, mode: 0o700 });
    const store = openStore(dbPath);
    const now = new Date("2026-12-08T16:20:00.000Z");
    try {
      register(store, { name: "w-b9", host: hostname(), capacity: 4, repos: [repoDir], now, newToken: () => "tok-b9" });
      store.createTask({ id: "T-B9", title: "Blocker 9 pre-spawn window" }, now);
      const taskRef = store.refFor("built-in", "T-B9").id;
      store.placeTask(taskRef, repoDir);
      expect(acquire(store, taskRef, "w-b9", { now, token: "tok-b9", newLeaseId: () => "lease-b9", ttlMs: 300_000 }).ok).toBe(true);
      store.raw().prepare("UPDATE task SET state = 'running' WHERE id = 'T-B9'").run();
      const runId = store.startRun({
        taskRef, leaseId: "lease-b9", runner: "w-b9", branch: "t/b9", worktree: repoDir,
        provider: "claude", model: "claude-sonnet-4-6", ...bareLegacy("build", "claude", "claude-sonnet-4-6"), now,
      });
      const launch = { runId, pid: fakePid(909), started: "darwin:0f6a3c1e-2b4d-4e5f-8a9b-0c1d2e3f4a5b:1796730000:9", specDigest: "9".repeat(64) };
      bindEngineLaunch(store, launch, now);
      const cb = runHostCustodyCallbacks(store, runId, () => now, launch);
      // Host emits host-started (seq 1) and spawn-reserved (seq 2), then crashes BEFORE agent-spawned.
      cb.applyEvent({ v: 1, seq: 1, at: now.toISOString(), kind: "host-started", hostPid: launch.pid, hostStarted: launch.started }, () => {});
      cb.applyEvent({ v: 1, seq: 2, at: now.toISOString(), kind: "spawn-reserved", group: true }, () => cb.onSpawnReserved(true, 2));
      const openRows = store.handle.prepare("SELECT pid, exited_at FROM run_process WHERE run = ? AND exited_at IS NULL").all(runId) as { pid: number | null; exited_at: string | null }[];
      expect(openRows).toEqual([{ pid: null, exited_at: null }]);
      // Replaying seq 2 is idempotent (no duplicate reservation).
      cb.applyEvent({ v: 1, seq: 2, at: now.toISOString(), kind: "spawn-reserved", group: true }, () => cb.onSpawnReserved(true, 2));
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM run_process WHERE run = ?").get(runId)).toEqual({ n: 1 });
      // Even WITH a durable crash seal at seq 2, retirement MUST hold while the pre-spawn reservation is unresolved!
      sealMockEngineTerminal(store, launch, "run_host.crashed", 2, now);
      cb.sealCrash(2);
      expect(retireCrashedRunHost(store, runId, "host crashed before agent-spawned", now).action).toBe("held");
      // When `spawn-failed` (seq 3) is observed instead of a spawn and sealed, the reservation settles cleanly and retirement succeeds.
      cb.applyEvent({ v: 1, seq: 3, at: now.toISOString(), kind: "spawn-failed" }, () => cb.onSpawnFailed(3));
      sealMockEngineTerminal(store, launch, "run_host.crashed", 3, now);
      cb.sealCrash(3);
      expect(store.openRunProcessCount(runId, now)).toBe(0);
      expect(retireCrashedRunHost(store, runId, "host crashed after spawn-failed", now).action).not.toBe("held");
    } finally {
      store.close();
    }
  });

  test("Blocker 10: launchWitnessedRunHost awaits abortGate on null-probe launch error and clears host-reserved only when child exits", async () => {
    const stateDir = scratch();
    const dbPath = join(stateDir, "orders.db");
    const repoDir = join(stateDir, "repo");
    mkdirSync(repoDir, { recursive: true, mode: 0o700 });
    const store = openStore(dbPath);
    const now = new Date("2026-12-08T16:25:00.000Z");
    try {
      register(store, { name: "w-b10", host: hostname(), capacity: 4, repos: [repoDir], now, newToken: () => "tok-b10" });
      store.createTask({ id: "T-B10A", title: "Blocker 10 aborted" }, now);
      store.createTask({ id: "T-B10B", title: "Blocker 10 unconfirmed" }, now);
      const refA = store.refFor("built-in", "T-B10A").id;
      const refB = store.refFor("built-in", "T-B10B").id;
      store.placeTask(refA, repoDir);
      store.placeTask(refB, repoDir);
      expect(acquire(store, refA, "w-b10", { now, token: "tok-b10", newLeaseId: () => "lease-b10a", ttlMs: 300_000 }).ok).toBe(true);
      expect(acquire(store, refB, "w-b10", { now, token: "tok-b10", newLeaseId: () => "lease-b10b", ttlMs: 300_000 }).ok).toBe(true);
      const runA = store.startRun({ taskRef: refA, leaseId: "lease-b10a", runner: "w-b10", branch: "t/a", worktree: repoDir, provider: "claude", model: "claude-sonnet-4-6", ...bareLegacy("build", "claude", "claude-sonnet-4-6"), now });
      const runB = store.startRun({ taskRef: refB, leaseId: "lease-b10b", runner: "w-b10", branch: "t/b", worktree: repoDir, provider: "claude", model: "claude-sonnet-4-6", ...bareLegacy("build", "claude", "claude-sonnet-4-6"), now });

      // Case A: probe returns null, abortGate proves gated child exited -> clears host-reserved and settles witness.
      let abortCalledA = false;
      await expect(launchWitnessedRunHost(store, runA, () => now, () => {
        const err = Object.assign(Error("Could not read process start identity"), {
          hostSpawned: true,
          abortGate: async () => { abortCalledA = true; return true; },
        });
        throw err;
      }, async () => {})).rejects.toThrow(/process start identity/);
      expect(abortCalledA).toBe(true);
      expect(store.serviceCursor(`host-reserved:${runA}`)).toBe(0);
      expect(store.openRunProcessCount(runA, now)).toBe(0);

      // Case B: probe returns null, abortGate cannot confirm exit -> keeps host-reserved and witness held (fail closed).
      await expect(launchWitnessedRunHost(store, runB, () => now, () => {
        const err = Object.assign(Error("Could not read process start identity"), {
          hostSpawned: true,
          abortGate: async () => false,
        });
        throw err;
      }, async () => {})).rejects.toThrow(/process start identity/);
      expect(store.serviceCursor(`host-reserved:${runB}`)).toBe(1);
      expect(store.openRunProcessCount(runB, now)).toBe(1);
    } finally {
      store.close();
    }
  });

  test("Blocker 11: sibling open runs sharing one lease (parent builder + child repair) both rebind cleanly while foreign incarnation is fenced", () => {
    const stateDir = scratch();
    const dbPath = join(stateDir, "orders.db");
    const repoDir = join(stateDir, "repo");
    mkdirSync(repoDir, { recursive: true, mode: 0o700 });
    const store = openStore(dbPath);
    const t0 = new Date("2026-12-08T16:30:00.000Z");
    const t1 = new Date("2026-12-08T16:31:00.000Z");
    try {
      register(store, { name: "w-b11", host: hostname(), capacity: 4, repos: [repoDir], now: t0, newToken: () => "tok-b11" });
      store.createTask({ id: "T-B11", title: "Blocker 11 sibling repair" }, t0);
      const taskRef = store.refFor("built-in", "T-B11").id;
      store.placeTask(taskRef, repoDir);
      expect(acquire(store, taskRef, "w-b11", { now: t0, token: "tok-b11", newLeaseId: () => "lease-b11", ttlMs: 300_000 }).ok).toBe(true);
      store.handle.prepare("UPDATE claim SET incarnation = 'inc-old' WHERE lease_id = 'lease-b11'").run();
      const parentRun = store.startRun({ taskRef, leaseId: "lease-b11", runner: "w-b11", branch: "t/b11", worktree: repoDir, provider: "claude", model: "claude-sonnet-4-6", ...bareLegacy("build", "claude", "claude-sonnet-4-6"), now: t0 });
      const childRepair = Number(store.handle.prepare(
        "INSERT INTO run(task_ref, lease_id, runner, role, parent_run, branch, worktree, provider, model, started_at) VALUES(?, 'lease-b11', 'w-b11', 'builder', ?, 't/b11', ?, 'claude', 'claude-sonnet-4-6', ?)",
      ).run(taskRef, parentRun, repoDir, t0.toISOString()).lastInsertRowid);

      // Both startup jobs capture expectedOwner = "inc-old"; parent rebinds first, child rebinds second onto the SAME (runner, inc-new).
      expect(rebindAdoptedRunClaim(store, parentRun, "w-b11", "inc-new", t1, 300_000, "inc-old")).toBe(true);
      expect(rebindAdoptedRunClaim(store, childRepair, "w-b11", "inc-new", t1, 300_000, "inc-old")).toBe(true);
      // A foreign incarnation with stale expectedOwner="inc-old" MUST still be fenced out.
      expect(rebindAdoptedRunClaim(store, childRepair, "w-b11", "inc-foreign", t1, 300_000, "inc-old")).toBe(false);
    } finally {
      store.close();
    }
  });

  test("Blocker 15: workerAdoptedIfApplicable rejects claimed=false even while activation=true and rejects engine runs or un-rebound claims on pre-receipt targets", () => {
    const stateDir = scratch();
    const dbPath = join(stateDir, "orders.db");
    const repoDir = join(stateDir, "repo");
    const newDist = join(stateDir, "dist-new");
    const oldDist = join(stateDir, "dist-09155");
    mkdirSync(repoDir, { recursive: true, mode: 0o700 });
    mkdirSync(newDist, { recursive: true, mode: 0o700 });
    mkdirSync(oldDist, { recursive: true, mode: 0o700 });
    writeFileSync(join(newDist, "capabilities.json"), JSON.stringify({ v: 1, adoptRunHost: true, custodyReceipts: true }));
    writeFileSync(join(oldDist, "capabilities.json"), JSON.stringify({ v: 1, adoptRunHost: true }));
    const store = openStore(dbPath);
    const t0 = new Date("2026-12-08T16:35:00.000Z");
    const tStop = new Date("2026-12-08T16:36:00.000Z");
    const tAfter = new Date("2026-12-08T16:37:00.000Z");
    try {
      register(store, { name: "w-b15", host: hostname(), capacity: 4, repos: [repoDir], now: tAfter, newToken: () => "tok-b15" });
      store.createTask({ id: "T-B15", title: "Blocker 15 claim proof" }, t0);
      const taskRef = store.refFor("built-in", "T-B15").id;
      store.placeTask(taskRef, repoDir);
      expect(acquire(store, taskRef, "w-b15", { now: t0, token: "tok-b15", newLeaseId: () => "lease-b15", ttlMs: 600_000 }).ok).toBe(true);
      const runId = store.startRun({ taskRef, leaseId: "lease-b15", runner: "w-b15", branch: "t/b15", worktree: repoDir, provider: "claude", model: "claude-sonnet-4-6", ...bareLegacy("build", "claude", "claude-sonnet-4-6"), now: t0 });
      const launch = { runId, pid: fakePid(1515), started: t0.toISOString(), specDigest: "f".repeat(64) };
      const launchKey = hostIdentityKey(launch);
      const wsId = store.workspaceIdentity();
      recordWorkerAdoptionDone(stateDir, {
        version: PACKAGE_VERSION, runner: "w-b15", repo: repoDir, carried: { adopted: 1, closedOut: 0, retired: 0 },
      }, tAfter);
      const markerBoot = readWorkerAdoptionMarker(stateDir)!.boot;
      const journalBase: RuntimeUpdateJournal = {
        version: 1, id: "upd-b15", stateDir, stageDir: join(stateDir, "stage"), kind: "update", databaseFile: dbPath,
        from: { version: "0.9.155", dist: oldDist }, to: { version: PACKAGE_VERSION, dist: newDist },
        when: "now", at: null, actor: "alex", phase: "health", detail: "", steps: [],
        startedAt: tStop.toISOString(), updatedAt: tStop.toISOString(), activation: true,
        timing: { stoppedAt: tStop.toISOString() },
        custody: [{
          runId, lease: "lease-b15", generation: 1, launch: launchKey,
          workspace: wsId.id, databaseGeneration: wsId.recoveryGeneration, applied: 0, legacy: true,
        }],
      };
      // 1) claimed: false MUST be rejected even while activation === true.
      store.handle.prepare(`INSERT INTO housekeeping_cursor(key,value,updated_at) VALUES(?,?,?)`)
        .run(`host-accepted:upd-b15:${launchKey}`, JSON.stringify({ runner: "w-b15", boot: markerBoot, version: PACKAGE_VERSION, lease: "lease-b15", claimed: false, supervised: true }), tAfter.toISOString());
      expect(workerAdoptedIfApplicable(journalBase)).toBe(false);
      // 2) claimed: true without supervised: true for a legacy obligation MUST be rejected.
      store.handle.prepare(`UPDATE housekeeping_cursor SET value = ?, updated_at = ? WHERE key = ?`)
        .run(JSON.stringify({ runner: "w-b15", boot: markerBoot, version: PACKAGE_VERSION, lease: "lease-b15", claimed: true }), tAfter.toISOString(), `host-accepted:upd-b15:${launchKey}`);
      expect(workerAdoptedIfApplicable(journalBase)).toBe(false);
      // 3) claimed: true + supervised: true with stale claim heartbeat (<= sinceMs) MUST still be rejected.
      store.handle.prepare(`UPDATE housekeeping_cursor SET value = ?, updated_at = ? WHERE key = ?`)
        .run(JSON.stringify({ runner: "w-b15", boot: markerBoot, version: PACKAGE_VERSION, lease: "lease-b15", claimed: true, supervised: true }), tAfter.toISOString(), `host-accepted:upd-b15:${launchKey}`);
      expect(workerAdoptedIfApplicable(journalBase)).toBe(false);
      // 4) Once claim heartbeat is genuinely rebound after sinceMs, health passes.
      expect(rebindAdoptedRunClaim(store, runId, "w-b15", "inc-b15-new", tAfter)).toBe(true);
      expect(workerAdoptedIfApplicable(journalBase)).toBe(true);
      // 5) Pre-receipt target (0.9.155) rejects non-legacy (engine-owned) custody obligations.
      recordWorkerAdoptionDone(stateDir, {
        version: "0.9.155", runner: "w-b15", repo: repoDir, carried: { adopted: 1, closedOut: 0, retired: 0 },
      }, tAfter);
      const oldTargetEngine: RuntimeUpdateJournal = {
        ...journalBase, to: { version: "0.9.155", dist: oldDist }, activation: false,
        custody: [{
          runId, lease: "lease-b15", generation: 1, launch: launchKey,
          workspace: wsId.id, databaseGeneration: wsId.recoveryGeneration, applied: 0,
        }],
      };
      expect(workerAdoptedIfApplicable(oldTargetEngine)).toBe(false);
      // 6) Pre-receipt target rejects stale claim heartbeat BOTH when activation === false AND activation === true.
      store.handle.prepare("UPDATE claim SET heartbeat_at = ? WHERE lease_id = 'lease-b15'").run(t0.toISOString());
      const oldTargetLegacyOff: RuntimeUpdateJournal = {
        ...journalBase, to: { version: "0.9.155", dist: oldDist }, activation: false,
        custody: [{
          runId, lease: "lease-b15", generation: 1, launch: launchKey,
          workspace: wsId.id, databaseGeneration: wsId.recoveryGeneration, applied: 0, legacy: true,
        }],
      };
      expect(workerAdoptedIfApplicable(oldTargetLegacyOff)).toBe(false);
      const oldTargetLegacyGated: RuntimeUpdateJournal = {
        ...oldTargetLegacyOff, activation: true,
      };
      expect(workerAdoptedIfApplicable(oldTargetLegacyGated)).toBe(false);
      // Wrong claim owner with fresh heartbeat while activation === true MUST also be rejected.
      store.handle.prepare("UPDATE claim SET runner = 'other-worker', heartbeat_at = ? WHERE lease_id = 'lease-b15'").run(tAfter.toISOString());
      expect(workerAdoptedIfApplicable(oldTargetLegacyGated)).toBe(false);
      // Genuine claim ownership + fresh heartbeat passes.
      store.handle.prepare("UPDATE claim SET runner = 'w-b15', heartbeat_at = ? WHERE lease_id = 'lease-b15'").run(tAfter.toISOString());
      expect(workerAdoptedIfApplicable(oldTargetLegacyGated)).toBe(true);
      expect(workerAdoptedIfApplicable(oldTargetLegacyOff)).toBe(true);
    } finally {
      store.close();
    }
  });

  test("Blocker 16: pruneClosedRunHostRecords preserves pointer when host PID is still alive even after exit.json and closed run", () => {
    const stateDir = scratch();
    const dbPath = join(stateDir, "orders.db");
    const repoDir = join(stateDir, "repo");
    mkdirSync(repoDir, { recursive: true, mode: 0o700 });
    const store = openStore(dbPath);
    const now = new Date("2026-12-08T16:40:00.000Z");
    try {
      register(store, { name: "w-b16", host: hostname(), capacity: 4, repos: [repoDir], now, newToken: () => "tok-b16" });
      store.createTask({ id: "T-B16", title: "Blocker 16 live PID after exit.json" }, now);
      const taskRef = store.refFor("built-in", "T-B16").id;
      store.placeTask(taskRef, repoDir);
      const runId = store.startRun({ taskRef, leaseId: "lease-b16", runner: "w-b16", branch: "t/b16", worktree: repoDir, provider: "claude", model: "claude-sonnet-4-6", ...bareLegacy("build", "claude", "claude-sonnet-4-6"), now });
      store.handle.prepare("UPDATE run SET outcome = 'built', finished_at = ? WHERE id = ?").run(now.toISOString(), runId);
      const hostDir = createRunHostDir(stateDir, runId);
      const specPath = runHostSpecPath(hostDir);
      const specRaw = JSON.stringify({
        v: RUN_HOST_PROTOCOL_VERSION, runId, runtimeDist: join(stateDir, "dist"), hostDir,
        transport: "plain", file: process.execPath, args: ["-e", "process.exit(0)"], env: {}, secretEnv: [], owner: `b16-${runId}`,
      });
      writeFileSync(specPath, specRaw, { mode: 0o600 });
      const specDigest = createHash("sha256").update(specRaw).digest("hex");
      const livePid = process.pid;
      const liveStarted = realProcessProbe.start(livePid)!;
      expect(liveStarted).not.toBeNull();
      writeRunHostRecord(stateDir, {
        v: RUN_HOST_PROTOCOL_VERSION, runId, hostDir, specPath, specDigest, runtimeDist: join(stateDir, "dist"),
        pid: livePid, started: liveStarted, role: "builder", provider: "claude", model: null,
        taskRef, taskId: "T-B16", leaseId: "lease-b16", branch: "t/b16", worktree: repoDir, phase: "build", lastSeq: 1, createdAt: now.toISOString(),
      });
      writeFileSync(runHostExitPath(hostDir), JSON.stringify({
        v: 1, runId, hostPid: livePid, hostStarted: liveStarted, specDigest,
        code: 0, timedOut: false, notFound: false, stopped: false, stoppedByPlane: false,
        stdout: "", stderr: "", sessionId: null, lastSeq: 1, egressCounts: null, finishedAt: now.toISOString(), error: null,
      }) + "\n", { mode: 0o600 });
      const pruned = pruneClosedRunHostRecords(stateDir, store, now);
      expect(pruned).toBe(0);
      expect(existsSync(runHostPointerPath(stateDir, runId))).toBe(true);
    } finally {
      store.close();
    }
  });

  test("Defect 3: retiring a crashed claimless review or unclaimed run never requeues or fails a task owned by another live claim", () => {
    const stateDir = scratch();
    const dbPath = join(stateDir, "orders.db");
    const repoDir = join(stateDir, "repo");
    mkdirSync(repoDir, { recursive: true, mode: 0o700 });
    const store = openStore(dbPath);
    const now = new Date("2026-12-08T16:45:00.000Z");
    try {
      register(store, { name: "w-d3", host: hostname(), capacity: 4, repos: [repoDir], now, newToken: () => "tok-d3" });
      store.createTask({ id: "T-D3-REV", title: "Claimless review crash" }, now);
      store.createTask({ id: "T-D3-UNC", title: "Unclaimed crash" }, now);
      const revRef = store.refFor("built-in", "T-D3-REV").id;
      const uncRef = store.refFor("built-in", "T-D3-UNC").id;
      store.placeTask(revRef, repoDir);
      store.placeTask(uncRef, repoDir);
      expect(acquire(store, revRef, "w-d3", { now, token: "tok-d3", newLeaseId: () => "lease-d3-active-rev", ttlMs: 300_000 }).ok).toBe(true);
      expect(acquire(store, uncRef, "w-d3", { now, token: "tok-d3", newLeaseId: () => "lease-d3-active-unc", ttlMs: 300_000 }).ok).toBe(true);
      store.raw().prepare("UPDATE task SET state = 'running' WHERE id IN ('T-D3-REV', 'T-D3-UNC')").run();

      const reviewRun = Number(store.handle.prepare(
        "INSERT INTO run(task_ref, lease_id, runner, role, provider, model, started_at) VALUES(?, 'review:42', 'w-d3', 'reviewer', 'claude', 'claude-sonnet-4-6', ?)",
      ).run(revRef, now.toISOString()).lastInsertRowid);
      const unclaimedRun = Number(store.handle.prepare(
        "INSERT INTO run(task_ref, lease_id, runner, role, branch, worktree, provider, model, started_at) VALUES(?, 'unclaimed', 'w-d3', 'builder', 't/d3-unc', ?, 'claude', 'claude-sonnet-4-6', ?)",
      ).run(uncRef, repoDir, now.toISOString()).lastInsertRowid);

      const resRev = retireCrashedRunHost(store, reviewRun, "reviewer host crashed", now);
      expect(resRev.action).toBe("requeued");
      expect(store.getRun(reviewRun)?.outcome).toBe("failed");
      expect(store.getTask("T-D3-REV")?.state).toBe("running");
      expect((store.raw().prepare("SELECT released_at FROM claim WHERE lease_id = 'lease-d3-active-rev'").get() as { released_at: string | null }).released_at).toBeNull();

      const resUnc = retireCrashedRunHost(store, unclaimedRun, "unclaimed host crashed", now);
      expect(resUnc.action).toBe("requeued");
      expect(store.getRun(unclaimedRun)?.outcome).toBe("failed");
      expect(store.getTask("T-D3-UNC")?.state).toBe("running");
      expect((store.raw().prepare("SELECT released_at FROM claim WHERE lease_id = 'lease-d3-active-unc'").get() as { released_at: string | null }).released_at).toBeNull();
    } finally {
      store.close();
    }
  });

  test("Blocker 3 (legacy): tailLegacyRunHost never detaches on shouldHandoff alone and requires confirmed custody acceptance", async () => {
    const stateDir = scratch();
    const dbPath = join(stateDir, "orders.db");
    const repoDir = join(stateDir, "repo");
    mkdirSync(repoDir, { recursive: true, mode: 0o700 });
    const store = openStore(dbPath);
    const now = new Date("2026-12-09T12:00:00.000Z");
    const probe = sandboxAwareProbe();
    const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 10_000)"], { detached: true, stdio: "ignore" });
    try {
      expect(sleeper.pid).toBeDefined();
      const hostPid = sleeper.pid!;
      const hostStarted = probe.start(hostPid)!;
      expect(hostStarted).not.toBeNull();
      register(store, { name: "w-l3", host: hostname(), capacity: 4, repos: [repoDir], now, newToken: () => "tok-l3" });
      store.createTask({ id: "T-L3", title: "Legacy handoff confirmation" }, now);
      const taskRef = store.refFor("built-in", "T-L3").id;
      store.placeTask(taskRef, repoDir);
      expect(acquire(store, taskRef, "w-l3", { now, token: "tok-l3", newLeaseId: () => "lease-l3", ttlMs: 300_000 }).ok).toBe(true);
      const runId = store.startRun({ taskRef, leaseId: "lease-l3", runner: "w-l3", branch: "t/l3", worktree: repoDir, provider: "claude", model: "claude-sonnet-4-6", ...bareLegacy("build", "claude", "claude-sonnet-4-6"), now });
      const hostDir = createRunHostDir(stateDir, runId);
      const specPath = runHostSpecPath(hostDir);
      const specRaw = JSON.stringify({
        v: RUN_HOST_PROTOCOL_VERSION, runId, runtimeDist: join(stateDir, "dist-old"), hostDir,
        transport: "plain", file: process.execPath, args: ["-e", "process.exit(0)"], env: {}, secretEnv: [], owner: `l3-${runId}`,
      });
      writeFileSync(specPath, specRaw, { mode: 0o600 });
      const specDigest = createHash("sha256").update(specRaw).digest("hex");
      const record: RunHostRecord = {
        v: RUN_HOST_PROTOCOL_VERSION, runId, hostDir, specPath, specDigest, runtimeDist: join(stateDir, "dist-old"),
        pid: hostPid, started: hostStarted, role: "builder", provider: "claude", model: null,
        taskRef, taskId: "T-L3", leaseId: "lease-l3", branch: "t/l3", worktree: repoDir,
        phase: "build", lastSeq: 1, createdAt: now.toISOString(),
      };
      writeRunHostRecord(stateDir, record);
      const launch = hostIdentityKey(record);

      // 1) Without confirmHandoff, shouldHandoff alone MUST NOT detach; tail times out instead of detaching.
      await expect(tailLegacyRunHost(stateDir, record, {
        shouldHandoff: () => true,
        probe,
        pollMs: 25,
        deadlineMs: 120,
      })).rejects.toThrow("Timed out tailing legacy run host");

      // 2) With confirmLegacyHandoff in phase "health" (post-restart):
      //    - No receipt -> refuses to detach and keeps draining new events.
      //    - Receipt with supervised: false -> still refuses to detach.
      //    - Receipt with claimed: true, supervised: true from a different boot -> detaches cleanly.
      const wsId = store.workspaceIdentity();
      const healthJournal: RuntimeUpdateJournal = {
        version: 1, id: "upd-l3-health", stateDir, stageDir: join(stateDir, "stage"),
        kind: "update", databaseFile: dbPath,
        from: { version: "0.9.155", dist: join(stateDir, "dist-old") },
        to: { version: PACKAGE_VERSION, dist: join(stateDir, "dist-new") },
        when: "now", at: null, actor: "alex", phase: "health", detail: "", steps: [],
        startedAt: now.toISOString(), updatedAt: now.toISOString(), handoff: true, activation: true,
        custody: [{ runId, lease: "lease-l3", generation: 1, launch, workspace: wsId.id, databaseGeneration: wsId.recoveryGeneration, applied: 1, legacy: true }],
      };
      durableJson(join(stateDir, "toolroll-update.json"), healthJournal);

      let confirmCalls = 0;
      const receiptKey = `host-accepted:${healthJournal.id}:${launch}`;
      const descPid = fakePid(732);
      const outcome = await tailLegacyRunHost(stateDir, record, {
        ...legacyRunHostCustodyCallbacks(store, runId, () => now, record, record.lastSeq),
        shouldHandoff: () => true,
        confirmHandoff: info => {
          confirmCalls += 1;
          if (confirmCalls === 2) {
            appendFileSync(runHostEventsPath(hostDir), `${JSON.stringify({ v: RUN_HOST_PROTOCOL_VERSION, seq: 2, at: now.toISOString(), kind: "descendant", pid: descPid, group: false })}\n`);
            store.handle.prepare("INSERT INTO housekeeping_cursor(key,value,updated_at) VALUES(?,?,?)")
              .run(receiptKey, JSON.stringify({ runner: "w-l3-new", boot: "successor-boot-l3", version: PACKAGE_VERSION, lease: "lease-l3", claimed: true, supervised: false }), now.toISOString());
          } else if (confirmCalls === 4) {
            store.handle.prepare("UPDATE housekeeping_cursor SET value = ? WHERE key = ?")
              .run(JSON.stringify({ runner: "w-l3-new", boot: "successor-boot-l3", version: PACKAGE_VERSION, lease: "lease-l3", claimed: true, supervised: true }), receiptKey);
          }
          return confirmLegacyHandoff(store, stateDir, record, info.lastSeq, now);
        },
        probe,
        pollMs: 25,
        deadlineMs: 4_000,
      });
      expect(outcome).toEqual({ kind: "handed-off", lastSeq: 2 });
      expect(confirmCalls).toBe(4);
      expect(store.serviceCursor(`legacy-host-seq:${runId}:${launch}`)).toBe(2);
      expect(store.handle.prepare("SELECT id FROM run_process WHERE run = ? AND pid = ?").all(runId, descPid)).toHaveLength(1);

      // 3) Pre-restart updater handoff (phase "backing-up"): refused without matching custody obligation,
      //    confirmed and durably recorded once custody holds this exact launch.
      durableJson(join(stateDir, "toolroll-update.json"), { ...healthJournal, id: "upd-l3-stop", phase: "backing-up", custody: [] });
      expect(confirmLegacyHandoff(store, stateDir, record, 2, now)).toBe(false);
      durableJson(join(stateDir, "toolroll-update.json"), { ...healthJournal, id: "upd-l3-stop", phase: "backing-up" });
      expect(confirmLegacyHandoff(store, stateDir, record, 2, now)).toBe(true);
      const handoffRow = store.handle.prepare("SELECT value FROM housekeeping_cursor WHERE key = ?").get(`legacy-host-handoff:${runId}:${launch}`) as { value: string } | undefined;
      expect(handoffRow).toBeDefined();
      expect(JSON.parse(handoffRow!.value)).toMatchObject({ journalId: "upd-l3-stop", lease: "lease-l3", lastSeq: 2 });
    } finally {
      if (sleeper.pid !== undefined) {
        const real = realProcessProbe.start(sleeper.pid);
        if (real !== null) try { process.kill(-sleeper.pid, "SIGKILL"); } catch { /* ignore */ }
      }
      store.close();
    }
  }, 15_000);

  test("Pre-spawn fsync failure resolves appended spawn-reserved with spawn-failed instead of stranding custody", async () => {
    const stateDir = scratch();
    const dbPath = join(stateDir, "orders.db");
    const repoDir = join(stateDir, "repo");
    mkdirSync(repoDir, { recursive: true, mode: 0o700 });
    const store = openStore(dbPath);
    const now = new Date("2026-12-09T12:15:00.000Z");
    try {
      register(store, { name: "w-fsync", host: hostname(), capacity: 4, repos: [repoDir], now, newToken: () => "tok-fsync" });
      for (const [idx, failCalls] of [[1, new Set([2])], [2, new Set([2, 3])]] as const) {
        const taskId = `T-FSYNC-${idx}`;
        const leaseId = `lease-fsync-${idx}`;
        store.createTask({ id: taskId, title: `Pre-spawn fsync failure ${idx}` }, now);
        const taskRef = store.refFor("built-in", taskId).id;
        store.placeTask(taskRef, repoDir);
        expect(acquire(store, taskRef, "w-fsync", { now, token: "tok-fsync", newLeaseId: () => leaseId, ttlMs: 300_000 }).ok).toBe(true);
        const runId = store.startRun({ taskRef, leaseId, runner: "w-fsync", branch: `t/fsync-${idx}`, worktree: repoDir, provider: "claude", model: "claude-sonnet-4-6", ...bareLegacy("build", "claude", "claude-sonnet-4-6"), now });
        const hostDir = createRunHostDir(stateDir, runId);
        const specPath = runHostSpecPath(hostDir);
        const markerFile = join(hostDir, "should-not-exist.txt");
        const spec: RunHostSpec = {
          v: RUN_HOST_PROTOCOL_VERSION,
          runId,
          runtimeDist: join(stateDir, "dist"),
          hostDir,
          transport: "plain",
          file: process.execPath,
          args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, "spawned")`],
          env: {},
          secretEnv: [],
          owner: `fsync-${runId}`,
          processGroup: true,
        };
        const specRaw = JSON.stringify(spec);
        writeFileSync(specPath, specRaw, { mode: 0o600 });
        const specDigest = createHash("sha256").update(specRaw).digest("hex");

        let fsyncCount = 0;
        const exitCode = await runHostProcess(specPath, {
          fsyncFd: () => {
            fsyncCount += 1;
            if (failCalls.has(fsyncCount)) {
              const err = Object.assign(new Error("transient EIO on fsync"), { code: "EIO" });
              throw err;
            }
          },
        });
        expect(exitCode).toBe(1);
        expect(existsSync(markerFile)).toBe(false);
        expect(existsSync(runHostExitPath(hostDir))).toBe(true);

        const lines = readFileSync(runHostEventsPath(hostDir), "utf8").trim().split("\n").map(line => JSON.parse(line) as RunHostEvent);
        expect(lines.map(e => ({ seq: e.seq, kind: e.kind }))).toEqual([
          { seq: 1, kind: "host-started" },
          { seq: 2, kind: "spawn-reserved" },
          { seq: 3, kind: "spawn-failed" },
          { seq: 4, kind: "stderr" },
          { seq: 5, kind: "exited" },
        ]);
        const exitRec = JSON.parse(readFileSync(runHostExitPath(hostDir), "utf8")) as { lastSeq: number; code: number };
        expect(exitRec.lastSeq).toBe(5);
        expect(exitRec.code).toBe(1);

        // Replaying the event log through the custody reducer leaves ZERO open pidless witnesses and unblocks retirement.
        const hostStarted = lines[0]?.kind === "host-started" ? (lines[0].hostStarted ?? "started-fsync") : "started-fsync";
        store.handle.prepare("INSERT INTO housekeeping_cursor(key, value, updated_at) VALUES(?, ?, ?)").run(
          `run_launch:${runId}`,
          JSON.stringify({ phase: "host-launch-started", hostDirName: basename(hostDir), specDigest, pid: process.pid, started: hostStarted }),
          now.toISOString(),
        );
        const launchInfo = { runId, pid: process.pid, started: hostStarted, specDigest };
        const launchDigest = hostIdentityKey(launchInfo);
        const cbs = runHostCustodyCallbacks(store, runId, () => now, launchInfo);
        for (const ev of lines) {
          cbs.applyEvent(ev, () => {
            if (ev.kind === "spawn-reserved") cbs.onSpawnReserved(ev.group, ev.seq);
            else if (ev.kind === "spawn-failed") cbs.onSpawnFailed(ev.seq);
            else if (ev.kind === "agent-spawned") cbs.onAgentSpawn(ev.pid, ev.group, ev.seq);
          });
        }
        const evSeq = Number(store.handle.prepare(
          "INSERT INTO engine_event(kind, run_id, payload_json, created_at) VALUES('run_host.exited', ?, '{}', ?)",
        ).run(runId, now.toISOString()).lastInsertRowid);
        store.handle.prepare("INSERT INTO housekeeping_cursor(key, value, updated_at) VALUES(?, ?, ?)").run(
          `run_host_cursor:${runId}:${launchDigest}`,
          JSON.stringify({ terminal: true, hostSeq: 5, engineEventSeq: evSeq }),
          now.toISOString(),
        );
        cbs.sealExit(5);
        expect(store.openRunProcessCount(runId, now)).toBe(0);
        expect(hostedLeaseHeld(store, leaseId, now)).toBe(false);
        expect(runOccupancyProblem(store, runId, now)).toBeNull();
      }
    } finally {
      store.close();
    }
  });

  test("Blocker 19: createRunHostTracker never signals an unrelated process matched only by events.jsonl timestamp window", async () => {
    const stateDir = scratch();
    const hostDir = join(stateDir, "fake-host");
    mkdirSync(hostDir, { recursive: true, mode: 0o700 });
    const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 10_000)"], { detached: true, stdio: "ignore" });
    try {
      expect(unrelated.pid).toBeDefined();
      const unrelatedPid = unrelated.pid!;
      const unrelatedStart = realProcessProbe.start(unrelatedPid);
      expect(unrelatedStart).not.toBeNull();
      // Place unrelated PID inside a dead host's events.jsonl with a current timestamp (inside the old 10s window).
      writeFileSync(
        join(hostDir, "events.jsonl"),
        `${JSON.stringify({ v: RUN_HOST_PROTOCOL_VERSION, seq: 1, at: new Date().toISOString(), kind: "agent-spawned", pid: unrelatedPid, group: true })}\n`,
        { mode: 0o600 },
      );
      const tracker = createRunHostTracker();
      tracker.track({ pid: fakePid(739), started: "dead-host-identity", hostDir });
      await tracker.cleanup();
      expect(realProcessProbe.exists(unrelatedPid)).not.toBe("absent");
      expect(realProcessProbe.start(unrelatedPid)).toBe(unrelatedStart);
    } finally {
      if (unrelated.pid !== undefined) {
        const real = realProcessProbe.start(unrelated.pid);
        if (real !== null) try { process.kill(-unrelated.pid, "SIGKILL"); } catch { /* ignore */ }
      }
    }
  });

  test("Blocker 11: operator stop is forwarded to engine-owned hosts while behind updateActivationGated", async () => {
    const stateDir = scratch();
    const repoDir = join(stateDir, "repo");
    const wtDir = join(stateDir, "wt");
    const distDir = join(stateDir, "dist");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(wtDir, { recursive: true });
    mkdirSync(distDir, { recursive: true });
    const dbPath = join(stateDir, "orders.db");
    const store = openStore(dbPath);
    const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 10_000)"], { detached: true, stdio: "ignore" });
    let stopFlag = false;
    try {
      const hostPid = sleeper.pid!;
      const hostStarted = realProcessProbe.start(hostPid)!;
      const t0 = new Date("2026-12-08T00:00:00.000Z");
      const tSwitch = new Date("2026-12-08T00:01:00.000Z");
      const tAdopt = new Date("2026-12-08T00:02:00.000Z");
      const op = addApprover(store, "alex", t0);
      if (!op.ok) throw Error("addApprover");
      register(store, { name: "w-eng-stop", host: hostname(), capacity: 4, repos: [repoDir], now: tAdopt, newToken: () => "tok-eng-stop" });
      store.createTask({ id: "T-ENG-STOP-1", title: "Engine gated stop" }, t0);
      const taskRef = store.refFor("built-in", "T-ENG-STOP-1").id;
      store.placeTask(taskRef, repoDir);
      const claim = acquire(store, taskRef, "w-eng-stop", { token: "tok-eng-stop", now: t0, ttlMs: 3_600_000, newLeaseId: () => "lease-eng-stop-1" });
      if (!claim.ok) throw Error(`acquire: ${JSON.stringify(claim)}`);
      store.raw().prepare("UPDATE task SET state = 'running' WHERE id = 'T-ENG-STOP-1'").run();
      store.saveWorktree({ path: wtDir, repo: repoDir, branch: "task/eng-stop-1", runner: "w-eng-stop", taskRef, createdAt: t0.toISOString(), leasedAt: t0.toISOString(), releasedAt: null, verified: true });
      const runId = store.startRun({
        taskRef, leaseId: "lease-eng-stop-1", runner: "w-eng-stop", branch: "task/eng-stop-1", worktree: wtDir,
        provider: "claude", model: "claude-sonnet-4-6", ...bareLegacy("build", "claude", "claude-sonnet-4-6"), now: t0,
      });
      const hostDir = createRunHostDir(stateDir, runId);
      const specPath = runHostSpecPath(hostDir);
      const specRaw = JSON.stringify({
        v: RUN_HOST_PROTOCOL_VERSION, runId, runtimeDist: distDir, hostDir, transport: "plain",
        file: process.execPath, args: ["-e", "process.exit(0)"], env: {}, secretEnv: [], owner: `eng-${runId}`,
      });
      writeFileSync(specPath, specRaw, { mode: 0o600 });
      const specDigest = createHash("sha256").update(specRaw).digest("hex");
      const record: RunHostRecord = {
        v: RUN_HOST_PROTOCOL_VERSION, runId, hostDir, specPath, specDigest, runtimeDist: distDir,
        pid: hostPid, started: hostStarted, role: "builder", provider: "claude", model: "claude-sonnet-4-6",
        taskRef, taskId: "T-ENG-STOP-1", leaseId: "lease-eng-stop-1", branch: "task/eng-stop-1",
        worktree: wtDir, phase: "build", lastSeq: 1, createdAt: t0.toISOString(),
      };
      writeRunHostRecord(stateDir, record);
      // Mark engine-owned durable launch binding in housekeeping_cursor (`run_launch:<runId>`).
      store.handle.prepare("INSERT INTO housekeeping_cursor(key, value, updated_at) VALUES(?, ?, ?)").run(
        `run_launch:${runId}`,
        JSON.stringify({ phase: "host-launch-started", hostDirName: basename(hostDir), specDigest, pid: hostPid, started: hostStarted }),
        t0.toISOString(),
      );
      expect(isEngineOwnedHost(store, runId)).toBe(true);
      const launchDigest = hostIdentityKey(record);
      const wsId = store.workspaceIdentity();
      const journal: RuntimeUpdateJournal = {
        version: 1, id: "upd-eng-stop-gated", stateDir, stageDir: join(stateDir, "stage"), kind: "update",
        databaseFile: dbPath, from: { version: "0.9.157", dist: join(stateDir, "dist-old") },
        to: { version: PACKAGE_VERSION, dist: distDir }, when: "now", at: null, actor: "alex",
        phase: "health", detail: "", steps: [], startedAt: tSwitch.toISOString(), updatedAt: tSwitch.toISOString(),
        activation: true, timing: { stoppedAt: tSwitch.toISOString() },
        custody: [{ runId, lease: "lease-eng-stop-1", generation: 1, launch: launchDigest, workspace: wsId.id, databaseGeneration: wsId.recoveryGeneration, applied: 0 }],
      };
      durableJson(join(stateDir, "toolroll-update.json"), journal);

      const stopCalls: Array<{ path: string; body: unknown }> = [];
      setActiveEngineClient({
        async request<T>(method: string, path: string, body?: unknown) {
          if (method === "POST" && path === "/v1/supervise/reconcile") {
            return { status: 200, body: { runs: [{ runId, started: hostStarted, specDigest, pid: hostPid, status: "alive" }] } as T };
          }
          if (method === "POST" && path === `/v1/supervise/runs/${runId}/stop`) {
            stopCalls.push({ path, body });
            return { status: 200, body: { ok: true, runId } as T };
          }
          return { status: 404, body: {} as T };
        },
        onEvent() { return () => {}; },
      });
      try {
        const adoption = await adoptStartupRunsForRepo(store, {
          stateDir, repo: repoDir, runner: "w-eng-stop", token: "tok-eng-stop", incarnation: "inc-new",
          pool: join(stateDir, "pool"), evidenceRoot: join(stateDir, "evidence"),
          clock: () => tAdopt, shouldStop: () => stopFlag, shouldHandoff: () => false,
          hostProbe: realProcessProbe, progress: () => {},
        });
        const receiptKey = `host-accepted:${journal.id}:${launchDigest}`;
        const deadline = Date.now() + 5_000;
        let receiptRow: { value: string } | undefined;
        while (Date.now() < deadline) {
          receiptRow = store.handle.prepare("SELECT value FROM housekeeping_cursor WHERE key = ?").get(receiptKey) as { value: string } | undefined;
          if (receiptRow !== undefined) break;
          await new Promise(r => setTimeout(r, 25)); // guard: bound poll waiting for engine host-accepted receipt
        }
        expect(receiptRow).toBeDefined();

        // While activation gate is still up, operator stops the run -> engine stop endpoint MUST be called!
        const stopReq = requestTaskStop(store, { taskId: "T-ENG-STOP-1", runId, by: "alex", via: "cli" }, tAdopt);
        expect(stopReq.ok).toBe(true);
        const stopDeadline = Date.now() + 2_500;
        while (Date.now() < stopDeadline && stopCalls.length === 0) {
          await new Promise(r => setTimeout(r, 25)); // guard: bound poll waiting for gated engine stop forward
        }
        expect(stopCalls).toHaveLength(1);
        expect(stopCalls[0]!.body).toMatchObject({
          launchKey: `run_host_cursor:${runId}:${launchDigest}`,
          reason: "stopped by alex",
          mode: "safe-point",
        });
        stopFlag = true;
        await Promise.race([
          Promise.all(adoption.tasks),
          new Promise<never>((_, rej) => setTimeout(() => rej(Error("timed out stopping engine gated adoption job")), 5_000)), // guard: bound stop wait
        ]);
      } finally {
        setActiveEngineClient(null);
      }
    } finally {
      stopFlag = true;
      if (sleeper.pid !== undefined) {
        const real = realProcessProbe.start(sleeper.pid);
        if (real !== null) try { process.kill(-sleeper.pid, "SIGKILL"); } catch { /* ignore */ }
      }
      store.close();
    }
  }, 20_000);

  test("probeGroupExitState treats EPERM with unknown process start (null) as unknown, never as proof of exit", () => {
    const eperm = () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); };
    const esrch = () => { throw Object.assign(new Error("ESRCH"), { code: "ESRCH" }); };
    const ok = () => {};

    // EPERM with unknown start (null) is UNKNOWN — never proof of exit.
    expect(probeGroupExitState(12345, "2026-12-10T00:00:00Z", eperm, () => null)).toBe("unknown");
    // EPERM with same start or missing baseline is UNKNOWN.
    expect(probeGroupExitState(12345, "2026-12-10T00:00:00Z", eperm, () => "2026-12-10T00:00:00Z")).toBe("unknown");
    expect(probeGroupExitState(12345, null, eperm, () => "2026-12-10T00:05:00Z")).toBe("unknown");
    // EPERM with a known, different start proves PID/PGID reuse (exited).
    expect(probeGroupExitState(12345, "2026-12-10T00:00:00Z", eperm, () => "2026-12-10T00:05:00Z")).toBe("exited");
    // ESRCH always proves exit.
    expect(probeGroupExitState(12345, "2026-12-10T00:00:00Z", esrch, () => null)).toBe("exited");
    // Signal 0 success matches the adjacent comparison: null stays alive, known different start proves exited.
    expect(probeGroupExitState(12345, "2026-12-10T00:00:00Z", ok, () => null)).toBe("alive");
    expect(probeGroupExitState(12345, "2026-12-10T00:00:00Z", ok, () => "2026-12-10T00:05:00Z")).toBe("exited");
  });
});
