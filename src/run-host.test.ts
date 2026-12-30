import { afterEach, describe, expect, test, vi } from "vitest";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { DEFAULT_TIMEOUT_MS } from "./exec.js";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createRunHostDir,
  distSupportsAdopt,
  distSupportsClaudePipe,
  distSupportsCustodyReceipts,
  drainLegacyRunHostEvents,
  inspectRunHost,
  isCredentialEnvName,
  liveRunHostRuntimes,
  parseRunHostSpec,
  readRunHostExit,
  readRunHostRecord,
  readRunHostSpec,
  RUN_HOST_PROTOCOL_VERSION,
  runHostEventsPath,
  runHostExitPath,
  runHostProcess,
  runHostSpecPath,
  spawnRunHost,
  superviseRunHost,
  writeRunHostRecord,
  writeRunHostSpec,
  writeRunHostStop,
  type RunHostEvent,
  type RunHostRecord,
  type RunHostSpec,
} from "./run-host.js";
import { OwnEngine } from "./engine-launch.js";
import { openStore } from "./store.js";
import { processGone, realProcessProbe } from "./runner-process.js";
import { withoutLeadTokenEnv } from "./names.js";
import { createRunHostTracker, hostGuard, pollUntil, sandboxAwareProbe, waitForHostExit } from "../test/toolroll-update-kit.js";

