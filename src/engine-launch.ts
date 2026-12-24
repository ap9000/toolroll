/**
 * Launcher and multiplexed NDJSON role client for `toolroll-engine` (Rust daemon).
 *
 * Topology:
 * - Supervised (`toolroll up`): spawns `toolroll-engine serve` with FD 3 (bootstrap JSON),
 *   FD 4 (dump-protected ready handshake), FD 5 (anonymous AF_UNIX socketpair for console),
 *   and FD 6 (anonymous AF_UNIX socketpair for executor), passing FD 5/6 directly to the
 *   matching role child and closing the parent's handles immediately after spawn.
 * - Standalone (`toolroll watch`): spawns an ephemeral `toolroll-engine serve` inheriting one
 *   anonymous socketpair FD (FD 5 -> executor), automatically exiting when the watch stops.
 * - Self-check verifies schema version, baseline shape SHA-256, and bundled SQLite >= 3.54.0;
 *   coexistence check warns once per start on unpatched Node SQLite (< 3.51.3 / < 3.50.7).
 */
import { randomBytes } from "node:crypto";
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { MessagePort } from "node:worker_threads";
import { isPatchedNodeSqlite, warnUnpatchedNodeSqliteOnce } from "./engine-sqlite-floor.js";
import { BASELINE_SCHEMA_VERSION, BASELINE_SHAPE_SHA256 } from "./store-baseline.js";
import { withoutLeadTokenEnv } from "./names.js";

const ENGINE_SELF_CHECK = /^toolroll-engine (\S+) schema (\d+) shape ([0-9a-f]{64}) sqlite (\d+\.\d+\.\d+)$/;
const READY_LINE = '{"ready":"protected"}\n';

export type EngineSelfCheckResult = {
  ok: true;
  binary: string;
  version: string;
  schemaVersion: number;
  baselineShapeSha256: string;
  sqliteVersion: string;
} | {
  ok: false;
  reason: string;
};

let testEngineBinaryOverride: string | null = null;

/** Explicit in-process test seam for engine binary injection (never read from process.env). */
export function setEngineBinaryForTests(binary: string | null): void {
  testEngineBinaryOverride = binary;
  cachedLivenessBin = undefined;
}

