import { afterEach, describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createRunHostDir,
  distSupportsAdopt,
  inspectRunHost,
  liveRunHostRuntimes,
  parseRunHostSpec,
  readRunHostEvents,
  readRunHostExit,
  readRunHostRecord,
  readRunHostSpec,
  RUN_HOST_PROTOCOL_VERSION,
  runHostEventsPath,
  runHostProcess,
  runHostSpecPath,
  spawnRunHost,
  tailRunHost,
  writeRunHostRecord,
  type RunHostRecord,
  type RunHostSpec,
} from "./run-host.js";
import { processGone, realProcessProbe } from "./runner-process.js";
import { withoutLeadTokenEnv } from "./names.js";
import { createRunHostTracker, sandboxAwareProbe, waitForHostExit } from "../test/toolroll-update-kit.js";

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
  test("output survives the parent exiting and the host can be adopted and tailed to completion", async () => {
    const stateDir = scratch();
    const runId = 101;
    const runtimeDist = join(stateDir, "fake-dist-v1");
    mkdirSync(runtimeDist, { recursive: true });
    const markerFile = join(stateDir, "work-output.txt");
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
        v: 1,
        runId,
        runtimeDist: ${JSON.stringify(runtimeDist)},
        hostDir,
        transport: "plain",
        file: process.execPath,
        args: ["-e", ${JSON.stringify(agentCode)}],
        cwd: stateDir,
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

    const tailed = await tailRunHost(record!, { pollMs: 30, probe, deadlineMs: 12_000 });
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

  test("re-reading events.jsonl from any byte offset is idempotent by sequence number", () => {
    const dir = scratch();
    const eventsPath = runHostEventsPath(dir);
    const lines = [
      JSON.stringify({ v: 1, seq: 1, at: "2026-12-06T00:00:01.000Z", kind: "host-started", hostPid: 9999, hostStarted: "2026-12-06T00:00:00.000Z" }),
      JSON.stringify({ v: 1, seq: 2, at: "2026-12-06T00:00:02.000Z", kind: "session", sessionId: "sess-1" }),
      JSON.stringify({ v: 1, seq: 3, at: "2026-12-06T00:00:03.000Z", kind: "stdout", data: "line-1\n" }),
    ];
    writeFileSync(eventsPath, lines.join("\n") + "\n", { mode: 0o600 });

    const first = readRunHostEvents(eventsPath, { afterSeq: 0, byteOffset: 0 });
    expect(first.events.map(e => e.seq)).toEqual([1, 2, 3]);
    expect(first.lastSeq).toBe(3);

    // Re-reading from byteOffset 0 with afterSeq=3 produces zero duplicate events (rollback idempotency).
    const replayFromZero = readRunHostEvents(eventsPath, { afterSeq: 3, byteOffset: 0 });
    expect(replayFromZero.events).toEqual([]);
    expect(replayFromZero.lastSeq).toBe(3);

    // Re-reading from a mid-file offset with afterSeq=2 yields only seq 3.
    const midOffset = Buffer.byteLength(lines[0]! + "\n", "utf8");
    const replayFromMid = readRunHostEvents(eventsPath, { afterSeq: 2, byteOffset: midOffset });
    expect(replayFromMid.events.map(e => e.seq)).toEqual([3]);
    expect(replayFromMid.lastSeq).toBe(3);

    // Appending seq 4 and reading from byteOffset 0 with afterSeq=3 yields only seq 4.
    const line4 = JSON.stringify({ v: 1, seq: 4, at: "2026-12-06T00:00:04.000Z", kind: "stdout", data: "line-2\n" });
    writeFileSync(eventsPath, lines.join("\n") + "\n" + line4 + "\n", { mode: 0o600 });
    const afterAppend = readRunHostEvents(eventsPath, { afterSeq: 3, byteOffset: 0 });
    expect(afterAppend.events.map(e => e.seq)).toEqual([4]);
    expect(afterAppend.lastSeq).toBe(4);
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
    writeFileSync(badSpecPath, JSON.stringify(badSpec), { mode: 0o600 });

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
    writeRunHostRecord(stateDir, rec);
    const inspected = inspectRunHost(stateDir, 202);
    expect(inspected.status).toBe("unsupported-version");

    const exitCode = await runHostProcess(badSpecPath, { gated: false });
    expect(exitCode).toBe(65);
    expect(readRunHostExit(hostDir)).toBeNull();
  });

  test("stop file asks a running host for a safe-point stop and writes exit.json with stopped=true", async () => {
    const stateDir = scratch();
    const runId = 303;
    const hostDir = createRunHostDir(stateDir, runId);
    const spec: RunHostSpec = {
      v: 1,
      runId,
      runtimeDist: join(stateDir, "dist"),
      hostDir,
      transport: "plain",
      file: process.execPath,
      args: ["-e", "setTimeout(() => process.exit(0), 20_000);"],
      cwd: stateDir,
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
    const tailed = await tailRunHost(rec, {
      pollMs: 30,
      probe,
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

  test("tailRunHost honors optional deadlineMs and AbortSignal without hanging", async () => {
    const stateDir = scratch();
    const hostDir = createRunHostDir(stateDir, 304);
    const rec: RunHostRecord = {
      v: 1,
      runId: 304,
      hostDir,
      specPath: runHostSpecPath(hostDir),
      specDigest: "d".repeat(64),
      runtimeDist: join(stateDir, "dist"),
      pid: process.pid,
      started: "2026-12-06T00:00:00.000Z",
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
    const alwaysAliveProbe = {
      exists: () => "present" as const,
      start: () => rec.started,
    };
    await expect(
      tailRunHost(rec, { pollMs: 20, probe: alwaysAliveProbe, deadlineMs: 60 }),
    ).rejects.toThrow(/Timed out tailing run host #304/);

    const ac = new AbortController();
    ac.abort();
    await expect(
      tailRunHost(rec, { pollMs: 20, probe: alwaysAliveProbe, signal: ac.signal }),
    ).rejects.toThrow(/Aborted tailing run host #304/);
  });

  test("distSupportsAdopt reads capabilities.json strictly", () => {
    const dir = scratch();
    expect(distSupportsAdopt(dir)).toBe(false);
    writeFileSync(join(dir, "capabilities.json"), JSON.stringify({ v: 1, adoptRunHost: true, runHostProtocol: [1] }));
    expect(distSupportsAdopt(dir)).toBe(true);
    writeFileSync(join(dir, "capabilities.json"), JSON.stringify({ v: 1, adoptRunHost: false }));
    expect(distSupportsAdopt(dir)).toBe(false);
  });
});