const dirs: string[] = [];
const hosts = createRunHostTracker();
function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "toolroll-run-host-test-")));
  chmodSync(dir, 0o700);
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await hosts.cleanup();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("detached run host (src/run-host.ts)", () => {
  test("output survives the parent exiting and the host can be adopted and supervised to completion", async () => {
    const stateDir = scratch();
    openStore(join(stateDir, "orders.db")).close();
    const runId = 101;
    const runtimeDist = join(stateDir, "fake-dist-v1");
    mkdirSync(runtimeDist, { recursive: true });
    const markerFile = join(stateDir, "checkout", "work-output.txt");
    const runHostModule = fileURLToPath(new URL("./run-host.ts", import.meta.url));
    const tsxImport = import.meta.resolve("tsx");

    // Launch a short-lived parent process that spawns the detached run host, records its host record,
    // opens the gate, and exits immediately while the agent is still working.
    const agentCode = `const fs = require('fs'); setTimeout(() => { fs.writeFileSync(${JSON.stringify(markerFile)}, 'survived-parent-exit'); process.stdout.write('hello-after-parent-exit\\n'); process.exit(0); }, 350);`;
    const useFallbackProbe = realProcessProbe.start(process.pid) === null;
    const parentScript = `
      import { createRunHostDir, spawnRunHost, writeRunHostRecord } from ${JSON.stringify(runHostModule)};
      const stateDir = ${JSON.stringify(stateDir)};
      const runId = ${runId};
      const hostDir = createRunHostDir(stateDir, runId);
      const spec = {
        ...${JSON.stringify(hostGuard(stateDir))},
        v: 1,
        runId,
        runtimeDist: ${JSON.stringify(runtimeDist)},
        hostDir,
        transport: "plain",
        file: process.execPath,
        args: ["-e", ${JSON.stringify(agentCode)}],
        env: { PATH: process.env.PATH || "/usr/bin:/bin" },
        secretEnv: ["HOST_SECRET_TEST"],
        owner: "test-run-101",
        processGroup: true,
        timeoutMs: 10_000,
      };
      const probe = ${useFallbackProbe}
        ? { exists: (pid) => { try { process.kill(pid, 0); return "present"; } catch (e) { return e.code === "ESRCH" ? "absent" : "present"; } }, start: () => "2026-12-06T00:00:00.000Z" }
        : undefined;
      const spawned = spawnRunHost(spec, { secrets: { HOST_SECRET_TEST: "secret-val" }, ...(probe ? { probe } : {}) });
      writeRunHostRecord(stateDir, {
        v: 1,
        runId,
        hostDir,
        specPath: spawned.specPath,
        specDigest: spawned.specDigest,
        runtimeDist: spec.runtimeDist,
        pid: spawned.pid,
        started: spawned.started,
        role: "builder",
        provider: "claude",
        model: null,
        taskRef: 1,
        taskId: "t-1",
        leaseId: "lease-1",
        branch: "task/t-1",
        worktree: null,
        phase: "build",
        lastSeq: 0,
        createdAt: new Date().toISOString(),
      });
      spawned.releaseGate();
      process.exit(0);
    `;
    const parent = spawnSync(process.execPath, ["--import", tsxImport, "--input-type=module", "-e", parentScript], {
      encoding: "utf8",
      env: withoutLeadTokenEnv(process.env),
      timeout: 15_000,
    });
    expect(parent.status, parent.stderr).toBe(0);

    const probe = sandboxAwareProbe();
    // Parent is now completely gone. Inspect and adopt the surviving host.
    const record = readRunHostRecord(stateDir, runId);
    hosts.track(record, probe);
    expect(record).not.toBeNull();
    const inspected = inspectRunHost(stateDir, runId, probe);
    expect(["alive", "exited"]).toContain(inspected.status);

    // Verify runtimeDist is protected from pruning while alive.
    if (inspected.status === "alive") {
      expect(liveRunHostRuntimes(stateDir, probe)).toContain(runtimeDist);
    }

    // Secrets were never written into spec.json.
    const rawSpec = readFileSync(record!.specPath, "utf8");
    expect(rawSpec).not.toContain("secret-val");

    const tailed = await superviseRunHost(stateDir, record!, { deadlineMs: 12_000 });
    expect(tailed.kind).toBe("exited");
    if (tailed.kind === "exited") {
      expect(tailed.exit.code).toBe(0);
      expect(tailed.exit.stdout).toContain("hello-after-parent-exit");
      expect(tailed.exit.stopped).toBe(false);
    }
    expect(readFileSync(markerFile, "utf8")).toBe("survived-parent-exit");
    expect(await waitForHostExit(record!, probe, 5_000)).toBe(true);
    // Once exited, inspectRunHost returns "exited" and liveRunHostRuntimes no longer locks it.
    expect(inspectRunHost(stateDir, runId, probe).status).toBe("exited");
    expect(liveRunHostRuntimes(stateDir, probe)).toEqual([]);
  });

  test("supervising an exited host from any initialAfterSeq is idempotent by sequence number", async () => {
    const stateDir = scratch();
    openStore(join(stateDir, "orders.db")).close();
    const runId = 102;
    const hostDir = createRunHostDir(stateDir, runId);
    const probe = sandboxAwareProbe();
    const spawned = spawnRunHost({
      ...hostGuard(stateDir),
      v: 1,
      runId,
      runtimeDist: join(stateDir, "dist"),
      hostDir,
      transport: "plain",
      file: process.execPath,
      args: ["-e", "process.stdout.write('idempotent-replay\\n'); process.exit(0);"],
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
      secretEnv: [],
      owner: "test-replay-102",
      processGroup: true,
      timeoutMs: 10_000,
    }, { probe });
    hosts.track({ pid: spawned.pid, started: spawned.started, hostDir }, probe);
    const rec: RunHostRecord = {
      v: 1,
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
      taskId: "t-102",
      leaseId: "l-102",
      branch: null,
      worktree: null,
      phase: "build",
      lastSeq: 0,
      createdAt: new Date().toISOString(),
    };
    writeRunHostRecord(stateDir, rec);
    spawned.releaseGate();

    const firstSeen: RunHostEvent[] = [];
    const first = await superviseRunHost(stateDir, rec, {
      deadlineMs: 12_000,
      onEvent: ev => firstSeen.push(ev),
    });
    expect(first.kind).toBe("exited");
    const diskEvents = readFileSync(join(hostDir, "events.jsonl"), "utf8")
      .split("\n")
      .filter(line => line.trim().length > 0)
      .map(line => JSON.parse(line) as RunHostEvent);
    expect(firstSeen).toEqual(diskEvents);
    expect(firstSeen.map(e => e.kind)).toContain("host-started");
    expect(firstSeen.map(e => e.kind)).toContain("agent-spawned");
    expect(firstSeen.some(e => e.kind === "stdout" && e.data.includes("idempotent-replay\n"))).toBe(true);
    expect(firstSeen[firstSeen.length - 1]?.kind).toBe("exited");
    expect(first.lastSeq).toBe(diskEvents[diskEvents.length - 1]!.seq);

    // Re-supervising from `first.lastSeq` replays zero duplicate events (rollback/restart idempotency).
    const replayAtEnd: RunHostEvent[] = [];
    const second = await superviseRunHost(stateDir, rec, {
      deadlineMs: 12_000,
      onEvent: ev => replayAtEnd.push(ev),
    }, first.lastSeq);
    expect(second.kind).toBe("exited");
    expect(replayAtEnd).toEqual([]);
    expect(second.lastSeq).toBe(first.lastSeq);

    // Re-supervising from seq 1 delivers strictly seq > 1 matching the independent producer log.
    const replayFromOne: RunHostEvent[] = [];
    const third = await superviseRunHost(stateDir, rec, {
      deadlineMs: 12_000,
      onEvent: ev => replayFromOne.push(ev),
    }, 1);
    expect(third.kind).toBe("exited");
    expect(replayFromOne).toEqual(diskEvents.filter(e => e.seq > 1));
  });

  test("refuses an unknown protocol version in spec parsing, inspection, and host process", async () => {
    const stateDir = scratch();
    const hostDir = createRunHostDir(stateDir, 202);
    const badSpecPath = runHostSpecPath(hostDir);
    const badSpec = {
      v: RUN_HOST_PROTOCOL_VERSION + 98,
      runId: 202,
      runtimeDist: "/tmp/dist",
      hostDir,
      transport: "plain",
      file: process.execPath,
      args: ["-e", "process.exit(0)"],
      env: {},
      secretEnv: [],
      owner: "test-202",
    };
    const badSpecRaw = JSON.stringify(badSpec);
    writeFileSync(badSpecPath, badSpecRaw, { mode: 0o600 });

    const parsed = parseRunHostSpec(badSpec);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toBe("unsupported-version");

    const fromDisk = readRunHostSpec(badSpecPath);
    expect(fromDisk.ok).toBe(false);
    if (!fromDisk.ok) expect(fromDisk.reason).toBe("unsupported-version");

    const rec: RunHostRecord = {
      v: 1,
      runId: 202,
      hostDir,
      specPath: badSpecPath,
      specDigest: "0".repeat(64),
      runtimeDist: "/tmp/dist",
      pid: process.pid,
      started: "2026-12-06T00:00:00.000Z",
      role: "builder",
      provider: "claude",
      model: null,
      taskRef: 1,
      taskId: "t-202",
      leaseId: "l-202",
      branch: null,
      worktree: null,
      phase: "build",
      lastSeq: 0,
      createdAt: new Date().toISOString(),
    };
    // Mismatched digest fails closed as storage-error even when spec has v: 99.
    writeRunHostRecord(stateDir, rec);
    expect(inspectRunHost(stateDir, 202).status).toBe("storage-error");

    // Matching digest with genuine future protocol version returns unsupported-version.
    const matchingDigest = createHash("sha256").update(badSpecRaw).digest("hex");
    writeRunHostRecord(stateDir, { ...rec, specDigest: matchingDigest });
    const inspected = inspectRunHost(stateDir, 202);
    expect(inspected.status).toBe("unsupported-version");

    const exitCode = await runHostProcess(badSpecPath, { gated: false });
    expect(exitCode).toBe(65);
    expect(readRunHostExit(hostDir)).toBeNull();
  });

  test("stop file asks a running host for a safe-point stop and writes exit.json with stopped=true", async () => {
    const stateDir = scratch();
    openStore(join(stateDir, "orders.db")).close();
    const runId = 303;
    const hostDir = createRunHostDir(stateDir, runId);
    const spec: RunHostSpec = {
      ...hostGuard(stateDir),
      v: 1,
      runId,
      runtimeDist: join(stateDir, "dist"),
      hostDir,
      transport: "plain",
      file: process.execPath,
      args: ["-e", "setTimeout(() => process.exit(0), 20_000);"],
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
      secretEnv: [],
      owner: "test-stop-303",
      processGroup: true,
      timeoutMs: 12_000,
    };
    const probe = sandboxAwareProbe();
    const spawned = spawnRunHost(spec, { probe });
    hosts.track({ pid: spawned.pid, started: spawned.started, hostDir }, probe);
    const rec: RunHostRecord = {
      v: 1,
      runId,
      hostDir,
      specPath: spawned.specPath,
      specDigest: spawned.specDigest,
      runtimeDist: spec.runtimeDist,
      pid: spawned.pid,
      started: spawned.started,
      role: "builder",
      provider: "claude",
      model: null,
      taskRef: 1,
      taskId: "t-303",
      leaseId: "l-303",
      branch: null,
      worktree: null,
      phase: "build",
      lastSeq: 0,
      createdAt: new Date().toISOString(),
    };
    writeRunHostRecord(stateDir, rec);
    spawned.releaseGate();

    // Wait for agent-spawned event, then request a safe-point stop via the stop file.
    // Fallback bound ensures the stop file is still written if agent-spawned is delayed.
    let agentSpawned = false;
    // guard: bound fallback stop ceiling so the test never waits indefinitely if agent-spawned is missed
    const fallbackStopAt = Date.now() + 4_000;
    const tailed = await superviseRunHost(stateDir, rec, {
      controlPollMs: 30,
      deadlineMs: 10_000,
      onAgentSpawn: () => {
        agentSpawned = true;
      },
      shouldStopRun: () => (agentSpawned || Date.now() >= fallbackStopAt ? "safe-point stop test" : null),
    });
    expect(tailed.kind).toBe("exited");
    if (tailed.kind === "exited") {
      expect(tailed.exit.stopped).toBe(true);
    }
    expect(readRunHostExit(hostDir)).not.toBeNull();
    expect(await waitForHostExit(rec, probe, 5_000)).toBe(true);
    expect(processGone({ pid: rec.pid, role: "worker", started: rec.started }, probe)).toBe(true);
  });

  test("superviseRunHost honors optional deadlineMs and AbortSignal without hanging", async () => {
    const stateDir = scratch();
    openStore(join(stateDir, "orders.db")).close();
    const hostDir = createRunHostDir(stateDir, 304);
    const { specPath, digest } = writeRunHostSpec({
      v: RUN_HOST_PROTOCOL_VERSION,
      runId: 304,
      runtimeDist: join(stateDir, "dist"),
      hostDir,
      transport: "plain",
      file: process.execPath,
      args: ["-e", "process.exit(0)"],
      env: {},
      secretEnv: [],
      owner: "test-304",
    });
    const started = realProcessProbe.start(process.pid)!;
    const rec: RunHostRecord = {
      v: 1,
      runId: 304,
      hostDir,
      specPath,
      specDigest: digest,
      runtimeDist: join(stateDir, "dist"),
      pid: process.pid,
      started,
      role: "builder",
      provider: "claude",
      model: null,
      taskRef: 1,
      taskId: "t-304",
      leaseId: "l-304",
      branch: null,
      worktree: null,
      phase: "build",
      lastSeq: 0,
      createdAt: new Date().toISOString(),
    };
    writeRunHostRecord(stateDir, rec);
    const engine = await OwnEngine.start({ stateDir, dbPath: join(stateDir, "orders.db") });
    try {
      await expect(
        superviseRunHost(stateDir, rec, { engine, controlPollMs: 25, deadlineMs: 120 }),
      ).rejects.toThrow(/Timed out supervising run host #304/);

      const ac = new AbortController();
      ac.abort();
      await expect(
        superviseRunHost(stateDir, rec, { engine, controlPollMs: 25, signal: ac.signal }),
      ).rejects.toThrow(/Aborted supervising run host #304/);
    } finally {
      await engine.stop();
    }
  });

  test("the host receives Claude’s sign-in only through the gated pipe on a Mac", async () => {
    const state = scratch(), hostDir = createRunHostDir(state, 72);
    const token = "alder-fixture-access";
    const proof = createHash("sha256").update(token).digest("hex");
    const probe = sandboxAwareProbe(), tracker = createRunHostTracker(probe);
    const host = spawnRunHost({
      v: 1, runId: 72, runtimeDist: state, hostDir, transport: "claude-stream-jsonl", file: "claude",
      args: [], env: {}, secretEnv: [], owner: "alder", processGroup: true,
    }, {
      probe, secrets: { CLAUDE_CODE_OAUTH_TOKEN: token },
      command: () => ({ file: process.execPath, args: ["--input-type=module", "-e", `
        import { renameSync, writeFileSync } from "node:fs";
        import { createHash } from "node:crypto";
        import { readClaudePipe } from "${new URL("../dist/claude-pipe.js", import.meta.url).href}";
        let gate = "";
        for await (const chunk of process.stdin) gate += chunk;
        const mac = process.platform === "darwin";
        const env = process.env.CLAUDE_CODE_OAUTH_TOKEN;
        const value = mac ? await readClaudePipe(3) : env;
        const safe = (!mac || env === undefined && JSON.parse(gate).claudePipe === true)
          && value && createHash("sha256").update(value).digest("hex") === "${proof}";
        writeFileSync("receipt.part", safe ? "ok" : "failed");
        renameSync("receipt.part", "receipt");
      `] }),
    });
    tracker.track({ pid: host.pid, started: host.started, hostDir });
    try {
      host.releaseGate();
      await pollUntil(() => existsSync(join(hostDir, "receipt")));
      expect(readFileSync(join(hostDir, "receipt"), "utf8")).toBe("ok");
      expect(readFileSync(host.specPath, "utf8").includes(token)).toBe(false);
    } finally { await tracker.cleanup(); }
  });

  test.each(["oversized", "unfinished"])("the host closes an %s Claude pipe and rejects partial input", async mode => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import { readClaudePipe } from "${new URL("../dist/claude-pipe.js", import.meta.url).href}";
      import { fstatSync } from "node:fs";
      if (await readClaudePipe(3) !== null) process.exit(1);
      try { fstatSync(3); process.exit(2); } catch {}
    `], { stdio: ["ignore", "ignore", "ignore", "pipe"], cwd: scratch() });
    const code = new Promise((resolve, reject) => { child.once("exit", resolve); child.once("error", reject); });
    const pipe = child.stdio[3] as Socket;
    pipe.on("error", () => {});
    if (mode === "oversized") pipe.end("x".repeat(8193));
    else pipe.write("partial");
    try { expect(await code).toBe(0); }
    finally { pipe.destroy(); child.kill(); }
  });

  test("distSupportsAdopt and distSupportsCustodyReceipts read capabilities.json strictly", () => {
    const dir = scratch();
    expect(distSupportsAdopt(dir)).toBe(false);
    expect(distSupportsCustodyReceipts(dir)).toBe(false);
    // 0.9.155 capability file: adopts run hosts but does not emit Slice-2 custody receipts.
    writeFileSync(join(dir, "capabilities.json"), JSON.stringify({ v: 1, adoptRunHost: true, runHostProtocol: [1] }));
    expect(distSupportsAdopt(dir)).toBe(true);
    expect(distSupportsCustodyReceipts(dir)).toBe(false);
    // Slice-2 capability file: adopts run hosts and emits per-launch custody receipts.
    writeFileSync(join(dir, "capabilities.json"), JSON.stringify({ v: 1, adoptRunHost: true, custodyReceipts: true, runHostProtocol: [1] }));
    expect(distSupportsAdopt(dir)).toBe(true);
    expect(distSupportsCustodyReceipts(dir)).toBe(true);
    expect(distSupportsClaudePipe(dir)).toBe(false);
    writeFileSync(join(dir, "capabilities.json"), JSON.stringify({ v: 1, claudePipe: true }));
    expect(distSupportsClaudePipe(dir)).toBe(true);
    writeFileSync(join(dir, "capabilities.json"), JSON.stringify({ v: 1, adoptRunHost: false, custodyReceipts: true }));
    expect(distSupportsAdopt(dir)).toBe(false);
    expect(distSupportsCustodyReceipts(dir)).toBe(false);
  });

  test("superviseRunHost rejects identity-less container-empty events while legacy drainLegacyRunHostEvents accepts them", async () => {
    const stateDir = scratch();
    const runId = 319;
    const hostDir = createRunHostDir(stateDir, runId);
    const specDigest = "d".repeat(64);
    const started = "2026-12-08T12:00:00.000Z";
    const rec: RunHostRecord = {
      v: RUN_HOST_PROTOCOL_VERSION,
      runId,
      hostDir,
      specPath: runHostSpecPath(hostDir),
      specDigest,
      runtimeDist: join(stateDir, "dist"),
      pid: 424319,
      started,
      role: "builder",
      provider: "claude",
      model: null,
      taskRef: 1,
      taskId: "t-319",
      leaseId: "l-319",
      branch: null,
      worktree: null,
      phase: "build",
      lastSeq: 0,
      createdAt: started,
    };
    const events = [
      { seq: 1, event: { v: 1, seq: 1, at: started, kind: "host-started", hostPid: rec.pid, hostStarted: started } },
      { seq: 2, event: { v: 1, seq: 2, at: started, kind: "container-empty" } },
      { seq: 3, event: { v: 1, seq: 3, at: started, kind: "exited", code: 0, timedOut: false, notFound: false, stopped: false, stoppedByPlane: false } },
    ];
    let engineEmptyCalls = 0;
    await expect(superviseRunHost(stateDir, rec, {
      engine: {
        async request<T>(method: "GET" | "POST" | "DELETE", path: string): Promise<{ status: number; body: T }> {
          if (method === "POST" && (path.endsWith("/launch") || path.endsWith("/ack"))) return { status: 200, body: { ok: true } as T };
          if (method === "GET" && path.includes("/events")) {
            const afterSeq = Number(new URL(`http://x${path}`).searchParams.get("afterSeq") ?? "0");
            return { status: 200, body: { runId, summary: { runId, lastSeq: 3, status: "exited" }, events: events.filter(e => e.seq > afterSeq) } as T };
          }
          if (method === "GET" && path.endsWith("/exit")) {
            return {
              status: 200,
              body: {
                v: 1, runId, hostPid: rec.pid, hostStarted: started, specDigest,
                code: 0, timedOut: false, notFound: false, stopped: false, stoppedByPlane: false,
                stdout: "", stderr: "", sessionId: null, lastSeq: 3, egressCounts: null, finishedAt: started, error: null,
              } as T,
            };
          }
          return { status: 404, body: {} as T };
        },
        onEvent() { return () => {}; },
      },
      deadlineMs: 300,
      onContainerEmpty: () => {
        engineEmptyCalls += 1;
      },
    })).rejects.toThrow(/Timed out supervising run host/);
    expect(engineEmptyCalls).toBe(0);

    // Pre-engine 0.9.155 hosts remain on the legacy drain/tail path, which accepts identity-less container-empty events.
    writeFileSync(
      runHostEventsPath(hostDir),
      events.map(e => JSON.stringify(e.event)).join("\n") + "\n",
      { mode: 0o600 },
    );
    let legacyEmptyCalls = 0;
    const lastSeq = drainLegacyRunHostEvents(rec, {
      onContainerEmpty: (info) => {
        expect(info).toBeUndefined();
        legacyEmptyCalls += 1;
      },
    });
    expect(lastSeq).toBe(3);
    expect(legacyEmptyCalls).toBe(1);
  });

  test("plain transport spec with only idleTimeoutMs honors the idle watchdog instead of the 15 s hard kill", async () => {
    const sockets: Socket[] = [];
    let onNextPeer: ((socket: Socket) => void) | null = null;
    const nextPeer = (): Promise<Socket> => new Promise(resolve => { onNextPeer = resolve; });
    const server = createServer(socket => {
      sockets.push(socket);
      socket.on("error", () => {});
      const cb = onNextPeer;
      onNextPeer = null;
      cb?.(socket);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    try {
      const stateDir = scratch();
      // Active plain host with idleTimeoutMs > 15 s and no timeoutMs must survive past DEFAULT_TIMEOUT_MS.
      const activeDir = createRunHostDir(stateDir, 305);
      const waitScript = `
        const net = require("node:net");
        const s = net.createConnection({ host: "127.0.0.1", port: ${port} });
        s.on("end", () => { process.stdout.write("survived-past-15s\\n"); process.exit(0); });
        s.resume();
      `;
      writeRunHostSpec({
        v: RUN_HOST_PROTOCOL_VERSION,
        runId: 305,
        runtimeDist: join(stateDir, "dist"),
        hostDir: activeDir,
        transport: "plain",
        file: process.execPath,
        args: ["-e", waitScript],
        cwd: stateDir,
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
        secretEnv: [],
        owner: "test-plain-idle-active",
        processGroup: true,
        idleTimeoutMs: 60_000,
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const activePeerPromise = nextPeer();
      const activeRun = runHostProcess(runHostSpecPath(activeDir), { gated: false });
      const activePeer = await activePeerPromise;
      vi.advanceTimersByTime(DEFAULT_TIMEOUT_MS + 5_000);
      vi.useRealTimers();
      activePeer.end();
      expect(await activeRun).toBe(0);
      const activeExit = readRunHostExit(activeDir);
      expect(activeExit).not.toBeNull();
      expect(activeExit?.timedOut).toBe(false);
      expect(activeExit?.code).toBe(0);
      expect(activeExit?.stdout.trim()).toBe("survived-past-15s");

      // Silent plain host with only idleTimeoutMs is stopped when the idle limit elapses.
      const silentDir = createRunHostDir(stateDir, 306);
      const silentScript = `
        const net = require("node:net");
        const s = net.createConnection({ host: "127.0.0.1", port: ${port} });
        s.on("error", () => {});
        setInterval(() => {}, 1000);
      `;
      writeRunHostSpec({
        v: RUN_HOST_PROTOCOL_VERSION,
        runId: 306,
        runtimeDist: join(stateDir, "dist"),
        hostDir: silentDir,
        transport: "plain",
        file: process.execPath,
        args: ["-e", silentScript],
        cwd: stateDir,
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
        secretEnv: [],
        owner: "test-plain-idle-silent",
        processGroup: true,
        idleTimeoutMs: 500,
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const silentPeerPromise = nextPeer();
      const silentRun = runHostProcess(runHostSpecPath(silentDir), { gated: false });
      await silentPeerPromise;
      vi.advanceTimersByTime(500);
      vi.useRealTimers();
      await silentRun;
      const silentExit = readRunHostExit(silentDir);
      expect(silentExit).not.toBeNull();
      expect(silentExit?.timedOut).toBe(true);
    } finally {
      vi.useRealTimers();
      for (const s of sockets) s.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe("run host owns a launch's provider folders across a handoff (c4-adopt)", () => {
  test("Codex, Pi and Gemini sessions are kept once the agent is gone, and the homes removed", async () => {
    const stateDir = scratch();
    const hostDir = createRunHostDir(stateDir, 303);
    const codexHome = join(scratch(), "so-codex-x"), piHome = join(scratch(), "so-pi-x");
    for (const home of [codexHome, piHome]) mkdirSync(join(home, "sessions"), { recursive: true, mode: 0o700 });
    mkdirSync(join(codexHome, "sessions", "2026"), { mode: 0o700 });
    writeFileSync(join(codexHome, "sessions", "2026", "rollout-1.jsonl"), "{\"codex\":1}\n", { mode: 0o600 });
    writeFileSync(join(piHome, "sessions", "session.jsonl"), "{\"pi\":1}\n", { mode: 0o600 });
    const keptRoot = scratch();
    const geminiHome = { dir: scratch(), session: "abcdefgh", keepTo: join(keptRoot, "gemini"), marker: join(stateDir, "launch") };
    writeFileSync(geminiHome.marker, "");
    const chats = join("project", "chats");
    mkdirSync(join(geminiHome.dir, ".gemini", "tmp", chats), { recursive: true });
    const chat = join(chats, "session-2026-01-01T00-00-abcdefgh.jsonl");
    writeFileSync(join(geminiHome.dir, ".gemini", "tmp", chat), '{"sessionId":"abcdefgh"}\n');
    const spec: RunHostSpec = {
      v: RUN_HOST_PROTOCOL_VERSION, runId: 303, runtimeDist: "/tmp/dist", hostDir, transport: "plain", file: process.execPath,
      args: ["-e", "process.exit(0)"], env: { PATH: process.env["PATH"] ?? "" }, secretEnv: [], owner: "test-303",
      ownedPaths: [codexHome, piHome, geminiHome.dir],
      geminiHome,
      codexSessions: { dir: codexHome, keepTo: join(keptRoot, "codex", "task-1") },
      piSessions: { dir: piHome, keepTo: join(keptRoot, "pi", "task-1") },
    };
    writeRunHostSpec(spec);
    expect(await runHostProcess(runHostSpecPath(hostDir), { gated: false })).toBe(0);
    expect(readFileSync(join(keptRoot, "codex", "task-1", "2026", "rollout-1.jsonl"), "utf8")).toBe("{\"codex\":1}\n");
    expect(readFileSync(join(keptRoot, "pi", "task-1", "session.jsonl"), "utf8")).toBe("{\"pi\":1}\n");
    expect(existsSync(codexHome)).toBe(false);
    expect(existsSync(piHome)).toBe(false);
    expect(readFileSync(join(geminiHome.keepTo, chat), "utf8")).toContain(geminiHome.session);
    expect(existsSync(geminiHome.dir)).toBe(false);
    expect(existsSync(geminiHome.marker)).toBe(false);
    expect(readRunHostExit(hostDir)?.code).toBe(0);
  });

  test("Defect 4: fsync failure after stop-received append never emits a duplicate conflicting event at the same seq", async () => {
    const stateDir = scratch();
    const hostDir = createRunHostDir(stateDir, 324);
    const spec: RunHostSpec = {
      v: RUN_HOST_PROTOCOL_VERSION,
      runId: 324,
      runtimeDist: "/tmp/dist",
      hostDir,
      transport: "plain",
      file: process.execPath,
      args: ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => process.exit(0), 700);"],
      env: { PATH: process.env["PATH"] ?? "" },
      secretEnv: [],
      owner: "test-defect-4-324",
      processGroup: true,
      timeoutMs: 10_000,
    };
    writeRunHostSpec(spec);
    writeRunHostStop(hostDir, "operator stop", "safe-point");

    let stopFsyncFailures = 0;
    const code = await runHostProcess(runHostSpecPath(hostDir), {
      gated: false,
      fsyncFd: fd => {
        // Fail fsync right after `stop-received` has been appended to events.jsonl.
        const lines = readFileSync(runHostEventsPath(hostDir), "utf8").trim().split("\n").filter(Boolean);
        const last = lines.length > 0 ? JSON.parse(lines[lines.length - 1]!) as { kind?: string } : null;
        if (last?.kind === "stop-received" && stopFsyncFailures < 1) {
          stopFsyncFailures += 1;
          throw Object.assign(new Error("transient EIO on fsync"), { code: "EIO" });
        }
        fsyncSync(fd);
      },
    });
    expect(stopFsyncFailures).toBe(1);
    expect(typeof code).toBe("number");
    const events = readFileSync(runHostEventsPath(hostDir), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(line => JSON.parse(line) as { seq: number; kind: string });
    expect(events.map(e => e.seq)).toEqual(events.map((_, i) => i + 1));
    expect(events.filter(e => e.kind === "stop-received")).toHaveLength(1);
    expect(events.filter(e => e.kind === "exited")).toHaveLength(1);
    const exitRec = readRunHostExit(hostDir);
    expect(exitRec).not.toBeNull();
    expect(exitRec!.stopped).toBe(true);
    expect(exitRec!.lastSeq).toBe(events[events.length - 1]!.seq);
  }, 15_000);

  test("Defect 5: transient fsync and exit.json write failures preserve the successful code=0 result instead of replacing with code=1", async () => {
    const stateDir = scratch();
    const hostDir = createRunHostDir(stateDir, 325);
    const spec: RunHostSpec = {
      v: RUN_HOST_PROTOCOL_VERSION,
      runId: 325,
      runtimeDist: "/tmp/dist",
      hostDir,
      transport: "plain",
      file: process.execPath,
      args: ["-e", "process.stdout.write('PRECIOUS_SUCCESS_OUTPUT\\n'); process.exit(0);"],
      env: { PATH: process.env["PATH"] ?? "" },
      secretEnv: [],
      owner: "test-defect-5-325",
      processGroup: true,
      timeoutMs: 10_000,
    };
    writeRunHostSpec(spec);

    let failedExitFsync = false;
    let exitWriteAttempts = 0;
    const code = await runHostProcess(runHostSpecPath(hostDir), {
      gated: false,
      fsyncFd: fd => {
        const lines = readFileSync(runHostEventsPath(hostDir), "utf8").trim().split("\n").filter(Boolean);
        const last = lines.length > 0 ? JSON.parse(lines[lines.length - 1]!) as { kind?: string } : null;
        if (last?.kind === "exited" && !failedExitFsync) {
          failedExitFsync = true;
          throw Object.assign(new Error("transient fsync EIO on exited"), { code: "EIO" });
        }
        fsyncSync(fd);
      },
      writeExitFile: (targetPath, record) => {
        exitWriteAttempts += 1;
        if (exitWriteAttempts === 1) {
          throw Object.assign(new Error("transient ENOSPC publishing exit.json"), { code: "ENOSPC" });
        }
        writeFileSync(targetPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
      },
    });
    expect(failedExitFsync).toBe(true);
    expect(exitWriteAttempts).toBe(2);
    expect(code).toBe(0);
    const events = readFileSync(runHostEventsPath(hostDir), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(line => JSON.parse(line) as { seq: number; kind: string; code?: number });
    expect(events.map(e => e.seq)).toEqual(events.map((_, i) => i + 1));
    expect(events.filter(e => e.kind === "exited")).toHaveLength(1);
    expect(events.find(e => e.kind === "exited")?.code).toBe(0);
    const exitRec = readRunHostExit(hostDir);
    expect(exitRec).not.toBeNull();
    expect(exitRec!.code).toBe(0);
    expect(exitRec!.stdout).toBe("PRECIOUS_SUCCESS_OUTPUT\n");
    expect(exitRec!.error).toBeNull();
    expect(exitRec!.lastSeq).toBe(events[events.length - 1]!.seq);
    expect(existsSync(runHostExitPath(hostDir))).toBe(true);
  }, 15_000);
});

describe("run-host security boundary (e6-fence-secrets)", () => {
  test("spec.json holds no credential env var; the agent still gets its credentials; the host never inherits the worker's environment", async () => {
    const stateDir = scratch();
    openStore(join(stateDir, "orders.db")).close();
    const hostDir = createRunHostDir(stateDir, 404);
    const probe = sandboxAwareProbe();
    process.env["SO_WORKER_ONLY_SETTING"] = "worker-only";
    try {
      const launched = spawnRunHost({
        ...hostGuard(stateDir),
        v: RUN_HOST_PROTOCOL_VERSION, runId: 404, runtimeDist: "/tmp/dist", hostDir, transport: "plain", file: process.execPath,
        args: ["-e", "process.stdout.write(JSON.stringify({ a: process.env.ANTHROPIC_API_KEY ?? null, g: process.env.GITHUB_TOKEN ?? null, s: process.env.AWS_SECRET_ACCESS_KEY ?? null, w: process.env.SO_WORKER_ONLY_SETTING ?? null, p: process.env.PLAIN_SETTING ?? null }))"],
        env: { PATH: process.env["PATH"] ?? "", PLAIN_SETTING: "plain", ANTHROPIC_API_KEY: "sk-ant-test", AWS_SECRET_ACCESS_KEY: "aws-secret" },
        secretEnv: [], owner: "test-404", envAllowlist: [],
      }, { secrets: { GITHUB_TOKEN: "ghp-test" }, probe });
      hosts.track({ pid: launched.pid, started: launched.started, hostDir }, probe);
      const saved = readFileSync(launched.specPath, "utf8");
      for (const secret of ["sk-ant-test", "aws-secret", "ghp-test"]) expect(saved).not.toContain(secret);
      const spec = JSON.parse(saved) as RunHostSpec;
      expect(Object.keys(spec.env).sort()).toEqual(["PATH", "PLAIN_SETTING"]);
      expect(spec.secretEnv.sort()).toEqual(["ANTHROPIC_API_KEY", "AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN"]);
      launched.releaseGate();
      const record: RunHostRecord = { v: 1, runId: 404, hostDir, specPath: launched.specPath, specDigest: launched.specDigest, runtimeDist: "/tmp/dist", pid: launched.pid, started: launched.started, role: "builder", provider: "claude", model: null, taskRef: 1, taskId: "t-404", leaseId: "l-404", branch: null, worktree: null, phase: "build", lastSeq: 0, createdAt: new Date().toISOString() };
      writeRunHostRecord(stateDir, record);
      const tailed = await superviseRunHost(stateDir, record, { deadlineMs: 15_000 });
      expect(tailed.kind).toBe("exited");
      if (tailed.kind === "exited") expect(JSON.parse(tailed.exit.stdout)).toEqual({ a: "sk-ant-test", g: "ghp-test", s: "aws-secret", w: null, p: "plain" });
    } finally { delete process.env["SO_WORKER_ONLY_SETTING"]; }
  }, 30_000);

  test("credential names are recognised generously; ordinary settings are not", () => {
    for (const name of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GITHUB_TOKEN", "GH_TOKEN", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "NPM_TOKEN", "DB_PASSWORD", "OPENROUTER_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "SENTRY_DSN"]) expect(isCredentialEnvName(name)).toBe(true);
    for (const name of ["PATH", "HOME", "LANG", "TMPDIR", "NODE_OPTIONS", "PWD", "TERM"]) expect(isCredentialEnvName(name)).toBe(false);
  });

  test("the run-hosts folder is made owner-only and refused when it is a link, shared, or not at its pinned path", () => {
    const stateDir = scratch();
    const made = createRunHostDir(stateDir, 1);
    expect(statSync(join(stateDir, "run-hosts")).mode & 0o777).toBe(0o700);
    expect(made.startsWith(join(stateDir, "run-hosts") + "/")).toBe(true);
    // Shared with the group: refused, never repaired.
    const shared = scratch();
    mkdirSync(join(shared, "run-hosts"), { mode: 0o700 }); chmodSync(join(shared, "run-hosts"), 0o770);
    expect(() => createRunHostDir(shared, 2)).toThrow(/Untrusted run host folder/);
    // A link at that name: refused, never followed.
    const linked = scratch(), elsewhere = scratch();
    symlinkSync(elsewhere, join(linked, "run-hosts"));
    expect(() => createRunHostDir(linked, 3)).toThrow(/Untrusted run host folder/);
    expect(readdirSync(elsewhere)).toEqual([]);
  });
});