/** Locate the native `toolroll-engine` binary: bundled dist/engine/<platform>-<arch>/ first, then local dev build. */
export function resolveEngineBinary(): string | null {
  if (testEngineBinaryOverride !== null) {
    return existsSync(testEngineBinaryOverride) ? realpathSync(testEngineBinaryOverride) : testEngineBinaryOverride;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const pkgRoot = resolve(here, "..");
  const target = `${process.platform}-${process.arch}`;
  const candidates = [
    join(pkgRoot, "dist", "engine", target, "toolroll-engine"),
    join(here, "engine", target, "toolroll-engine"),
    join(pkgRoot, "tui", "target", "release", "toolroll-engine"),
    join(pkgRoot, "tui", "target", "ci", "toolroll-engine"),
    join(pkgRoot, "tui", "target", "debug", "toolroll-engine"),
  ];
  for (const path of candidates) {
    try {
      const stat = lstatSync(path);
      if (stat.isFile() && !stat.isSymbolicLink()) return realpathSync(path);
    } catch { /* try next */ }
  }
  return null;
}

/** What a one-shot engine check runs with: nothing of this process's environment (it reads none). */
export const ENGINE_CHECK_ENV: Readonly<Record<string, string>> = Object.freeze({ PATH: "/usr/bin:/bin" });

/** Verify the binary answers `--version` matching this build's schema version, shape hash, and SQLite floor. */
export function verifyEngineBinary(binary: string): EngineSelfCheckResult {
  const ran = spawnSync(binary, ["--version"], { encoding: "utf8", timeout: 5_000, env: ENGINE_CHECK_ENV });
  if (ran.status !== 0) {
    return { ok: false, reason: `toolroll-engine --version failed (exit ${ran.status}): ${String(ran.stderr).trim()}` };
  }
  const line = String(ran.stdout).trim();
  const match = ENGINE_SELF_CHECK.exec(line);
  if (match === null) return { ok: false, reason: `unexpected self-check line: ${line}` };
  const [, version, schemaRaw, shape, sqliteVersion] = match;
  const schemaVersion = Number(schemaRaw);
  if (schemaVersion !== BASELINE_SCHEMA_VERSION) {
    return { ok: false, reason: `schema mismatch: engine speaks v${schemaVersion}, build speaks v${BASELINE_SCHEMA_VERSION}` };
  }
  if (shape !== BASELINE_SHAPE_SHA256) {
    return { ok: false, reason: `baseline shape mismatch: engine=${shape}, build=${BASELINE_SHAPE_SHA256}` };
  }
  if (!isPatchedNodeSqlite(sqliteVersion)) {
    return { ok: false, reason: `engine SQLite ${sqliteVersion} is below patched floor` };
  }
  return { ok: true, binary, version: version!, schemaVersion, baselineShapeSha256: shape!, sqliteVersion: sqliteVersion! };
}

export type RolePushEvent = { event: string; payload: unknown };

/** The engine said nothing in time. It may only be a busy computer, unlike an engine that exits or refuses. */
class EngineTimeout extends Error {}

/** Multiplexed NDJSON client speaking over an inherited anonymous `socketpair` FD or Duplex stream. */
export class EngineRoleClient {
  private readonly stream: Duplex;
  private readonly token: string;
  private nextId = 1;
  private buffer = "";
  private closed = false;
  private disconnectError: Error | null = null;
  private readonly pending = new Map<number, { resolve: (res: { status: number; body: unknown }) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly eventHandlers: ((event: RolePushEvent) => void)[] = [];
  private readonly disconnectHandlers: ((err: Error) => void)[] = [];

  constructor(stream: Duplex, token: string) {
    this.stream = stream;
    this.token = token;
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => this.onData(chunk));
    stream.on("error", err => this.handleDisconnect(err instanceof Error ? err : new Error(String(err))));
    stream.on("end", () => this.handleDisconnect(new Error("engine channel ended")));
    stream.on("close", () => this.handleDisconnect(new Error("engine channel closed")));
    if (stream.destroyed || stream.errored !== null) {
      this.handleDisconnect(stream.errored ?? new Error("engine channel closed"));
    }
  }

  get disconnected(): boolean {
    return this.closed;
  }

  onDisconnect(handler: (err: Error) => void): () => void {
    if (this.closed) {
      const err = this.disconnectError ?? new Error("engine channel closed");
      queueMicrotask(() => {
        try { handler(err); } catch { /* listener failure must not break transport */ }
      });
      return () => {};
    }
    this.disconnectHandlers.push(handler);
    return () => {
      const idx = this.disconnectHandlers.indexOf(handler);
      if (idx >= 0) this.disconnectHandlers.splice(idx, 1);
    };
  }

  onEvent(handler: (event: RolePushEvent) => void): () => void {
    this.eventHandlers.push(handler);
    return () => {
      const idx = this.eventHandlers.indexOf(handler);
      if (idx >= 0) this.eventHandlers.splice(idx, 1);
    };
  }

  request<T = unknown>(method: "GET" | "POST" | "DELETE", path: string, body: unknown = null, timeoutMs = 10_000): Promise<{ status: number; body: T }> {
    if (this.closed || this.stream.destroyed || this.stream.errored !== null) {
      const err = this.stream.errored ?? this.disconnectError ?? new Error("engine channel closed");
      this.handleDisconnect(err);
      return Promise.reject(err);
    }
    const id = this.nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new EngineTimeout(`engine request ${method} ${path} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: res => resolveReq(res as { status: number; body: T }),
        reject: rejectReq,
        timer,
      });
      const frame = `${JSON.stringify({ id, token: this.token, method, path, body })}\n`;
      try {
        this.stream.write(frame, err => {
          if (err !== null && err !== undefined) {
            this.handleDisconnect(err instanceof Error ? err : new Error(String(err)));
          }
        });
      } catch (err) {
        this.handleDisconnect(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  close(): void {
    this.handleDisconnect(new Error("engine client closed"));
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const nl = this.buffer.indexOf("\n");
      if (nl < 0) break;
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (line === "") continue;
      let parsed: Record<string, unknown>;
      try { parsed = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      if (typeof parsed["id"] === "number") {
        const entry = this.pending.get(parsed["id"]);
        if (entry !== undefined) {
          clearTimeout(entry.timer);
          this.pending.delete(parsed["id"]);
          entry.resolve({ status: Number(parsed["status"] ?? 500), body: parsed["body"] });
        }
      } else if (typeof parsed["event"] === "string") {
        const ev: RolePushEvent = { event: parsed["event"], payload: parsed["payload"] };
        for (const handler of this.eventHandlers) {
          try { handler(ev); } catch { /* listener failure must not break transport */ }
        }
      }
    }
  }

  private handleDisconnect(err: Error): void {
    const first = !this.closed;
    this.closed = true;
    if (this.disconnectError === null) this.disconnectError = err;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(this.disconnectError);
    }
    if (!this.stream.destroyed) {
      try { this.stream.destroy(); } catch { /* ignore */ }
    }
    if (first) {
      for (const handler of [...this.disconnectHandlers]) {
        try { handler(this.disconnectError); } catch { /* listener failure must not break transport */ }
      }
    }
  }
}

export type SpawnEngineOptions = {
  dbPath: string;
  stateDir: string;
  cliSocketPath?: string;
  withConsole?: boolean;
  withExecutor?: boolean;
  ephemeral?: boolean;
  runner?: string;
  repos?: readonly string[];
  readerThreads?: number;
  disableCheckpointer?: boolean;
  skipSqliteFloorCheck?: boolean;
  onLog?: (line: string) => void;
};

export type SpawnedEngine = {
  child: ChildProcess;
  binary: string;
  consoleStream: Duplex | null;
  consoleToken: string | null;
  executorStream: Duplex | null;
  executorToken: string | null;
  stop: (timeoutMs?: number) => Promise<void>;
};

function mintRoleToken(generation = 1): string {
  return `${generation}:${randomBytes(32).toString("hex")}`;
}

function safeLog(onLog: ((line: string) => void) | undefined, line: string): void {
  if (onLog === undefined) return;
  try {
    onLog(line);
  } catch {
    /* logging failure must never disrupt engine I/O or recovery */
  }
}

/**
 * Spawn `toolroll-engine serve` with dump-protection FD 4 handshake, FD 3 JSON bootstrap,
 * and anonymous `socketpair` FDs (5 = console, 6 = executor).
 */
export async function spawnEngine(options: SpawnEngineOptions, startupSignal?: AbortSignal): Promise<SpawnedEngine> {
  startupSignal?.throwIfAborted();
  if (options.skipSqliteFloorCheck !== true) {
    warnUnpatchedNodeSqliteOnce({
      ...(options.onLog === undefined ? {} : { write: line => safeLog(options.onLog, line) }),
    });
  }
  const binary = resolveEngineBinary();
  if (binary === null) throw new Error("toolroll-engine binary not found; build tui/crates/toolroll-engine first");
  const checked = verifyEngineBinary(binary);
  if (!checked.ok) throw new Error(checked.reason);

  const withConsole = options.withConsole === true;
  const withExecutor = options.withExecutor === true;
  const consoleToken = withConsole ? mintRoleToken(1) : null;
  const executorToken = withExecutor ? mintRoleToken(1) : null;

  const stdio: ("ignore" | "pipe")[] = ["ignore", "pipe", "pipe", "pipe", "pipe"];
  let consoleFd: number | null = null;
  let executorFd: number | null = null;
  if (withConsole) { consoleFd = stdio.length; stdio.push("pipe"); }
  if (withExecutor) { executorFd = stdio.length; stdio.push("pipe"); }

  // Only the owner handles terminal signals. Its executor socket closes even on SIGKILL, ending the ephemeral engine.
  const detached = withExecutor && options.ephemeral === true;
  const child = spawn(binary, ["serve"], { stdio, detached, env: withoutLeadTokenEnv(process.env) });
  const configStream = child.stdio[3] as Duplex;
  const readyStream = child.stdio[4] as Duplex;
  const consoleStream = consoleFd !== null ? (child.stdio[consoleFd] as Duplex) : null;
  const executorStream = executorFd !== null ? (child.stdio[executorFd] as Duplex) : null;

  // Attach error listeners to the child and every stdio/IPC pipe immediately at spawn time: on Linux, FD 3+ pipes are
  // AF_UNIX socketpairs, and an abrupt engine exit (or SIGTERM before FD 3 is drained) delivers ECONNRESET on read.
  const logPipeError = (label: string) => (err: Error): void => {
    safeLog(options.onLog, `toolroll-engine ${label} pipe error: ${err.message}`);
  };
  child.on("error", err => {
    safeLog(options.onLog, `toolroll-engine process error: ${err.message}`);
  });
  child.stdout?.on("error", logPipeError("stdout"));
  child.stderr?.on("error", logPipeError("stderr"));
  configStream.on("error", logPipeError("config"));
  readyStream.on("error", logPipeError("ready"));
  consoleStream?.on("error", () => {});
  executorStream?.on("error", () => {});

  const destroyPipes = (): void => {
    for (const s of [configStream, readyStream, consoleStream, executorStream, child.stdout, child.stderr]) {
      if (s !== null && s !== undefined && !s.destroyed) {
        try { s.destroy(); } catch { /* ignore */ }
      }
    }
  };

  const stderrLines: string[] = [];
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    for (const line of chunk.split("\n")) {
      if (line.trim() === "") continue;
      if (stderrLines.length < 32) stderrLines.push(line);
      safeLog(options.onLog, line);
    }
  });
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    for (const line of chunk.split("\n")) {
      if (line.trim() !== "") safeLog(options.onLog, line);
    }
  });

  // Wait for FD 4 dump-protection ready line before sending capability tokens on FD 3.
  try {
    await new Promise<void>((resolveReady, rejectReady) => {
      let seen = "";
      let settled = false;
      const settle = (err?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.off("exit", onExit);
        child.off("error", onChildError);
        startupSignal?.removeEventListener("abort", onAbort);
        readyStream.off("data", onReadyData);
        readyStream.off("error", onReadyError);
        readyStream.off("close", onReadyClose);
        if (err !== undefined) rejectReady(err);
        else resolveReady();
      };
      const timer = setTimeout(() => {
        settle(new EngineTimeout(`toolroll-engine did not report ready within 5s: ${stderrLines.join(" | ")}`));
      }, 5_000);
      timer.unref?.();
      const onAbort = () => {
        settle(new Error("Aborted or timed out starting the supervision engine"));
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        settle(new Error(`toolroll-engine exited before ready (code=${code}, signal=${signal}): ${stderrLines.join(" | ")}`));
      };
      const onChildError = (err: Error) => {
        settle(new Error(`toolroll-engine failed to start (${err.message}): ${stderrLines.join(" | ")}`));
      };
      const onReadyError = (err: Error) => {
        settle(new Error(`toolroll-engine ready pipe failed (${err.message}): ${stderrLines.join(" | ")}`));
      };
      const onReadyClose = () => {
        settle(new Error(`toolroll-engine ready pipe closed before ready: ${stderrLines.join(" | ")}`));
      };
      const onReadyData = (chunk: string) => {
        seen += chunk;
        if (seen.includes(READY_LINE)) {
          readyStream.destroy();
          settle();
        }
      };
      child.once("exit", onExit);
      child.once("error", onChildError);
      startupSignal?.addEventListener("abort", onAbort, { once: true });
      if (startupSignal?.aborted) {
        onAbort();
        return;
      }
      readyStream.setEncoding("utf8");
      readyStream.on("data", onReadyData);
      readyStream.once("error", onReadyError);
      readyStream.once("close", onReadyClose);
    });
  } catch (err) {
    destroyPipes();
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGKILL"); } catch { /* gone */ }
    }
    throw err;
  }

  const bootstrapPayload = {
    dbPath: options.dbPath,
    stateDir: options.stateDir,
    ...(options.cliSocketPath === undefined ? {} : { cliSocketPath: options.cliSocketPath }),
    ...(consoleFd === null ? {} : { consoleFd, consoleToken }),
    ...(executorFd === null ? {} : { executorFd, executorToken }),
    ephemeral: options.ephemeral === true,
    ...(options.readerThreads === undefined ? {} : { readerThreads: options.readerThreads }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
    ...(options.repos === undefined ? {} : { repos: [...options.repos] }),
    disableCheckpointer: options.disableCheckpointer === true,
    homeDir: homedir(),
  };
  // Drain EOF on the read half of FD 3 so it closes once the engine finishes reading; peer reset on early exit is handled by the error listener above.
  configStream.once("end", () => { if (!configStream.destroyed) configStream.destroy(); });
  configStream.resume();
  configStream.end(JSON.stringify(bootstrapPayload));

  const stop = async (timeoutMs = 5_000): Promise<void> => {
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>(done => {
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          done();
        };
        const timer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* gone */ }
        }, timeoutMs);
        timer.unref?.();
        child.once("exit", finish);
        try { child.kill("SIGTERM"); } catch { finish(); }
      });
    }
    destroyPipes();
  };

  return { child, binary, consoleStream, consoleToken, executorStream, executorToken, stop };
}

/** What dispatch, git guards, supervision, and liveness need from an engine: requests and pushed events. */
export type EngineChannel = Pick<EngineRoleClient, "request" | "onEvent">;

let currentEngineClient: EngineChannel | null = null;
let cachedLivenessBin: string | null | undefined = undefined;

/** Attach this thread's live `toolroll-engine` channel (main worker thread or bridged `worker_thread`). */
export function setActiveEngineClient(client: EngineChannel | null): void {
  currentEngineClient = client;
}

/** Return this thread's live `toolroll-engine` channel, or null when running offline / without a daemon. */
export function activeEngineClient(): EngineChannel | null {
  return currentEngineClient;
}

function resolvedLivenessBinary(): string | null {
  if (testEngineBinaryOverride !== null) return testEngineBinaryOverride;
  if (cachedLivenessBin === undefined) cachedLivenessBin = resolveEngineBinary();
  return cachedLivenessBin;
}

/** Run a one-shot `toolroll-engine liveness <args>` check with minimal env; returns parsed JSON or null. */
export function execEngineLivenessSync<T>(args: readonly string[], timeoutMs = 5_000): T | null {
  const bin = resolvedLivenessBinary();
  if (bin === null) return null;
  const ran = spawnSync(bin, ["liveness", ...args], {
    cwd: "/",
    env: ENGINE_CHECK_ENV,
    encoding: "utf8",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: 8 * 1024 * 1024,
  });
  if (ran.status !== 0 || typeof ran.stdout !== "string") return null;
  try {
    return JSON.parse(ran.stdout.trim()) as T;
  } catch {
    return null;
  }
}

/** Non-blocking one-shot `toolroll-engine liveness <args>` for startup adoption (never blocks the worker event loop). */
export function execEngineLivenessAsync<T>(args: readonly string[], timeoutMs = 5_000): Promise<T | null> {
  const bin = resolvedLivenessBinary();
  if (bin === null) return Promise.resolve(null);
  return new Promise(resolveCall => {
    execFile(bin, ["liveness", ...args], {
      cwd: "/",
      env: ENGINE_CHECK_ENV,
      encoding: "utf8",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: 8 * 1024 * 1024,
    }, (err, stdout) => {
      if (err !== null || typeof stdout !== "string") {
        resolveCall(null);
        return;
      }
      try {
        resolveCall(JSON.parse(stdout.trim()) as T);
      } catch {
        resolveCall(null);
      }
    });
  });
}

type PortEngineReqMsg = { type: "engine-req"; id: number; method: "GET" | "POST" | "DELETE"; path: string; body: unknown; timeoutMs: number };
type PortEngineResMsg =
  | { type: "engine-res"; id: number; ok: true; status: number; body: unknown }
  | { type: "engine-res"; id: number; ok: false; error: string }
  | { type: "engine-event"; event: RolePushEvent };

/** Bridge a parent thread's `EngineChannel` over a `MessagePort` into a `worker_thread`. */
export function bridgeEngineToPort(engine: EngineChannel, port: MessagePort): () => void {
  const onMsg = (msg: PortEngineReqMsg) => {
    if (msg?.type !== "engine-req") return;
    void engine.request(msg.method, msg.path, msg.body, msg.timeoutMs).then(
      res => { try { port.postMessage({ type: "engine-res", id: msg.id, ok: true, status: res.status, body: res.body } satisfies PortEngineResMsg); } catch { /* port closed */ } },
      err => { try { port.postMessage({ type: "engine-res", id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) } satisfies PortEngineResMsg); } catch { /* port closed */ } },
    );
  };
  port.on("message", onMsg);
  const offEvent = engine.onEvent(event => {
    try { port.postMessage({ type: "engine-event", event } satisfies PortEngineResMsg); } catch { /* port closed */ }
  });
  return () => {
    offEvent();
    port.off("message", onMsg);
    try { port.close(); } catch { /* closed */ }
  };
}

/** Worker-thread side of `bridgeEngineToPort`, implementing `EngineChannel` over the transferred `MessagePort`. */
export class PortEngineChannel implements EngineChannel {
  private readonly port: MessagePort;
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<number, { resolve: (res: { status: number; body: unknown }) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly handlers: ((event: RolePushEvent) => void)[] = [];

  constructor(port: MessagePort) {
    this.port = port;
    port.on("message", (msg: PortEngineResMsg) => {
      if (msg?.type === "engine-event") {
        for (const handler of [...this.handlers]) {
          try { handler(msg.event); } catch { /* isolate listener failure */ }
        }
        return;
      }
      if (msg?.type === "engine-res") {
        const entry = this.pending.get(msg.id);
        if (entry === undefined) return;
        clearTimeout(entry.timer);
        this.pending.delete(msg.id);
        if (msg.ok) entry.resolve({ status: msg.status, body: msg.body });
        else entry.reject(new Error(msg.error));
      }
    });
    port.on("close", () => this.failAll(new Error("engine port closed")));
  }

  request<T = unknown>(method: "GET" | "POST" | "DELETE", path: string, body: unknown = null, timeoutMs = 10_000): Promise<{ status: number; body: T }> {
    if (this.closed) return Promise.reject(new Error("engine port closed"));
    const id = this.nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error(`engine port request ${method} ${path} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: res => resolveReq(res as { status: number; body: T }),
        reject: rejectReq,
        timer,
      });
      try {
        this.port.postMessage({ type: "engine-req", id, method, path, body, timeoutMs } satisfies PortEngineReqMsg);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectReq(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  onEvent(handler: (event: RolePushEvent) => void): () => void {
    this.handlers.push(handler);
    return () => {
      const idx = this.handlers.indexOf(handler);
      if (idx >= 0) this.handlers.splice(idx, 1);
    };
  }

  close(): void {
    this.failAll(new Error("engine port closed"));
    try { this.port.close(); } catch { /* ignore */ }
  }

  private failAll(err: Error): void {
    this.closed = true;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(err);
    }
  }
}

export type DurableLaunchRegistration =
  | { phase: "before-host-spawn" }
  | { phase: "host-launch-started"; hostDirName: string; specDigest: string; pid: number; started: string };

/** Register an engine-owned durable launch record (`run_launch:<runId>`) via Executor IPC. */
export async function registerRunHostLaunch(
  engine: EngineChannel,
  runId: number,
  registration: DurableLaunchRegistration,
): Promise<{ ok: boolean; status: number; error?: string }> {
  const res = await engine.request<{ ok?: boolean; error?: string }>(
    "POST",
    `/v1/supervise/runs/${runId}/launch`,
    registration,
    10_000,
  );
  if (res.status === 200) return { ok: true, status: 200 };
  return { ok: false, status: res.status, error: res.body?.error ?? `status ${res.status}` };
}

export type EngineAbsenceProof =
  | { outcome: "proven-absent"; runId: number; mode: string; witnessesChecked: number; hostState: string }
  | { outcome: "not-proven"; blockers: { code: string; [key: string]: unknown }[] };

/** Request a fail-closed 5-condition proof-of-absence from the live engine (ID-only route). */
export async function proveRunAbsentViaEngine(
  engine: EngineChannel,
  runId: number,
  mode: "processless-claim" | "recovery-before-redispatch",
): Promise<EngineAbsenceProof> {
  const res = await engine.request<EngineAbsenceProof>(
    "POST",
    "/v1/liveness/prove-absence",
    { runId, mode },
    10_000,
  );
  if (res.status !== 200 || res.body === null || typeof res.body !== "object") {
    return { outcome: "not-proven", blockers: [{ code: "engine-state-unavailable" }] };
  }
  return res.body;
}

/** Request an HMAC + TOCTOU runner-holder exit proof from the live engine (ID-only route). */
export async function proveRunnerHolderGoneViaEngine(
  engine: EngineChannel,
  runner: string,
): Promise<{ gone: true; detail: string } | { gone: false; why: string }> {
  const res = await engine.request<{ gone?: string; detail?: string; why?: string }>(
    "POST",
    "/v1/liveness/prove-holder-gone",
    { runner },
    10_000,
  );
  if (res.status === 200 && res.body?.gone === "gone" && typeof res.body.detail === "string") {
    return { gone: true, detail: res.body.detail };
  }
  return { gone: false, why: typeof res.body?.why === "string" ? res.body.why : `engine status ${res.status}` };
}

/** Default backoff delays between consecutive engine restart attempts (1s -> 60s cap). */
export const ENGINE_RESTART_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000] as const;
const HEALTH_PROBE_TIMEOUT_MS = 5_000;
/** Consecutive failed restart attempts before a persistent failure is surfaced once and retries continue quietly. */
const PERSISTENT_FAILURE_THRESHOLD = 3;

export type OwnEngineOptions = Omit<SpawnEngineOptions, "withConsole" | "withExecutor" | "ephemeral"> & {
  /** Backoff schedule (ms) for consecutive restart attempts; defaults to `ENGINE_RESTART_BACKOFF_MS` (1s -> 60s). */
  restartBackoffMs?: readonly number[];
  /** Timeout (ms) for the executor `GET /v1/health` readiness probe after spawn. */
  healthTimeoutMs?: number;
  /** Invoked whenever engine availability transitions (`false` once the engine exits/stays down, `true` when recovered). */
  onAvailabilityChange?: (available: boolean) => void;
};

/** Wait briefly for an exiting engine's stderr pipe to drain so startup errors (e.g. `open db failed`) are captured. */
async function drainStartupStderr(engine: SpawnedEngine): Promise<void> {
  const stderr = engine.child.stderr;
  if (stderr === null || stderr.destroyed || stderr.readableEnded) return;
  await new Promise<void>(done => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stderr.off("end", finish);
      stderr.off("close", finish);
      stderr.off("error", finish);
      done();
    };
    const timer = setTimeout(finish, 200);
    timer.unref?.();
    stderr.once("end", finish);
    stderr.once("close", finish);
    stderr.once("error", finish);
  });
}

