/**
 * Engine IPC transport and launcher resilience (`src/engine-launch.ts`):
 * - A peer reset (`ECONNRESET`) mid-read never raises an uncaught exception; the role client rejects in-flight
 *   requests and reports disconnect.
 * - Every stdio/IPC pipe created by `spawnEngine` (stdout, stderr, FD 3 config, FD 4 ready, role socketpairs) carries
 *   an `error` listener from spawn time, so an abrupt engine exit or peer reset on any pipe never crashes the worker.
 * - `OwnEngine` treats an IPC channel error/disconnect as an engine disconnect and runs its restart path.
 * - Unreadable databases never reset backoff or announce premature `dispatch.ready`; backoff grows to the cap,
 *   persistent open failures are surfaced once, and recovery resumes cleanly once the DB is readable again.
 * - A throwing `onLog` callback never skips restart scheduling or crashes recovery.
 */
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, test, vi } from "vitest";
import { EngineRoleClient, ENGINE_RESTART_BACKOFF_MS, OwnEngine, resolveEngineBinary, setEngineBinaryForTests, spawnEngine, type RolePushEvent } from "./engine-launch.js";
import { disableNodeAutoCheckpoint, enableNodeBatchedCheckpoint } from "./db-tuning.js";
import { openStore, type WalCheckpointInfo } from "./store.js";

const dirs: string[] = [];
function shortScratch(prefix: string): string {
  const dir = `/tmp/${prefix}-${randomBytes(4).toString("hex")}`;
  dirs.push(dir);
  return dir;
}

