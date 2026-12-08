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
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { MessageChannel } from "node:worker_threads";
import { afterEach, describe, expect, test } from "vitest";
import {
  bridgeEngineToPort,
  EngineRoleClient,
  PortEngineChannel,
  proveRunAbsentViaEngine,
  proveRunnerHolderGoneViaEngine,
  registerRunHostLaunch,
  spawnEngine,
  type RolePushEvent,
  type SpawnedEngine,
} from "./engine-launch.js";
import {
  createRunHostDir,
  inspectRunHost,
  RUN_HOST_PROTOCOL_VERSION,
  runHostStopPath,
  spawnRunHost,
  superviseRunHost,
  writeRunHostRecord,
  type RunHostEvent,
  type RunHostRecord,
} from "./run-host.js";
import {
  credentialDigest,
  processStart,
  runnerProcessFile,
  sealRunnerProcessRecord,
  writeRunnerProcessRecord,
  type RunnerProcessRecord,
} from "./runner-process.js";
import { register } from "./runner.js";
import { openStore } from "./store.js";
import { createRunHostTracker, sandboxAwareProbe, waitForHostExit } from "../test/toolroll-update-kit.js";

const dirs: string[] = [];
const engines: { engine: SpawnedEngine; clients: EngineRoleClient[] }[] = [];
const hosts = createRunHostTracker();

function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tr-s2-sup-")));
  chmodSync(dir, 0o700);
  dirs.push(dir);
  return dir;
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

function makeRecord(stateDir: string, runId: number, hostDir: string, spawned: ReturnType<typeof spawnRunHost>): RunHostRecord {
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
        v: RUN_HOST_PROTOCOL_VERSION,
        runId,
        runtimeDist: join(stateDir, "dist"),
        hostDir,
        transport: "plain",
        file: process.execPath,
        args: ["-e", "process.stdout.write('SECRET_AGENT_STDOUT_LINE\\n'); process.stderr.write('SECRET_AGENT_STDERR_LINE\\n'); process.exit(0);"],
        cwd: stateDir,
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
        secretEnv: [],
        owner: "s2-test-501",
        processGroup: true,
        timeoutMs: 10_000,
      }, { probe });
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

      spawned.releaseGate();

      const execSeen: RunHostEvent[] = [];
      const outcome = await superviseRunHost(stateDir, record, {
        engine: executorClient,
        deadlineMs: 12_000,
        onEvent: ev => execSeen.push(ev),
      });
      expect(outcome.kind).toBe("exited");
      if (outcome.kind !== "exited") throw Error("expected exited");
      expect(outcome.exit.code).toBe(0);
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
      v: RUN_HOST_PROTOCOL_VERSION,
      runId,
      runtimeDist: join(stateDir, "dist"),
      hostDir,
      transport: "plain",
      file: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      cwd: stateDir,
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
      secretEnv: [],
      owner: "s2-test-502",
      processGroup: true,
      timeoutMs: 15_000,
    }, { probe });
    hosts.track({ pid: spawned.pid, started: spawned.started, hostDir }, probe);
    const record = makeRecord(stateDir, runId, hostDir, spawned);
    writeRunHostRecord(stateDir, record);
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
      v: RUN_HOST_PROTOCOL_VERSION,
      runId,
      runtimeDist: join(stateDir, "dist"),
      hostDir,
      transport: "plain",
      file: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      cwd: stateDir,
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
      secretEnv: [],
      owner: "s2-test-503",
      processGroup: true,
      timeoutMs: 15_000,
    }, { probe });
    hosts.track({ pid: spawned.pid, started: spawned.started, hostDir }, probe);
    const record = makeRecord(stateDir, runId, hostDir, spawned);
    writeRunHostRecord(stateDir, record);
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
});