/**
 * A worker's own engine (`toolroll up`'s worker role and a standalone `toolroll watch` alike): an ephemeral
 * `toolroll-engine` child on an anonymous socketpair, ended with its parent, and started again whenever it exits on its
 * own, so a crashed engine never leaves the builder silently not building. Requests made while it restarts fail and are
 * retried by their callers; each engine is verified with `GET /v1/health` (confirming database open and executor
 * readiness) before resetting backoff or announcing `dispatch.ready`, and persistent startup failures are surfaced once
 * while backing off up to 60s.
 */
export class OwnEngine implements EngineChannel {
  private engine: SpawnedEngine;
  private client: EngineRoleClient;
  private readonly handlers: ((event: RolePushEvent) => void)[] = [];
  private readonly detach = new Map<(event: RolePushEvent) => void, () => void>();
  private readonly availabilityHandlers: ((available: boolean) => void)[] = [];
  private available = true;
  private stopped = false;
  private failures = 0;
  private restartFailures = 0;
  private persistentFailureReported = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlightRestart: Promise<void> | null = null;
  private startingClient: EngineRoleClient | null = null;
  private readonly options: SpawnEngineOptions;
  private readonly backoffMs: readonly number[];
  private readonly healthTimeoutMs: number;

  private constructor(
    options: SpawnEngineOptions,
    backoffMs: readonly number[],
    healthTimeoutMs: number,
    engine: SpawnedEngine,
    client: EngineRoleClient,
    onAvailabilityChange?: (available: boolean) => void,
  ) {
    this.options = options;
    this.backoffMs = backoffMs;
    this.healthTimeoutMs = healthTimeoutMs;
    this.engine = engine;
    this.client = client;
    if (onAvailabilityChange !== undefined) this.availabilityHandlers.push(onAvailabilityChange);
    this.watch();
  }

