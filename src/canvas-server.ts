import { execFile } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { get } from "node:http";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as poll } from "node:timers/promises";
import { promisify } from "node:util";
import type { ServerCapture } from "./canvas-target.js";
import type { LaunchFence } from "./agent-fence.js";
import { run } from "./exec.js";
import { LSOF } from "./lsof.js";

const HOST = "127.0.0.1";
const launchEnv = { PATH: "/usr/bin:/bin:/usr/sbin", LC_ALL: "C" };
const interrupted = "The capture server stopped or changed. Check the command and port in Canvas.";

export type ServerFence = (repo: string, own: string, port: number) => Promise<LaunchFence>;
export type ReadPage = (path: string) => Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>;

// Require the accepted end of this exact TCP connection, before sending even the HTTP
// request line. A successful bind or a PID observed before connect cannot prove that.
export function ownsConnection(listing: string, group: number, port: number, client?: number): boolean {
  const wanted = HOST + ":" + port + (client === undefined ? "" : "->" + HOST + ":" + client);
  let current = "";
  let found = false;
  for (const line of listing.split("\n")) {
    if (line.startsWith("p")) current = "";
    if (line.startsWith("g")) current = line.slice(1);
    if (line === "n" + wanted) {
      if (current !== String(group)) return false;
      found = true;
    }
  }
  return found;
}

async function owned(port: number, group: number, client?: number): Promise<boolean> {
  try {
    const { stdout } = await promisify(execFile)(LSOF, [
      "-nP", "-a", "-i4TCP:" + port, "-sTCP:" + (client === undefined ? "LISTEN" : "ESTABLISHED"), "-Fpgfn",
    ], { env: launchEnv, cwd: "/", timeout: 3000, killSignal: "SIGKILL", maxBuffer: 512 * 1024 });
    return ownsConnection(stdout, group, port, client);
  } catch { return false; }
}

async function requireUnused(port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const server = createServer(socket => socket.destroy());
    server.on("error", () => reject(new Error(`Port ${port} is unavailable. Stop the other server or approve a different port.`)));
    server.listen({ host: HOST, port, exclusive: true }, () => server.close(() => resolve()));
  });
}

function readSocket(socket: Socket, port: number, path: string, signal: AbortSignal): ReturnType<ReadPage> {
  return new Promise((resolve, reject) => {
    const req = get({ host: HOST, port, path, signal, createConnection: () => socket,
      headers: { Connection: "close", "Accept-Encoding": "identity" } }, res => {
      let count = 0;
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => {
        count += chunk.length;
        if (count > 16 * 1024 * 1024) res.destroy(new Error("The response is too large."));
        else chunks.push(chunk);
      });
      res.once("error", reject);
      res.once("end", () => resolve({ status: res.statusCode ?? 500, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.once("error", reject);
  });
}

export async function withCanvasServer<T>(repo: string, target: ServerCapture, fence: ServerFence,
  check: () => void, signal: AbortSignal, capture: (read: ReadPage) => Promise<T>): Promise<T> {
  const { port, folder, argv } = target;
  check();
  await requireUnused(port);
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "so-cmd-canvas-")));
  const stop = new AbortController();
  const lifecycle = AbortSignal.any([signal, stop.signal]);
  try {
    const launch = await fence(repo, temp, port).catch(() => {
      throw new Error("This Mac couldn’t isolate the capture server. Check the project sandbox in Toolroll.");
    });
    const valid = () => {
      lifecycle.throwIfAborted();
      check();
      if (realpathSync(folder) !== folder) throw new Error(interrupted);
    };
    valid();
    let group = 0;
    const server = run(process.execPath, argv, {
      ...launch, cwd: folder, processGroup: true, signal: lifecycle, timeoutMs: 9 * 60_000,
      envAllowlist: [], env: {
        PATH: dirname(process.execPath) + ":/usr/bin:/bin", HOME: temp, TMPDIR: temp, XDG_CONFIG_HOME: temp,
        HOST, PORT: String(port), CI: "1", BROWSER: "none", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      },
      beforeSpawn: () => { valid(); return true; }, onSpawn: pid => { group = pid; },
    }).then(result => {
      stop.abort(new Error(interrupted));
      return result;
    }, () => {
      stop.abort(new Error(interrupted));
      return null;
    });
    const stopServer = async () => {
      stop.abort();
      const result = await server;
      if (result?.containment && "empty" in result.containment && !result.containment.empty) {
        throw new Error("Canvas couldn’t confirm the server stopped. Check the server before trying again.");
      }
      if (group) await requireUnused(port);
    };
    try {
      const deadline = Date.now() + 28_000;
      while (!group || !await owned(port, group)) {
        valid();
        if (Date.now() >= deadline) throw new Error(`The server didn’t listen on ${HOST}:${port}. Check its host and port in Canvas.`);
        await poll(200, undefined, { signal: lifecycle });
      }
      valid();
      const result = await capture(async path => {
        valid();
        const requestSignal = AbortSignal.any([lifecycle, AbortSignal.timeout(15_000)]);
        const socket = connect({ host: HOST, port, family: 4, signal: requestSignal });
        try {
          await new Promise<void>((resolve, reject) => {
            socket.once("connect", resolve);
            socket.on("error", reject);
          });
          const local = socket.localPort;
          if (!local || !await owned(port, group, local) || socket.destroyed) throw new Error(interrupted);
          valid();
          return await readSocket(socket, port, path, requestSignal);
        } finally { socket.destroy(); }
      });
      valid();
      return result;
    } finally {
      await stopServer();
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
