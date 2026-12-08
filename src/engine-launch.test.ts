/**
 * Engine IPC transport and launcher resilience (`src/engine-launch.ts`):
 * - A peer reset (`ECONNRESET`) mid-read never raises an uncaught exception; the role client rejects in-flight
 *   requests and reports disconnect.
 * - Every stdio/IPC pipe created by `spawnEngine` (stdout, stderr, FD 3 config, FD 4 ready, role socketpairs) carries
 *   an `error` listener from spawn time, so an abrupt engine exit or peer reset on any pipe never crashes the worker.
 * - `OwnEngine` treats an IPC channel error/disconnect as an engine disconnect and runs its restart path.
 */
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { createConnection, createServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, test } from "vitest";
import { EngineRoleClient, OwnEngine, spawnEngine } from "./engine-launch.js";
import { openStore } from "./store.js";

const dirs: string[] = [];
function shortScratch(prefix: string): string {
  const dir = `/tmp/${prefix}-${randomBytes(4).toString("hex")}`;
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("engine IPC error handling and disconnect recovery", () => {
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
});