  /** Start the first engine and verify it opened the database; its failure is the caller's to say. One too slow to
   * answer is stopped and replaced once, as a later one would be, so a busy moment doesn't end the builder. */
  static async start(options: OwnEngineOptions, startupSignal?: AbortSignal): Promise<OwnEngine> {
    const { restartBackoffMs, healthTimeoutMs: rawHealthTimeoutMs, onAvailabilityChange, ...spawnBase } = options;
    const full: SpawnEngineOptions = { ...spawnBase, withExecutor: true, ephemeral: true };
    const backoffMs = restartBackoffMs !== undefined && restartBackoffMs.length > 0
      ? [...restartBackoffMs]
      : ENGINE_RESTART_BACKOFF_MS;
    const healthTimeoutMs = rawHealthTimeoutMs ?? HEALTH_PROBE_TIMEOUT_MS;
    const launch = () => OwnEngine.launchAndVerify(full, healthTimeoutMs, undefined, startupSignal);
    const { engine, client } = await launch().catch(async error => {
      if (!(error instanceof EngineTimeout) || startupSignal?.aborted) throw error;
      const wait = backoffMs[0]!;
      safeLog(options.onLog, `toolroll-engine was too slow to start (${error.message}); trying again in ${wait / 1000}s`);
      await delay(wait, undefined, { signal: startupSignal }).catch(() => {
        throw new Error("Aborted or timed out starting the supervision engine");
      });
      return launch();
    });
    return new OwnEngine(full, backoffMs, healthTimeoutMs, engine, client, onAvailabilityChange);
  }

