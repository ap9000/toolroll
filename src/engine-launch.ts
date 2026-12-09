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
 *   coexistence preflight refuses unpatched Node SQLite (< 3.51.3 / < 3.50.7).
 */
import { randomBytes } from "node:crypto";
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import type { MessagePort } from "node:worker_threads";
import { assertPatchedNodeSqliteForCoexistence, isPatchedNodeSqlite } from "./engine-sqlite-floor.js";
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

/** Locate the native `toolroll-engine` binary: bundled dist/engine/<platform>-<arch>/ first, then local dev build. */
export function resolveEngineBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  const override = env["TOOLROLL_ENGINE_BIN"];
  if (typeof override === "string" && override !== "" && existsSync(override)) return realpathSync(override);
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

/** Multiplexed NDJSON client speaking over an inherited anonymous `socketpair` FD or Duplex stream. */
export class EngineRoleClient {
  private readonly stream: Duplex;
  private readonly token: string;
  private nextId = 1;
  private buffer = "";
  private closed = false;
  private readonly pending = new Map<number, { resolve: (res: { status: number; body: unknown }) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly eventHandlers: ((event: RolePushEvent) => void)[] = [];

  constructor(stream: Duplex, token: string) {
    this.stream = stream;
    this.token = token;
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => this.onData(chunk));
    stream.on("error", err => this.failAll(err instanceof Error ? err : new Error(String(err))));
    stream.on("close", () => this.failAll(new Error("engine channel closed")));
  }

  onEvent(handler: (event: RolePushEvent) => void): () => void {
    this.eventHandlers.push(handler);
    return () => {
      const idx = this.eventHandlers.indexOf(handler);
      if (idx >= 0) this.eventHandlers.splice(idx, 1);
    };
  }