/** Make `dbFile` unreadable to `toolroll-engine`, even when tests run as root; returns an idempotent restorer. */
function makeDbUnreadable(dbFile: string): () => void {
  let restored = false;
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    const backup = `${dbFile}.bak`;
    renameSync(dbFile, backup);
    mkdirSync(dbFile);
    return () => {
      if (restored) return;
      restored = true;
      rmSync(dbFile, { recursive: true, force: true });
      if (existsSync(backup)) renameSync(backup, dbFile);
    };
  }
  chmodSync(dbFile, 0o000);
  return () => {
    if (restored) return;
    restored = true;
    if (existsSync(dbFile)) chmodSync(dbFile, 0o600);
  };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("engine IPC error handling and disconnect recovery", () => {
  test("an owned engine serves after group SIGINT and exits on owner SIGKILL", async () => {
    const dir = shortScratch("tr-el-owner");
    openStore(join(dir, "orders.db")).close();
    // Use the raw launcher so a restarted engine cannot satisfy the second request.
    const owner = spawn(process.execPath, ["--input-type=module", "-e", `
      import { spawnEngine, EngineRoleClient } from ${JSON.stringify(new URL("../dist/engine-launch.js", import.meta.url).href)};
      const engine = await spawnEngine({ dbPath: "orders.db", stateDir: process.cwd(), withExecutor: true, ephemeral: true });
      const client = new EngineRoleClient(engine.executorStream, engine.executorToken);
      const poke = async () => (await client.request("POST", "/v1/dispatch/poke", {})).status;
      process.once("SIGINT", async () => process.send(await poke().catch(() => "disconnected")));
      process.send({ pid: engine.child.pid, status: await poke() });
    `], { cwd: dir, detached: true, stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const exited = once(owner, "exit");
    try {
      const [ready] = await Promise.race([once(owner, "message"), exited]);
      expect(ready).toMatchObject({ status: 200 });
      const reply = once(owner, "message");
      process.kill(-owner.pid!, "SIGINT");
      const [status] = await Promise.race([reply, exited]);
      owner.kill("SIGKILL");
      expect(await exited).toEqual([null, "SIGKILL"]);
      await vi.waitFor(() => {
        expect(() => process.kill(ready.pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      }, { timeout: 5_000 });
      expect(status).toBe(200);
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
      await exited;
    }
  });

  test("destroying the peer mid-read causes no uncaught exception and the client reports disconnect", async () => {
    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => { uncaught.push(err); };
    process.on("uncaughtException", onUncaught);

    const serverSockets: Socket[] = [];
    const server = createServer(socket => {
      serverSockets.push(socket);
      socket.on("error", () => {});
      let seen = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        seen += chunk;
        if (seen.includes("\n")) {
          // Send a partial NDJSON frame (mid-read) and send a real TCP RST so the peer gets ECONNRESET.
          socket.write('{"id":1,"status":200,"body":', () => {
            socket.resetAndDestroy();
          });
        }
      });
    });

    try {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      const clientSocket = await new Promise<Socket>((resolve, reject) => {
        const s = createConnection({ host: "127.0.0.1", port }, () => resolve(s));
        s.once("error", reject);
      });

      const client = new EngineRoleClient(clientSocket, "1:test-token");
      let disconnectedErr: Error | null = null;
      const disconnected = new Promise<Error>(resolve => {
        client.onDisconnect(err => {
          disconnectedErr = err;
          resolve(err);
        });
      });

      await expect(client.request("POST", "/v1/dispatch/poke", {}, 5_000)).rejects.toThrow();
      const err = await disconnected;
      expect(err).toBeInstanceOf(Error);
      expect(disconnectedErr).toBe(err);
      expect(client.disconnected).toBe(true);
      // Subsequent requests fail immediately instead of hanging.
      await expect(client.request("GET", "/v1/health", null, 5_000)).rejects.toThrow();
      expect(uncaught).toEqual([]);
      client.close();
    } finally {
      process.off("uncaughtException", onUncaught);
      for (const s of serverSockets) s.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  test("spawnEngine attaches error listeners to the child and every stdio/IPC pipe from spawn time", async () => {
    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => { uncaught.push(err); };
    process.on("uncaughtException", onUncaught);

    const dir = shortScratch("tr-el-pipes");
    const dbFile = join(dir, "orders.db");
    openStore(dbFile).close();

    const engine = await spawnEngine({
      dbPath: dbFile,
      stateDir: dir,
      withConsole: true,
      withExecutor: true,
      disableCheckpointer: true,
    });
    try {
      expect(engine.child.listenerCount("error")).toBeGreaterThan(0);
      for (const fd of [1, 2, 3, 4, 5, 6]) {
        const stream = engine.child.stdio[fd];
        expect(stream, `stdio[${fd}]`).not.toBeNull();
        expect(stream?.listenerCount("error"), `stdio[${fd}] error listener`).toBeGreaterThan(0);
      }
      // Simulate ECONNRESET on FD 3 (configStream) and an unattached role socketpair (consoleStream).
      const reset = (): NodeJS.ErrnoException =>
        Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", errno: -104, syscall: "read" });
      (engine.child.stdio[3] as Duplex).emit("error", reset());
      engine.consoleStream?.emit("error", reset());
      expect(uncaught).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
      await engine.stop();
    }
  }, 20_000);

  test("OwnEngine treats an executor stream ECONNRESET disconnect as engine disconnect and restarts", async () => {
    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => { uncaught.push(err); };
    process.on("uncaughtException", onUncaught);

    const dir = shortScratch("tr-el-own");
    const dbFile = join(dir, "orders.db");
    openStore(dbFile).close();

    const logs: string[] = [];
    const engine = await OwnEngine.start({
      dbPath: dbFile,
      stateDir: dir,
      runner: "r-econn",
      repos: [],
      disableCheckpointer: true,
      onLog: line => logs.push(line),
    });
    try {
      expect((await engine.request("POST", "/v1/dispatch/poke", {})).status).toBe(200);

      let restarted: () => void = () => {};
      const announced = new Promise<void>(done => { restarted = done; });
      engine.onEvent(event => {
        if (event.event === "dispatch.ready" && (event.payload as { reason?: unknown } | null)?.reason === "restart") {
          restarted();
        }
      });

      const internals = engine as unknown as { engine: { child: { pid: number }; executorStream: Duplex } };
      const firstPid = internals.engine.child.pid;
      const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", errno: -104, syscall: "read" });
      internals.engine.executorStream.destroy(reset);

      await announced;
      expect(uncaught).toEqual([]);
      expect(logs.some(line => line.includes("stopped on its own"))).toBe(true);
      expect(internals.engine.child.pid).not.toBe(firstPid);
      expect((await engine.request("POST", "/v1/dispatch/poke", {})).status).toBe(200);
    } finally {
      process.off("uncaughtException", onUncaught);
      await engine.stop();
    }
  }, 30_000);

  test("unreadable database grows restart backoff and never announces premature dispatch.ready", async () => {
    const dir = shortScratch("tr-el-unreadable");
    const dbFile = join(dir, "orders.db");
    openStore(dbFile).close();

    const readyEvents: RolePushEvent[] = [];
    const scheduled: { seconds: number; at: number; line: string }[] = [];
    let resolveThree: () => void = () => {};
    const threeFailures = new Promise<void>(done => { resolveThree = done; });

    const engine = await OwnEngine.start({
      dbPath: dbFile,
      stateDir: dir,
      runner: "r-unreadable",
      repos: [],
      disableCheckpointer: true,
      onLog: line => {
        const match = /(?:starting it again|trying again|retrying quietly) in (\d+(?:\.\d+)?)s/.exec(line);
        if (match !== null) {
          scheduled.push({ seconds: Number(match[1]), at: Date.now(), line });
          if (scheduled.length >= 3) resolveThree();
        }
      },
    });
    let restoreDb: () => void = () => {};
    try {
      expect((await engine.request("GET", "/v1/health")).status).toBe(200);

      restoreDb = makeDbUnreadable(dbFile);
      const firstChild = (engine as unknown as {
        engine: { child: { pid: number; exitCode: number | null; signalCode: NodeJS.Signals | null; once: (ev: "exit", cb: () => void) => void } };
      }).engine.child;
      const firstExited = firstChild.exitCode !== null || firstChild.signalCode !== null
        ? Promise.resolve()
        : new Promise<void>(done => firstChild.once("exit", done));
      process.kill(firstChild.pid, "SIGKILL");
      await firstExited;

      engine.onEvent(ev => {
        if (ev.event === "dispatch.ready") readyEvents.push(ev);
      });

      await threeFailures;
      expect(readyEvents).toEqual([]);
      expect(scheduled.slice(0, 3).map(s => s.seconds)).toEqual([1, 2, 4]);
      expect(scheduled[2]!.at - scheduled[1]!.at).toBeGreaterThanOrEqual(1_500);
      expect(ENGINE_RESTART_BACKOFF_MS[ENGINE_RESTART_BACKOFF_MS.length - 1]).toBe(60_000);
    } finally {
      restoreDb();
      await engine.stop();
    }
  }, 30_000);

  test("persistent unreadable DB caps backoff, surfaces failure once without spam, and recovers when readable", async () => {
    const dir = shortScratch("tr-el-persist");
    const dbFile = join(dir, "orders.db");
    openStore(dbFile).close();

    const logs: string[] = [];
    const readyEvents: RolePushEvent[] = [];
    const unavailableEvents: RolePushEvent[] = [];
    const scheduledWaits: number[] = [];
    let resolveSix: () => void = () => {};
    const sixFailures = new Promise<void>(done => { resolveSix = done; });
    let resolveRecovered: () => void = () => {};
    const recovered = new Promise<void>(done => { resolveRecovered = done; });

    const engine = await OwnEngine.start({
      dbPath: dbFile,
      stateDir: dir,
      runner: "r-persist",
      repos: [],
      disableCheckpointer: true,
      restartBackoffMs: [50, 100, 200, 400],
      onLog: line => logs.push(line),
    });

    const internals = engine as unknown as {
      engine: { child: { pid: number; exitCode: number | null; signalCode: NodeJS.Signals | null; once: (ev: "exit", cb: () => void) => void } };
      failures: number;
      scheduleRestart: () => number | null;
    };
    const origSchedule = internals.scheduleRestart.bind(engine);
    internals.scheduleRestart = () => {
      const wait = origSchedule();
      if (wait !== null) {
        scheduledWaits.push(wait);
        if (scheduledWaits.length >= 6) resolveSix();
      }
      return wait;
    };

    let restoreDb: () => void = () => {};
    try {
      expect((await engine.request("GET", "/v1/health")).status).toBe(200);
      restoreDb = makeDbUnreadable(dbFile);
      const firstChild = internals.engine.child;
      const firstExited = firstChild.exitCode !== null || firstChild.signalCode !== null
        ? Promise.resolve()
        : new Promise<void>(done => firstChild.once("exit", done));
      process.kill(firstChild.pid, "SIGKILL");
      await firstExited;

      engine.onEvent(ev => {
        if (ev.event === "dispatch.ready") {
          readyEvents.push(ev);
          if ((ev.payload as { reason?: unknown } | null)?.reason === "restart") resolveRecovered();
        } else if (ev.event === "engine.unavailable") {
          unavailableEvents.push(ev);
        }
      });

      await sixFailures;

      expect(readyEvents).toEqual([]);
      expect(scheduledWaits.slice(0, 6)).toEqual([50, 100, 200, 400, 400, 400]);
      // Persistent open failure is surfaced once; capped retries 4 and 5 stay quiet.
      const persistentLogs = logs.filter(line => line.includes("still can't start"));
      expect(persistentLogs).toHaveLength(1);
      expect(persistentLogs[0]).toMatch(/open db failed|database/i);
      expect(unavailableEvents).toHaveLength(1);
      expect(logs.filter(line => line.includes("couldn't start again"))).toHaveLength(2);
      expect(logs.filter(line => line.includes("stopped on its own"))).toHaveLength(1);

      // Restoring DB access lets the next retry open cleanly, reset backoff, and announce dispatch.ready.
      restoreDb();
      await recovered;
      expect(internals.failures).toBe(0);
      expect(logs.some(line => line.includes("started again"))).toBe(true);
      expect((await engine.request("POST", "/v1/dispatch/poke", {})).status).toBe(200);
    } finally {
      restoreDb();
      await engine.stop();
    }
  }, 30_000);

  /** The real engine, except that its first `silent` starts report ready and then never answer. Each start is noted. */
  function engineSilentFor(dir: string, silent: number): () => string[] {
    const real = resolveEngineBinary()!;
    const starts = join(dir, "starts");
    const slow = join(dir, "slow-engine");
    mkdirSync(dir, { recursive: true });
    writeFileSync(starts, "");
    writeFileSync(slow, `#!/bin/sh
if [ "$1" != serve ]; then exec "${real}" "$@"; fi
echo $$ >> "${starts}"
if [ "$(wc -l < "${starts}")" -gt ${silent} ]; then exec "${real}" "$@"; fi
echo '{"ready":"protected"}' >&4
exec sleep 60
`, { mode: 0o700 });
    setEngineBinaryForTests(slow);
    return () => readFileSync(starts, "utf8").trim().split("\n");
  }
  const gone = (pid: string) => { try { process.kill(Number(pid), 0); return false; } catch { return true; } };

  test("a first engine too slow to answer is replaced once, so a busy computer doesn't end the builder", async () => {
    const dir = shortScratch("tr-el-slow");
    const starts = engineSilentFor(dir, 1);
    openStore(join(dir, "orders.db")).close();
    const said: string[] = [];
    let engine: OwnEngine | null = null;
    try {
      engine = await OwnEngine.start({ dbPath: join(dir, "orders.db"), stateDir: dir, healthTimeoutMs: 2_000, restartBackoffMs: [20], onLog: line => said.push(line) });
      expect((await engine.request<{ ok?: boolean }>("GET", "/v1/health")).body.ok).toBe(true);
      expect(starts()).toHaveLength(2);
      expect(gone(starts()[0]!)).toBe(true);
      expect(said.filter(line => line.includes("trying again"))).toHaveLength(1);
    } finally {
      setEngineBinaryForTests(null);
      await engine?.stop();
    }
  }, 30_000);

  test("an engine that never answers is given up after its second start, with neither left running", async () => {
    const dir = shortScratch("tr-el-never");
    const starts = engineSilentFor(dir, 9);
    openStore(join(dir, "orders.db")).close();
    try {
      await expect(OwnEngine.start({ dbPath: join(dir, "orders.db"), stateDir: dir, healthTimeoutMs: 200, restartBackoffMs: [20] })).rejects.toThrow("timed out after 200ms");
      expect(starts()).toHaveLength(2);
      expect(starts().every(gone)).toBe(true);
    } finally {
      setEngineBinaryForTests(null);
    }
  }, 30_000);

  test("a start called off while its slow engine is replaced starts no other", async () => {
    const dir = shortScratch("tr-el-off");
    const starts = engineSilentFor(dir, 9);
    openStore(join(dir, "orders.db")).close();
    const off = new AbortController();
    try {
      await expect(OwnEngine.start({ dbPath: join(dir, "orders.db"), stateDir: dir, healthTimeoutMs: 200, restartBackoffMs: [60_000],
        onLog: line => { if (line.includes("trying again")) off.abort(); } }, off.signal)).rejects.toThrow("Aborted or timed out");
      expect(starts()).toHaveLength(1);
    } finally {
      setEngineBinaryForTests(null);
    }
  }, 30_000);

  test("OwnEngine.start rejects immediately when the database is unreadable", async () => {
    const dir = shortScratch("tr-el-start-unreadable");
    const dbFile = join(dir, "orders.db");
    openStore(dbFile).close();
    const restoreDb = makeDbUnreadable(dbFile);
    try {
      await expect(OwnEngine.start({
        dbPath: dbFile,
        stateDir: dir,
        runner: "r-start-bad",
        repos: [],
        disableCheckpointer: true,
      })).rejects.toThrow(/open db failed|unable to open|database|engine channel/i);
    } finally {
      restoreDb();
    }
  }, 20_000);

  test("throwing onLog callback after IPC disconnect still schedules and completes restart", async () => {
    const uncaught: Error[] = [];
    const unhandled: unknown[] = [];
    const onUncaught = (err: Error) => { uncaught.push(err); };
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("uncaughtException", onUncaught);
    process.on("unhandledRejection", onUnhandled);

    const dir = shortScratch("tr-el-throwlog");
    const dbFile = join(dir, "orders.db");
    openStore(dbFile).close();

    const logCalls: string[] = [];
    const engine = await OwnEngine.start({
      dbPath: dbFile,
      stateDir: dir,
      runner: "r-throwlog",
      repos: [],
      disableCheckpointer: true,
      restartBackoffMs: [250, 500],
      onLog: line => {
        logCalls.push(line);
        throw new Error(`onLog failed for: ${line}`);
      },
    });
    try {
      expect((await engine.request("POST", "/v1/dispatch/poke", {})).status).toBe(200);

      let restartCount = 0;
      let waitRestart: () => void = () => {};
      const nextRestart = (): Promise<void> => new Promise<void>(done => { waitRestart = done; });
      engine.onEvent(event => {
        if (event.event === "dispatch.ready" && (event.payload as { reason?: unknown } | null)?.reason === "restart") {
          restartCount += 1;
          waitRestart();
        }
      });

      const internals = engine as unknown as {
        engine: { child: { pid: number; exitCode: number | null; signalCode: NodeJS.Signals | null; once: (ev: "exit", cb: () => void) => void }; executorStream: Duplex };
        restartTimer: ReturnType<typeof setTimeout> | null;
        inFlightRestart: Promise<void> | null;
      };
      const firstChild = internals.engine.child;
      const firstPid = firstChild.pid;
      const firstExited = firstChild.exitCode !== null || firstChild.signalCode !== null
        ? Promise.resolve()
        : new Promise<void>(done => firstChild.once("exit", done));

      const firstRestarted = nextRestart();
      const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", errno: -104, syscall: "read" });
      internals.engine.executorStream.destroy(reset);

      await firstExited;
      // Before the fix, a throwing onLog skipped arming restartTimer and permanently wedged recovery.
      expect(
        internals.restartTimer !== null || internals.inFlightRestart !== null || internals.engine.child.pid !== firstPid,
      ).toBe(true);

      await firstRestarted;
      const secondPid = internals.engine.child.pid;
      expect(secondPid).not.toBe(firstPid);
      expect((await engine.request("POST", "/v1/dispatch/poke", {})).status).toBe(200);

      // Direct child exit (exit-first path) with a throwing onLog must also recover without crashing.
      const secondRestarted = nextRestart();
      process.kill(secondPid, "SIGKILL");
      await secondRestarted;
      expect(restartCount).toBe(2);
      expect(internals.engine.child.pid).not.toBe(secondPid);
      expect((await engine.request("POST", "/v1/dispatch/poke", {})).status).toBe(200);
      expect(logCalls.filter(line => line.includes("stopped on its own")).length).toBeGreaterThanOrEqual(2);
      expect(logCalls.filter(line => line.includes("started again")).length).toBeGreaterThanOrEqual(2);
      expect(uncaught).toEqual([]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
      process.off("unhandledRejection", onUnhandled);
      await engine.stop();
    }
  }, 30_000);

  test("M3: Node reclaims WAL checkpoint ownership while engine stays down and hands it back on recovery", async () => {
    const dir = shortScratch("tr-el-ckpt-owner");
    const dbFile = join(dir, "orders.db");
    openStore(dbFile).close();

    const checkpoints: WalCheckpointInfo[] = [];
    const availability: boolean[] = [];
    const store = openStore(dbFile, {
      walCheckpoint: {
        quietMs: 80,
        maxFrames: 1_000,
        maxAgeMs: 60_000,
        onCheckpoint: info => checkpoints.push(info),
      },
    });

    let resolveUnavailable!: () => void;
    const becameUnavailable = new Promise<void>(done => { resolveUnavailable = done; });
    let resolveRecovered!: () => void;
    const recovered = new Promise<void>(done => { resolveRecovered = done; });
    let resolveOutageCheckpoint!: () => void;
    const outageCheckpointed = new Promise<void>(done => { resolveOutageCheckpoint = done; });

    const engine = await OwnEngine.start({
      dbPath: dbFile,
      stateDir: dir,
      runner: "r-ckpt-owner",
      repos: [],
      disableCheckpointer: true,
      restartBackoffMs: [50, 100, 200],
      onAvailabilityChange: available => {
        availability.push(available);
        if (available) disableNodeAutoCheckpoint(store.handle);
        else enableNodeBatchedCheckpoint(store.handle);
      },
    });
    // Mirror startEngineDispatch: Rust owns checkpointing once OwnEngine.start succeeds.
    disableNodeAutoCheckpoint(store.handle);

    const storeWithWatcher = store;
    const origPush = checkpoints.push.bind(checkpoints);
    checkpoints.push = (...items: WalCheckpointInfo[]) => {
      const len = origPush(...items);
      if (items.some(one => one.reason === "quiet")) resolveOutageCheckpoint();
      return len;
    };

    try {
      expect(engine.isAvailable()).toBe(true);
      expect(storeWithWatcher.walCheckpointerActive()).toBe(false);

      engine.onEvent(ev => {
        if (ev.event === "engine.unavailable") resolveUnavailable();
        else if (ev.event === "dispatch.ready" && (ev.payload as { reason?: unknown } | null)?.reason === "restart") {
          resolveRecovered();
        }
      });

      // Keep DB writable while simulating persistent engine outage by pointing restarts at a missing binary.
      const internals = engine as unknown as {
        engine: { child: { pid: number; exitCode: number | null; signalCode: NodeJS.Signals | null; once: (ev: "exit", cb: () => void) => void } };
      };
      setEngineBinaryForTests(join(dir, "missing-toolroll-engine"));
      const firstChild = internals.engine.child;
      const firstExited = firstChild.exitCode !== null || firstChild.signalCode !== null
        ? Promise.resolve()
        : new Promise<void>(done => firstChild.once("exit", done));
      process.kill(firstChild.pid, "SIGKILL");
      await firstExited;
      await becameUnavailable;

      // Engine stayed down across repeated restart failures -> Node took ownership back and checkpoints live writes!
      expect(engine.isAvailable()).toBe(false);
      expect(availability).toEqual([false]);
      expect(storeWithWatcher.walCheckpointerActive()).toBe(true);

      storeWithWatcher.handle
        .prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES (?, ?, 'queued', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')")
        .run("outage-write-1", "written during engine outage");
      await outageCheckpointed;
      expect(checkpoints.some(c => c.reason === "quiet" && c.busy === 0 && c.checkpointed === c.log)).toBe(true);

      // Restore the real engine binary -> engine recovers -> Rust takes checkpoint ownership back!
      setEngineBinaryForTests(null);
      await recovered;
      expect(engine.isAvailable()).toBe(true);
      expect(availability).toEqual([false, true]);
      expect(storeWithWatcher.walCheckpointerActive()).toBe(false);
    } finally {
      setEngineBinaryForTests(null);
      await engine.stop();
      store.close();
    }
  }, 30_000);
});