  private static clientOf(engine: SpawnedEngine): EngineRoleClient {
    if (engine.executorStream === null || engine.executorToken === null) throw new Error("toolroll-engine started without its executor channel");
    return new EngineRoleClient(engine.executorStream, engine.executorToken);
  }

  private static async launchAndVerify(
    options: SpawnEngineOptions,
    healthTimeoutMs: number,
    track?: {
      isStopped: () => boolean;
      setStarting: (client: EngineRoleClient | null) => void;
    },
    startupSignal?: AbortSignal,
  ): Promise<{ engine: SpawnedEngine; client: EngineRoleClient }> {
    const startupLogs: string[] = [];
    let verified = false;
    const spawnOpts: SpawnEngineOptions = {
      ...options,
      onLog: line => {
        if (!verified) {
          if (startupLogs.length < 32) startupLogs.push(line);
          return;
        }
        safeLog(options.onLog, line);
      },
    };
    const engine = await spawnEngine(spawnOpts, startupSignal);
    if (track?.isStopped() || startupSignal?.aborted) {
      await engine.stop(2_000).catch(() => {});
      throw new Error(startupSignal?.aborted ? "Aborted or timed out starting the supervision engine" : "engine stopped during startup");
    }
    let client: EngineRoleClient;
    try {
      client = OwnEngine.clientOf(engine);
    } catch (err) {
      await engine.stop(2_000).catch(() => {});
      throw err;
    }
    track?.setStarting(client);
    const onAbort = () => { client.close(); };
    startupSignal?.addEventListener("abort", onAbort, { once: true });
    try {
      if (startupSignal?.aborted) throw new Error("Aborted or timed out starting the supervision engine");
      // `GET /v1/health` is served only after `EngineDb::open` and role-stream setup succeed.
      const health = await client.request<{ ok?: boolean }>("GET", "/v1/health", null, healthTimeoutMs);
      if (health.status !== 200 || health.body?.ok !== true) {
        throw new Error(`toolroll-engine health check failed (status ${health.status})`);
      }
      if (track?.isStopped()) {
        throw new Error("engine stopped during startup");
      }
      if (startupSignal?.aborted) {
        throw new Error("Aborted or timed out starting the supervision engine");
      }
      if (client.disconnected || engine.child.exitCode !== null || engine.child.signalCode !== null) {
        throw new Error("toolroll-engine exited immediately after health check");
      }
      verified = true;
      for (const line of startupLogs) safeLog(options.onLog, line);
      return { engine, client };
    } catch (err) {
      const wasDisconnected = client.disconnected;
      client.close();
      if (!track?.isStopped() && !startupSignal?.aborted && (wasDisconnected || engine.child.exitCode !== null || engine.child.signalCode !== null)) {
        await drainStartupStderr(engine);
      }
      await engine.stop(2_000).catch(() => {});
      if (startupSignal?.aborted) {
        throw new Error("Aborted or timed out starting the supervision engine");
      }
      if (err instanceof EngineTimeout) throw new EngineTimeout([err.message, ...startupLogs].join(" | "));
      throw new Error(startupLogs.length > 0 ? startupLogs.join(" | ") : (err instanceof Error ? err.message : String(err)));
    } finally {
      startupSignal?.removeEventListener("abort", onAbort);
      track?.setStarting(null);
    }
  }