  request<T = unknown>(method: "GET" | "POST" | "DELETE", path: string, body: unknown = null, timeoutMs = 10_000): Promise<{ status: number; body: T }> {
    if (this.closed) return Promise.reject(new Error("engine channel closed"));
    const id = this.nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error(`engine request ${method} ${path} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: res => resolveReq(res as { status: number; body: T }),
        reject: rejectReq,
        timer,
      });
      const frame = `${JSON.stringify({ id, token: this.token, method, path, body })}\n`;
      this.stream.write(frame, err => {
        if (err !== null && err !== undefined) {
          const entry = this.pending.get(id);
          if (entry !== undefined) {
            clearTimeout(entry.timer);
            this.pending.delete(id);
            entry.reject(err);
          }
        }
      });
    });
  }

  close(): void {
    this.closed = true;
    this.failAll(new Error("engine client closed"));
    this.stream.destroy();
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

  private failAll(err: Error): void {
    this.closed = true;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(err);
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
  enableLiveBackup?: boolean;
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

/**
 * Spawn `toolroll-engine serve` with dump-protection FD 4 handshake, FD 3 JSON bootstrap,
 * and anonymous `socketpair` FDs (5 = console, 6 = executor).
 */
export async function spawnEngine(options: SpawnEngineOptions): Promise<SpawnedEngine> {
  if (options.skipSqliteFloorCheck !== true) {
    assertPatchedNodeSqliteForCoexistence();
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

  const child = spawn(binary, ["serve"], { stdio, env: withoutLeadTokenEnv(process.env) });
  const stderrLines: string[] = [];
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    for (const line of chunk.split("\n")) {
      if (line.trim() === "") continue;
      stderrLines.push(line);
      options.onLog?.(line);
    }
  });
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    for (const line of chunk.split("\n")) {
      if (line.trim() !== "") options.onLog?.(line);
    }
  });

  const configStream = child.stdio[3] as Duplex;
  const readyStream = child.stdio[4] as Duplex;
  const consoleStream = consoleFd !== null ? (child.stdio[consoleFd] as Duplex) : null;
  const executorStream = executorFd !== null ? (child.stdio[executorFd] as Duplex) : null;

  // Wait for FD 4 dump-protection ready line before sending capability tokens on FD 3.
  await new Promise<void>((resolveReady, rejectReady) => {
    let seen = "";
    const timer = setTimeout(() => {
      rejectReady(new Error(`toolroll-engine did not report ready within 5s: ${stderrLines.join(" | ")}`));
    }, 5_000);
    timer.unref?.();
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      rejectReady(new Error(`toolroll-engine exited before ready (code=${code}, signal=${signal}): ${stderrLines.join(" | ")}`));
    };
    child.once("exit", onExit);
    readyStream.setEncoding("utf8");
    readyStream.on("data", (chunk: string) => {
      seen += chunk;
      if (seen.includes(READY_LINE)) {
        clearTimeout(timer);
        child.off("exit", onExit);
        readyStream.destroy();
        resolveReady();
      }
    });
  });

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
    enableLiveBackup: options.enableLiveBackup === true,
    homeDir: homedir(),
  };
  configStream.end(JSON.stringify(bootstrapPayload));

  const stop = async (timeoutMs = 5_000): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>(done => {
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* gone */ }
      }, timeoutMs);
      timer.unref?.();
      child.once("exit", () => { clearTimeout(timer); done(); });
      try { child.kill("SIGTERM"); } catch { clearTimeout(timer); done(); }
    });
  };

  return { child, binary, consoleStream, consoleToken, executorStream, executorToken, stop };
}

/** What dispatch, git guards, supervision, and liveness need from an engine: requests and pushed events. */
export type EngineChannel = Pick<EngineRoleClient, "request" | "onEvent">;

let currentEngineClient: EngineChannel | null = null;
let currentEngineDbPath: string | null = null;
let cachedLivenessBin: string | null | undefined = undefined;

function canonicalPathMaybe(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

/** Attach this thread's live `toolroll-engine` channel (main worker thread or bridged `worker_thread`). */
export function setActiveEngineClient(client: EngineChannel | null, dbPath: string | null = null): void {
  currentEngineClient = client;
  currentEngineDbPath = client === null || dbPath === null ? null : canonicalPathMaybe(dbPath);
}

/** Return this thread's live `toolroll-engine` channel, or null when running offline / without a daemon. */
export function activeEngineClient(): EngineChannel | null {
  return currentEngineClient;
}

/** Return the active engine channel only when it owns `dbPath` (or when no `dbPath` filter is supplied). */
export function activeEngineClientFor(dbPath: string | null | undefined): EngineChannel | null {
  if (currentEngineClient === null) return null;
  if (dbPath === undefined || dbPath === null || currentEngineDbPath === null) return currentEngineClient;
  return canonicalPathMaybe(dbPath) === currentEngineDbPath ? currentEngineClient : null;
}

/** Return a Store's main SQLite file path, or null for an in-memory database. */
export function databaseFileOf(db: { prepare: (sql: string) => { all: (...params: unknown[]) => Record<string, unknown>[] } }): string | null {
  const main = db.prepare("PRAGMA database_list").all().find(row => row["name"] === "main");
  const file = main?.["file"];
  return typeof file === "string" && file !== "" && file !== ":memory:" ? file : null;
}

function resolveEngineBinForCall(): string {
  let bin: string | null;
  const override = process.env["TOOLROLL_ENGINE_BIN"];
  if (typeof override === "string" && override !== "") bin = override;
  else {
    if (cachedLivenessBin === undefined) cachedLivenessBin = resolveEngineBinary();
    bin = cachedLivenessBin;
  }
  if (bin === null) throw new Error("toolroll-engine binary not found");
  return bin;
}

/** Run a Slice 3 housekeeping operation via live engine IPC when attached to the same DB, else async CLI off the Node event loop. */
export async function execEngineHousekeepingAsync<T>(
  group: string,
  op: string,
  body: Record<string, unknown>,
  options: { dbPath?: string | null; route?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const payload: Record<string, unknown> = {
    ...body,
    ...(options.dbPath !== undefined && options.dbPath !== null ? { db: options.dbPath } : {}),
    home: typeof body["home"] === "string" ? body["home"] : homedir(),
    holderPid: process.pid,
  };
  const engine = activeEngineClientFor(options.dbPath);
  if (engine !== null && (options.dbPath === undefined || options.dbPath !== null)) {
    const route = options.route ?? `/v1/housekeeping/${group}/${op}`;
    const res = await engine.request<T>("POST", route, payload, timeoutMs);
    if (res.status === 200) return res.body;
    const msg = typeof (res.body as { error?: unknown } | null)?.error === "string"
      ? String((res.body as { error: string }).error)
      : `engine housekeeping ${group}/${op} failed (${res.status})`;
    throw new Error(msg);
  }
  const serialized = JSON.stringify(payload);
  let jsonFile: string | null = null;
  const args: string[] = [group, op];
  if (Buffer.byteLength(serialized, "utf8") <= 48_000) {
    args.push("--json", serialized);
  } else {
    jsonFile = join(tmpdir(), `toolroll-hk-${process.pid}-${randomBytes(8).toString("hex")}.json`);
    writeFileSync(jsonFile, serialized, { mode: 0o600, flag: "wx" });
    args.push("--json-file", jsonFile);
  }
  try {
    return await execEngineCliAsync<T>(args, timeoutMs, options.signal);
  } finally {
    if (jsonFile !== null) rmSync(jsonFile, { force: true });
  }
}

/** Run a Slice 3 housekeeping operation synchronously via `toolroll-engine <group> <op>` CLI (never reads stdin). */
export function execEngineHousekeepingSync<T>(
  group: string,
  op: string,
  body: Record<string, unknown>,
  options: { dbPath?: string | null; timeoutMs?: number } = {},
): T {
  const bin = resolveEngineBinForCall();
  const payload: Record<string, unknown> = {
    ...body,
    ...(options.dbPath !== undefined && options.dbPath !== null ? { db: options.dbPath } : {}),
    home: typeof body["home"] === "string" ? body["home"] : homedir(),
    holderPid: process.pid,
  };
  const serialized = JSON.stringify(payload);
  let jsonFile: string | null = null;
  const args: string[] = [group, op];
  if (Buffer.byteLength(serialized, "utf8") <= 48_000) {
    args.push("--json", serialized);
  } else {
    jsonFile = join(tmpdir(), `toolroll-hk-${process.pid}-${randomBytes(8).toString("hex")}.json`);
    writeFileSync(jsonFile, serialized, { mode: 0o600, flag: "wx" });
    args.push("--json-file", jsonFile);
  }
  try {
    const ran = spawnSync(bin, args, {
      cwd: "/",
      env: withoutLeadTokenEnv(process.env),
      encoding: "utf8",
      timeout: options.timeoutMs ?? 120_000,
      killSignal: "SIGKILL",
      maxBuffer: 16 * 1024 * 1024,
    });
    if (ran.status !== 0) {
      const detail = String(ran.stderr ?? "").trim() || ran.error?.message || `toolroll-engine ${group} ${op} exited ${ran.status}`;
      throw new Error(detail);
    }
    return JSON.parse(String(ran.stdout).trim()) as T;
  } finally {
    if (jsonFile !== null) rmSync(jsonFile, { force: true });
  }
}

/** Run a one-shot `toolroll-engine <subcommand> ...` asynchronously off the Node event loop. */
function execEngineCliAsync<T>(args: readonly string[], timeoutMs = 120_000, signal?: AbortSignal): Promise<T> {
  let bin: string | null;
  const override = process.env["TOOLROLL_ENGINE_BIN"];
  if (typeof override === "string" && override !== "") bin = override;
  else {
    if (cachedLivenessBin === undefined) cachedLivenessBin = resolveEngineBinary();
    bin = cachedLivenessBin;
  }
  if (bin === null) return Promise.reject(new Error("toolroll-engine binary not found"));
  return new Promise<T>((resolveRes, rejectRes) => {
    execFile(
      bin,
      [...args],
      {
        cwd: "/",
        env: withoutLeadTokenEnv(process.env),
        encoding: "utf8",
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: 16 * 1024 * 1024,
        ...(signal !== undefined ? { signal } : {}),
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          const detail = String(stderr ?? "").trim() || error.message;
          rejectRes(new Error(detail));
          return;
        }
        try {
          resolveRes(JSON.parse(String(stdout).trim()) as T);
        } catch (parseErr) {
          rejectRes(new Error(`toolroll-engine invalid JSON: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`));
        }
      },
    );
  });
}

/** Run a `toolroll-engine worktree <op>` operation via live Executor IPC or async CLI (file DB or stateless JSON). */
export async function execEngineWorktreeAsync<T>(
  op: string,
  body: Record<string, unknown>,
  options: {
    dbPath: string | null;
    machineId: string | null;
    hosts: readonly string[];
    timeoutMs?: number;
  },
): Promise<{ result: T; mutations?: readonly Record<string, unknown>[] }> {
  const payload = { ...body, holderPid: process.pid };
  const engine = activeEngineClient();
  if (engine !== null && options.dbPath !== null) {
    const res = await engine.request<T>("POST", `/v1/worktrees/${op}`, payload, options.timeoutMs ?? 120_000);
    if (res.status === 200) return { result: res.body };
    const msg = typeof (res.body as { error?: unknown } | null)?.error === "string"
      ? String((res.body as { error: string }).error)
      : `engine worktree ${op} failed (${res.status})`;
    throw new Error(msg);
  }
  const serialized = JSON.stringify(payload);
  let jsonFile: string | null = null;
  const args: string[] = [
    "worktree",
    op,
    ...(options.dbPath !== null ? ["--db", options.dbPath] : ["--stateless"]),
    "--home", homedir(),
    "--self-pid", String(process.pid),
    ...(options.machineId !== null ? ["--machine-id", options.machineId] : []),
    ...(options.hosts.length > 0 ? ["--hosts", options.hosts.join(",")] : []),
  ];
  if (Buffer.byteLength(serialized, "utf8") <= 48_000) {
    args.push("--json", serialized);
  } else {
    jsonFile = join(tmpdir(), `toolroll-wt-${process.pid}-${randomBytes(8).toString("hex")}.json`);
    writeFileSync(jsonFile, serialized, { mode: 0o600, flag: "wx" });
    args.push("--json-file", jsonFile);
  }
  try {
    if (options.dbPath === null) {
      return await execEngineCliAsync<{ result: T; mutations?: readonly Record<string, unknown>[] }>(
        args,
        options.timeoutMs ?? 120_000,
      );
    }
    const result = await execEngineCliAsync<T>(args, options.timeoutMs ?? 120_000);
    return { result };
  } finally {
    if (jsonFile !== null) rmSync(jsonFile, { force: true });
  }
}

/** Run a one-shot `toolroll-engine liveness <args>` check with minimal env; returns parsed JSON or null. */
export function execEngineLivenessSync<T>(args: readonly string[], timeoutMs = 5_000): T | null {
  let bin: string | null;
  const override = process.env["TOOLROLL_ENGINE_BIN"];
  if (typeof override === "string" && override !== "") bin = override;
  else {
    if (cachedLivenessBin === undefined) cachedLivenessBin = resolveEngineBinary();
    bin = cachedLivenessBin;
  }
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

const RESTART_BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;

/**
 * A worker's own engine (`toolroll up`'s worker role and a standalone `toolroll watch` alike): an ephemeral
 * `toolroll-engine` child on an anonymous socketpair, ended with its parent, and started again whenever it exits on its
 * own, so a crashed engine never leaves the builder silently not building. Requests made while it restarts fail and are
 * retried by their callers; every pushed-event listener is carried over to the new engine, which announces itself with
 * a `dispatch.ready`.
 */
export class OwnEngine implements EngineChannel {
  private engine: SpawnedEngine;
  private client: EngineRoleClient;
  private readonly handlers: ((event: RolePushEvent) => void)[] = [];
  private readonly detach: (() => void)[] = [];
  private stopped = false;
  private failures = 0;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly options: SpawnEngineOptions;

  private constructor(options: SpawnEngineOptions, engine: SpawnedEngine) {
    this.options = options;
    this.engine = engine;
    this.client = OwnEngine.clientOf(engine);
    this.watch();
  }

  /** Start the first engine; its failure (a missing binary, a Node SQLite below the floor) is the caller's to say. */
  static async start(options: Omit<SpawnEngineOptions, "withConsole" | "withExecutor" | "ephemeral">): Promise<OwnEngine> {
    const full: SpawnEngineOptions = { ...options, withExecutor: true, ephemeral: true };
    return new OwnEngine(full, await spawnEngine(full));
  }

  private static clientOf(engine: SpawnedEngine): EngineRoleClient {
    if (engine.executorStream === null || engine.executorToken === null) throw new Error("toolroll-engine started without its executor channel");
    return new EngineRoleClient(engine.executorStream, engine.executorToken);
  }

  request<T = unknown>(method: "GET" | "POST" | "DELETE", path: string, body: unknown = null, timeoutMs = 10_000): Promise<{ status: number; body: T }> {
    return this.client.request<T>(method, path, body, timeoutMs);
  }

  onEvent(handler: (event: RolePushEvent) => void): () => void {
    this.handlers.push(handler);
    const off = this.client.onEvent(handler);
    this.detach.push(off);
    return () => {
      const at = this.handlers.indexOf(handler);
      if (at >= 0) this.handlers.splice(at, 1);
      off();
    };
  }

  private watch(): void {
    const child = this.engine.child;
    child.once("exit", (code, signal) => {
      if (this.stopped || child !== this.engine.child) return;
      this.client.close();
      const wait = RESTART_BACKOFF_MS[Math.min(this.failures, RESTART_BACKOFF_MS.length - 1)]!;
      this.failures += 1;
      this.options.onLog?.(`toolroll-engine stopped on its own (${signal ?? `exit ${code}`}); starting it again in ${wait / 1000}s`);
      this.restartTimer = setTimeout(() => { this.restartTimer = null; void this.restart(); }, wait);
      this.restartTimer.unref?.();
    });
  }

  private async restart(): Promise<void> {
    if (this.stopped) return;
    let engine: SpawnedEngine;
    try { engine = await spawnEngine(this.options); } catch (error) {
      const wait = RESTART_BACKOFF_MS[Math.min(this.failures, RESTART_BACKOFF_MS.length - 1)]!;
      this.failures += 1;
      this.options.onLog?.(`toolroll-engine couldn't start again (${error instanceof Error ? error.message : String(error)}); trying again in ${wait / 1000}s`);
      this.restartTimer = setTimeout(() => { this.restartTimer = null; void this.restart(); }, wait);
      this.restartTimer.unref?.();
      return;
    }
    if (this.stopped) { await engine.stop(); return; }
    this.engine = engine;
    this.client = OwnEngine.clientOf(engine);
    this.failures = 0;
    for (const off of this.detach.splice(0)) off();
    for (const handler of this.handlers) this.detach.push(this.client.onEvent(handler));
    this.watch();
    this.options.onLog?.("toolroll-engine started again");
    for (const handler of [...this.handlers]) {
      try { handler({ event: "dispatch.ready", payload: { reason: "restart" } }); } catch { /* a listener's failure stays its own */ }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.restartTimer !== null) { clearTimeout(this.restartTimer); this.restartTimer = null; }
    this.client.close();
    await this.engine.stop();
  }
}