  request<T = unknown>(method: "GET" | "POST" | "DELETE", path: string, body: unknown = null, timeoutMs = 10_000): Promise<{ status: number; body: T }> {
    return this.client.request<T>(method, path, body, timeoutMs);
  }

  isAvailable(): boolean {
    return this.available && !this.stopped;
  }

  onAvailability(handler: (available: boolean) => void): () => void {
    this.availabilityHandlers.push(handler);
    return () => {
      const at = this.availabilityHandlers.indexOf(handler);
      if (at >= 0) this.availabilityHandlers.splice(at, 1);
    };
  }

  private setAvailable(next: boolean): void {
    if (this.available === next) return;
    this.available = next;
    for (const handler of [...this.availabilityHandlers]) {
      try { handler(next); } catch { /* a listener's failure stays its own */ }
    }
  }

  onEvent(handler: (event: RolePushEvent) => void): () => void {
    this.handlers.push(handler);
    this.detach.set(handler, this.client.onEvent(handler));
    return () => {
      const at = this.handlers.indexOf(handler);
      if (at >= 0) this.handlers.splice(at, 1);
      this.detach.get(handler)?.();
      this.detach.delete(handler);
    };
  }

  private scheduleRestart(): number | null {
    if (this.stopped || this.restartTimer !== null) return null;
    const wait = this.backoffMs[Math.min(this.failures, this.backoffMs.length - 1)]!;
    this.failures += 1;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      void this.restart();
    }, wait);
    this.restartTimer.unref?.();
    return wait;
  }

  private emitLocal(event: RolePushEvent): void {
    for (const handler of [...this.handlers]) {
      try { handler(event); } catch { /* a listener's failure stays its own */ }
    }
  }

  private watch(): void {
    const engine = this.engine;
    const client = this.client;
    let handled = false;
    const onDown = (why: string): void => {
      if (handled || this.stopped || engine !== this.engine) return;
      handled = true;
      let wait: number | null = null;
      try {
        // Arm the restart timer before closing or logging so a callback failure can never wedge recovery.
        wait = this.scheduleRestart();
        client.close();
        if (engine.child.exitCode === null && engine.child.signalCode === null) {
          void engine.stop(2_000).catch(() => {}).finally(() => {
            if (!this.stopped && this.engine === engine) this.setAvailable(false);
          });
        } else {
          this.setAvailable(false);
        }
      } finally {
        if (!this.stopped && this.restartTimer === null && engine === this.engine) {
          wait = this.scheduleRestart();
        }
      }
      if (wait !== null) {
        safeLog(this.options.onLog, `toolroll-engine stopped on its own (${why}); starting it again in ${wait / 1000}s`);
      }
    };
    if (engine.child.exitCode !== null || engine.child.signalCode !== null) {
      queueMicrotask(() => onDown(engine.child.signalCode ?? `exit ${engine.child.exitCode}`));
    } else {
      engine.child.once("exit", (code, signal) => onDown(signal ?? `exit ${code}`));
    }
    client.onDisconnect(err => onDown(err.message));
  }

  private restart(): Promise<void> {
    const run = this.runRestart();
    this.inFlightRestart = run;
    void run.finally(() => {
      if (this.inFlightRestart === run) this.inFlightRestart = null;
    });
    return run;
  }

  private async runRestart(): Promise<void> {
    if (this.stopped) return;
    let launched: { engine: SpawnedEngine; client: EngineRoleClient };
    try {
      launched = await OwnEngine.launchAndVerify(this.options, this.healthTimeoutMs, {
        isStopped: () => this.stopped,
        setStarting: client => { this.startingClient = client; },
      });
    } catch (error) {
      if (this.stopped) return;
      this.restartFailures += 1;
      const wait = this.scheduleRestart();
      if (wait !== null) {
        const detail = error instanceof Error ? error.message : String(error);
        const maxWait = this.backoffMs[this.backoffMs.length - 1]!;
        if (this.restartFailures >= PERSISTENT_FAILURE_THRESHOLD) {
          if (!this.persistentFailureReported) {
            this.persistentFailureReported = true;
            safeLog(
              this.options.onLog,
              `toolroll-engine still can't start (${detail}); retrying quietly in ${wait / 1000}s (up to every ${maxWait / 1000}s) until it recovers`,
            );
            this.emitLocal({ event: "engine.unavailable", payload: { reason: detail, attempts: this.restartFailures } });
          }
        } else {
          safeLog(
            this.options.onLog,
            `toolroll-engine couldn't start again (${detail}); trying again in ${wait / 1000}s`,
          );
        }
      }
      return;
    }
    if (this.stopped) {
      launched.client.close();
      await launched.engine.stop(2_000).catch(() => {});
      return;
    }
    this.engine = launched.engine;
    this.client = launched.client;
    this.failures = 0;
    this.restartFailures = 0;
    this.persistentFailureReported = false;
    for (const off of this.detach.values()) off();
    this.detach.clear();
    for (const handler of this.handlers) this.detach.set(handler, this.client.onEvent(handler));
    this.watch();
    this.setAvailable(true);
    safeLog(this.options.onLog, "toolroll-engine started again");
    this.emitLocal({ event: "dispatch.ready", payload: { reason: "restart" } });
  }

  /** Suppress automatic restarts once the owning worker starts shutting down, so a SIGTERM that reaches
   * `toolroll-engine` before the worker finishes draining never spawns a replacement mid-shutdown. */
  suppressRestarts(): void {
    this.stopped = true;
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  async stop(): Promise<void> {
    this.suppressRestarts();
    this.startingClient?.close();
    this.client.close();
    await this.engine.stop();
    if (this.inFlightRestart !== null) {
      await this.inFlightRestart;
    }
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.setAvailable(false);
  }
}
