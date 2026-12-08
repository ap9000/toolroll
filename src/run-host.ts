/**
 * Detached per-run agent host: `toolroll internal run-host --spec <file>`.
 *
 * Each build, plan, repair or review agent runs inside its own detached host process so stopping or restarting
 * Toolroll's worker during an update never kills running agents. The host owns the agent's stdio, egress proxy,
 * timeouts, and per-run temp/provider folders. It writes seq-numbered `events.jsonl` and an atomically renamed
 * `exit.json` in a private folder beside the database (`<stateDir>/run-hosts/`), and never opens the database.
 *
 * The worker spawns the host behind a stdin start gate (`--gate`), records its pid + start identity + spec digest
 * before opening the gate, and tails `events.jsonl` from a stored sequence number. A restarted worker adopts live
 * hosts by pid + start identity + matching spec digest + supported protocol version, closes out hosts that wrote
 * `exit.json`, or retires hosts that vanished without an exit record.
 */
import { spawn, type SpawnOptions } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import type { FenceGrants } from "./agent-fence.js";
import { startEgressProxy, proxyEnv, type EgressProxy, type LoopbackMode, type RunNetworkRecord } from "./egress.js";
import {
  activeEngineClient, EngineRoleClient, execEngineLivenessSync, registerRunHostLaunch, spawnEngine,
  type EngineChannel, type RolePushEvent, type SpawnedEngine,
} from "./engine-launch.js";
import {
  run as runPlain, runAcpSession, runClaudeStreamJsonl, runGeminiStreamJsonl, runStreamJsonl,
  terminateOwnedProcesses, type ExecResult, type RunOptions,
} from "./exec.js";
import { LiveInput } from "./live-input.js";
import { withoutLeadTokenEnv } from "./names.js";
import { carryBackPiRenewal, runPiStreamJsonl } from "./pi-build.js";
import { keepSessions, PI_SESSION_NAME, withCodexSessionsLock } from "./provider-home.js";
import { ensurePrivateStateFolder, processStart, realProcessProbe, type ProcessProbe } from "./runner-process.js";

export const RUN_HOST_PROTOCOL_VERSION = 1 as const;
export const RUN_HOSTS_DIR = "run-hosts";
const MAX_SPEC_BYTES = 2 * 1024 * 1024;
const MAX_RECORD_BYTES = 512 * 1024;
const STOP_POLL_MS = 100;
const HOST_STOP_GRACE_MS = 5_000;

export type RunHostTransport =
  | "claude-stream-jsonl"
  | "stream-jsonl"
  | "gemini-stream-jsonl"
  | "pi-stream-jsonl"
  | "acp"
  | "plain";

export type RunHostNetworkSpec =
  | { mode: "open" }
  | { mode: "allowlist"; hosts: string[]; loopback: LoopbackMode; socketRoots: string[]; brokerPorts: number[] }
  | { mode: "via"; proxyPort: number; brokerPorts: number[]; loopback: LoopbackMode; socketRoots: string[] };

export type RunHostAcpSpec = {
  prompt: string;
  model: string;
  expect: { name: string; version: string } | null;
  authMethod: string | null;
  resumeSession?: string;
  handshakeMs?: number;
  mcpOffer?: NonNullable<RunOptions["acp"]>["mcpOffer"];
};

export type RunHostPiRenewalSpec = {
  provider: string;
  /** The sign-in entry copied into the launch's folder: never in spec.json. It rides the host's spawn environment under
   * `copiedEnv` (JSON), is taken out before the agent starts, and is compared with on carry-back. */
  copiedEnv: string;
  dir: string;
  personHome: string;
};

/** Sealed launch spec written by the worker (0600, private folder). Never holds secrets: secrets ride `secretEnv`
 * in the host's spawn environment and are moved exclusively to the agent's environment. */
export type RunHostSpec = {
  v: 1;
  runId: number;
  /** The runtime `dist` folder that launched this host (kept by `pruneRuntimes` while the host lives). */
  runtimeDist: string;
  /** Directory where `events.jsonl`, `exit.json`, and `stop` live. */
  hostDir: string;
  transport: RunHostTransport;
  file: string;
  args: string[];
  cwd?: string;
  env: Record<string, string>;
  secretEnv: string[];
  omitEnv?: string[];
  envAllowlist?: string[];
  stdin?: string;
  /** Initial brief for Claude live-input mode (`runClaudeStreamJsonl` with `LiveInput`). */
  liveBrief?: string;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  maxBuffer?: number;
  processGroup?: boolean;
  owner: string;
  fence?: string[];
  fenceGrants?: FenceGrants;
  confinement?: "required";
  temp?: string;
  /** Egress proxy started and owned by the host when `mode === "allowlist"`. */
  network?: RunHostNetworkSpec | null;
  /** ACP conversation inputs, run inside the host via `runAcpSession`. */
  acp?: RunHostAcpSpec;
  /** Private directories/files owned by the host and removed after the agent exits. */
  ownedPaths?: string[];
  /** Codex sessions directory copy-back on clean exit (kept only once the agent group is gone). */
  codexSessions?: { dir: string; keepTo: string } | null;
  /** Pi renewal carry-back on clean exit (kept only once the agent group is gone). */
  piRenewal?: RunHostPiRenewalSpec | null;
  /** Pi sessions copy-back on clean exit. */
  piSessions?: { dir: string; keepTo: string } | null;
};

/** One sequenced event written to `events.jsonl`. Monotonically increasing `seq >= 1` makes re-reading idempotent. */
export type RunHostEvent =
  | { v: 1; seq: number; at: string; kind: "host-started"; hostPid: number; hostStarted: string | null }
  | { v: 1; seq: number; at: string; kind: "agent-spawned"; pid: number; group: boolean }
  | { v: 1; seq: number; at: string; kind: "descendant"; pid: number; group: boolean }
  | { v: 1; seq: number; at: string; kind: "descendant-exit"; pid: number; group: boolean }
  | { v: 1; seq: number; at: string; kind: "session"; sessionId: string }
  | { v: 1; seq: number; at: string; kind: "stream-event"; event: Record<string, unknown> }
  | { v: 1; seq: number; at: string; kind: "stdout"; data: string }
  | { v: 1; seq: number; at: string; kind: "stderr"; data: string }
  | { v: 1; seq: number; at: string; kind: "container"; backend: string; id: string; identity: string | null }
  | { v: 1; seq: number; at: string; kind: "container-empty" }
  | { v: 1; seq: number; at: string; kind: "unknown-process" }
  | { v: 1; seq: number; at: string; kind: "stop-received"; reason: string }
  | { v: 1; seq: number; at: string; kind: "exited"; code: number; timedOut: boolean; notFound: boolean; stopped: boolean; stoppedByPlane: boolean };

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type RunHostEventBody = DistributiveOmit<RunHostEvent, "v" | "seq" | "at">;

/** Final exit record written atomically to `exit.json` once the agent and its resources have closed. */
export type RunHostExitRecord = {
  v: 1;
  runId: number;
  hostPid: number;
  hostStarted: string | null;
  specDigest: string;
  code: number;
  timedOut: boolean;
  notFound: boolean;
  stopped: boolean;
  stoppedByPlane: boolean;
  stdout: string;
  stderr: string;
  sessionId: string | null;
  lastSeq: number;
  egressCounts: NonNullable<RunNetworkRecord["counts"]> | null;
  finishedAt: string;
  error: string | null;
};

/** Metadata record written by the worker after spawning the host and reading its identity, before opening the gate. */
export type RunHostRecord = {
  v: 1;
  runId: number;
  hostDir: string;
  specPath: string;
  specDigest: string;
  runtimeDist: string;
  pid: number;
  started: string;
  role: string;
  provider: string;
  model: string | null;
  taskRef: number;
  taskId: string;
  leaseId: string;
  branch: string | null;
  worktree: string | null;
  phase: string;
  /** Last event sequence applied by the worker (updated as it tails). */
  lastSeq: number;
  createdAt: string;
};

/** Context saved by builder/planner/reviewer alongside the host so a restarted worker can finish settlement. */
export type RunAdoptionContext = {
  v: 1;
  runId: number;
  role: "builder" | "planner" | "reviewer" | "repair" | "scout";
  taskId: string;
  taskRef: number;
  leaseId: string;
  runner: string;
  provider: string;
  model: string | null;
  branch: string | null;
  worktree: string | null;
  baseRevision: string | null;
  /** Builder mailbox nonces and options, when role === "builder". */
  builder?: {
    doneNonce: string;
    parkNonce: string;
    proofNonce: string;
    proposalNonce: string;
    rubricNonce: string;
    steerNonce: string;
    progressNonce: string;
    statusNonce: string;
    evidenceRoot?: string;
    permissionMode?: "acceptEdits" | "auto" | "plan";
    skipPermissions?: boolean;
    repairModel?: string;
    maxTurns?: number;
    timeoutMs?: number;
    recoveredDraftRun?: number;
    recoveredDraftKind?: "completed" | "partial";
  };
  /** Reviewer request linkage, when role === "reviewer". */
  reviewer?: {
    requestId: number;
    sourceRunId: number;
    evidenceRoot?: string;
  };
  /** Planner options, when role === "planner". */
  planner?: {
    evidenceRoot?: string;
    repo: string;
    mailbox: string;
    planFile: string;
  };
  /** Billing/invocation metadata needed to complete invokeAgent post-processing. */
  invoke?: {
    phase: string;
    authMode: string;
    managedKeyPresent: boolean;
    codexLogin: string | null;
    piBilling: string | null;
    providerVersion: string | null;
    spawnedAt: number;
    startSessionId: string | null;
    resumeSessionId: string | null;
    networkMode: string | null;
    networkHostsCount: number | null;
    networkLoopback: string | null;
    networkVia: boolean;
    accumulateUsage: boolean;
  };
};

// ---- private filesystem primitives -----------------------------------------

/** A host's own folder (or the folder a file in it lives in): it must already be a real, owner-only folder of this
 * user, under the pinned run-hosts folder, at exactly its literal path. Never made through a link, never repaired. */
function ensurePrivateDir(dir: string): void {
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error(`Untrusted run-host folder: ${dir}`);
  if (process.platform !== "win32" && ((stat.mode & 0o077) !== 0 || (typeof process.getuid === "function" && stat.uid !== process.getuid()))) {
    throw Error(`Run-host folder must be private (0700): ${dir}`);
  }
  if (realpathSync(dir) !== resolve(dir)) throw Error(`Untrusted run-host folder: ${dir}`);
}

function writeAtomicPrivateJson(file: string, value: unknown): void {
  ensurePrivateDir(dirname(file));
  const temp = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value, null, 2));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, file);
  if (process.platform !== "win32") {
    try {
      const dirFd = openSync(dirname(file), "r");
      try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
    } catch { /* some filesystems refuse directory fsync */ }
  }
}

function readPrivateFileStrict(file: string, maxBytes: number): Buffer | null {
  let fd: number | null = null;
  try {
    const link = lstatSync(file);
    if (!link.isFile() || link.isSymbolicLink() || link.size > maxBytes) return null;
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes || stat.ino !== link.ino || stat.dev !== link.dev) return null;
    if (process.platform !== "win32" && ((stat.mode & 0o077) !== 0 || (typeof process.getuid === "function" && stat.uid !== process.getuid()))) {
      return null;
    }
    const buf = Buffer.alloc(stat.size);
    let read = 0;
    while (read < stat.size) {
      const n = readSync(fd, buf, read, stat.size - read, read);
      if (n === 0) break;
      read += n;
    }
    return buf.subarray(0, read);
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

export function sha256Buffer(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

// ---- paths -----------------------------------------------------------------

/** `<stateDir>/run-hosts` at its pinned real path (the state folder resolved once, never a link at this name). */
export function runHostsRoot(stateDir: string): string {
  let base = resolve(stateDir);
  try { base = realpathSync(base); } catch { /* not there yet: its literal path */ }
  return join(base, RUN_HOSTS_DIR);
}

export function runHostPointerPath(stateDir: string, runId: number): string {
  return join(runHostsRoot(stateDir), `run-${runId}.json`);
}

export function runHostAdoptPath(hostDir: string): string {
  return join(hostDir, "adopt.json");
}

export function runHostSpecPath(hostDir: string): string {
  return join(hostDir, "spec.json");
}

export function runHostEventsPath(hostDir: string): string {
  return join(hostDir, "events.jsonl");
}

export function runHostExitPath(hostDir: string): string {
  return join(hostDir, "exit.json");
}

export function runHostStopPath(hostDir: string): string {
  return join(hostDir, "stop.json");
}

export function runHostLiveInputPath(hostDir: string): string {
  return join(hostDir, "live-input.jsonl");
}

export function createRunHostDir(stateDir: string, runId: number): string {
  const root = runHostsRoot(stateDir);
  // Made and proved as the runner process folder is (owner-only, lstat, uid, a real folder at exactly this path).
  ensurePrivateStateFolder(root, "run host");
  const dir = join(root, `run-${runId}-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { mode: 0o700 });
  ensurePrivateDir(dir);
  return dir;
}

// ---- strict spec & record validation ---------------------------------------

const VALID_TRANSPORTS = new Set<RunHostTransport>([
  "claude-stream-jsonl", "stream-jsonl", "gemini-stream-jsonl", "pi-stream-jsonl", "acp", "plain",
]);

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isStrArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);

export type ParseSpecResult =
  | { ok: true; spec: RunHostSpec; digest: string }
  | { ok: false; reason: "unreadable" | "unsupported-version" | "invalid"; message: string };

export function parseRunHostSpec(raw: unknown, digest = ""): ParseSpecResult {
  if (!isObj(raw)) return { ok: false, reason: "invalid", message: "Run-host spec is not a JSON object." };
  if (raw["v"] !== RUN_HOST_PROTOCOL_VERSION) {
    return {
      ok: false,
      reason: "unsupported-version",
      message: `Unsupported run-host protocol version ${String(raw["v"])}; this runtime speaks v${RUN_HOST_PROTOCOL_VERSION}.`,
    };
  }
  if (
    typeof raw["runId"] !== "number" || !Number.isSafeInteger(raw["runId"]) || raw["runId"] <= 0
    || !isStr(raw["runtimeDist"]) || !isStr(raw["hostDir"]) || !isAbsolute(raw["hostDir"])
    || !isStr(raw["transport"]) || !VALID_TRANSPORTS.has(raw["transport"] as RunHostTransport)
    || !isStr(raw["file"]) || raw["file"] === ""
    || !isStrArray(raw["args"])
    || !isObj(raw["env"]) || !Object.values(raw["env"]).every(isStr)
    || !isStrArray(raw["secretEnv"])
    || !isStr(raw["owner"]) || raw["owner"] === ""
  ) {
    return { ok: false, reason: "invalid", message: "Run-host spec is missing required fields or has invalid types." };
  }
  return { ok: true, spec: raw as unknown as RunHostSpec, digest };
}

export function readRunHostSpec(specPath: string): ParseSpecResult {
  const buf = readPrivateFileStrict(specPath, MAX_SPEC_BYTES);
  if (buf === null) return { ok: false, reason: "unreadable", message: "Run-host spec file is missing, linked, or unreadable." };
  let parsed: unknown;
  try { parsed = JSON.parse(buf.toString("utf8")); }
  catch { return { ok: false, reason: "invalid", message: "Run-host spec is not valid JSON." }; }
  return parseRunHostSpec(parsed, sha256Buffer(buf));
}

export function writeRunHostSpec(spec: RunHostSpec): { specPath: string; digest: string } {
  const specPath = runHostSpecPath(spec.hostDir);
  writeAtomicPrivateJson(specPath, spec);
  const bytes = readPrivateFileStrict(specPath, MAX_SPEC_BYTES);
  if (bytes === null) throw Error("Failed to read back written run-host spec.");
  return { specPath, digest: sha256Buffer(bytes) };
}

export function writeRunHostRecord(stateDir: string, record: RunHostRecord): string {
  const path = runHostPointerPath(stateDir, record.runId);
  writeAtomicPrivateJson(path, record);
  return path;
}

export function readRunHostRecord(stateDir: string, runId: number): RunHostRecord | null {
  return listRunHostRecords(stateDir).find(rec => rec.runId === runId) ?? null;
}

export function removeRunHostRecord(stateDir: string, runId: number): void {
  try { rmSync(runHostPointerPath(stateDir, runId), { force: true }); } catch { /* ignore */ }
}

/** Remove the record of every run `isOpen` says is closed (or unknown): what an update kept behind its activation gate
 * once it committed. Returns how many went. */
export function pruneClosedRunHostRecords(stateDir: string, isOpen: (runId: number) => boolean): number {
  let removed = 0;
  for (const rec of listRunHostRecords(stateDir)) {
    if (isOpen(rec.runId)) continue;
    removeRunHostRecord(stateDir, rec.runId);
    removed++;
  }
  return removed;
}

export function writeRunAdoptionContext(hostDir: string, ctx: RunAdoptionContext): string {
  const path = runHostAdoptPath(hostDir);
  writeAtomicPrivateJson(path, ctx);
  return path;
}

export function readRunAdoptionContext(hostDir: string): RunAdoptionContext | null {
  const buf = readPrivateFileStrict(runHostAdoptPath(hostDir), MAX_RECORD_BYTES);
  if (buf === null) return null;
  try {
    const raw = JSON.parse(buf.toString("utf8")) as unknown;
    if (!isObj(raw) || raw["v"] !== RUN_HOST_PROTOCOL_VERSION) return null;
    if (typeof raw["runId"] !== "number" || !isStr(raw["role"]) || !isStr(raw["taskId"]) || !isStr(raw["leaseId"])) return null;
    return raw as unknown as RunAdoptionContext;
  } catch {
    return null;
  }
}

export function readRunHostExit(hostDir: string): RunHostExitRecord | null {
  const buf = readPrivateFileStrict(runHostExitPath(hostDir), MAX_SPEC_BYTES * 8);
  if (buf === null) return null;
  try {
    const raw = JSON.parse(buf.toString("utf8")) as unknown;
    if (!isObj(raw) || raw["v"] !== RUN_HOST_PROTOCOL_VERSION) return null;
    if (typeof raw["runId"] !== "number" || typeof raw["code"] !== "number" || typeof raw["lastSeq"] !== "number") return null;
    return raw as unknown as RunHostExitRecord;
  } catch {
    return null;
  }
}

export function writeRunHostStop(hostDir: string, reason: string, mode: "safe-point" | "hard" = "safe-point"): void {
  writeAtomicPrivateJson(runHostStopPath(hostDir), { v: 1, mode, reason, at: new Date().toISOString() });
}

export function appendRunHostLiveInput(hostDir: string, line: string): void {
  ensurePrivateDir(hostDir);
  const path = runHostLiveInputPath(hostDir);
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, 0o600);
  try {
    writeSync(fd, `${JSON.stringify({ at: new Date().toISOString(), text: line })}\n`);
  } finally {
    closeSync(fd);
  }
}

// ---- inspection & adoption helpers (routed through Rust `toolroll-engine`) -

export type InspectedRunHost =
  | { status: "alive"; record: RunHostRecord; spec: RunHostSpec }
  | { status: "exited"; record: RunHostRecord; spec: RunHostSpec; exit: RunHostExitRecord }
  | { status: "crashed"; record: RunHostRecord; reason: string }
  | { status: "unsupported-version"; record: RunHostRecord; message: string }
  | { status: "storage-error"; reason: string }
  | { status: "no-host" };

type ListedRunHosts = {
  records: RunHostRecord[];
  liveRuntimes: string[];
  livePids: number[];
  liveCount: number;
};

function dbFlagForStateDir(stateDir: string): string[] {
  const dbPath = join(stateDir, "orders.db");
  return existsSync(dbPath) ? ["--db", dbPath] : [];
}

function listRunHostsFromEngine(stateDir: string): ListedRunHosts {
  const res = execEngineLivenessSync<ListedRunHosts>([
    "list-run-hosts", "--state-dir", stateDir, ...dbFlagForStateDir(stateDir),
  ]);
  if (res === null) return { records: [], liveRuntimes: [], livePids: [], liveCount: 0 };
  return {
    records: Array.isArray(res.records) ? res.records : [],
    liveRuntimes: Array.isArray(res.liveRuntimes) ? res.liveRuntimes : [],
    livePids: Array.isArray(res.livePids) ? res.livePids : [],
    liveCount: typeof res.liveCount === "number" ? res.liveCount : 0,
  };
}

/**
 * Inspect a single run's host record on disk via Rust `toolroll-engine liveness inspect-run-host`:
 * uses pinned `PrivateDir` (`openat`/`O_NOFOLLOW`/`fstat`), enforces durable launch bindings when
 * present in `orders.db`, and verifies live identity via native OS probes.
 */
export function inspectRunHost(
  stateDir: string,
  runId: number,
  probe: ProcessProbe = realProcessProbe,
): InspectedRunHost {
  void probe;
  const res = execEngineLivenessSync<InspectedRunHost>([
    "inspect-run-host", "--state-dir", stateDir, "--run-id", String(runId), ...dbFlagForStateDir(stateDir),
  ]);
  if (res === null) {
    return { status: "storage-error", reason: "toolroll-engine inspect-run-host failed" };
  }
  return res;
}

/** List all run-host records present in `<stateDir>/run-hosts/` via Rust `toolroll-engine`. */
export function listRunHostRecords(stateDir: string): RunHostRecord[] {
  return listRunHostsFromEngine(stateDir).records;
}

/** Runtime dist directories still in use by live run-host processes (never pruned by `pruneRuntimes`). */
export function liveRunHostRuntimes(stateDir: string, probe: ProcessProbe = realProcessProbe): string[] {
  void probe;
  return listRunHostsFromEngine(stateDir).liveRuntimes;
}

/** Pids of live run hosts in `stateDir`, each proved by its recorded pid, start time, spec digest and protocol version
 * via Rust `toolroll-engine`. */
export function liveRunHostPids(stateDir: string, probe: ProcessProbe = realProcessProbe): number[] {
  void probe;
  return listRunHostsFromEngine(stateDir).livePids;
}

/** Count currently live run-host processes in `stateDir` via Rust `toolroll-engine`. */
export function countLiveRunHosts(stateDir: string, probe: ProcessProbe = realProcessProbe): number {
  void probe;
  return listRunHostsFromEngine(stateDir).liveCount;
}

/** Whether a staged runtime `dist` declares run-host adoption support (`capabilities.json`). */
export function distSupportsAdopt(dist: string): boolean {
  try {
    const raw = JSON.parse(readFileSync(join(dist, "capabilities.json"), "utf8")) as Record<string, unknown>;
    return raw["v"] === 1 && raw["adoptRunHost"] === true;
  } catch {
    return false;
  }
}

// ---- spawning the detached host from the worker ----------------------------

/** Command that launches `toolroll internal run-host --spec <specPath> --gate` from this build. */
export function defaultRunHostCommand(specPath: string, gated = true): { file: string; args: string[] } {
  const source = import.meta.url.endsWith(".ts");
  const entry = fileURLToPath(new URL(source ? "./cli.ts" : "./cli.js", import.meta.url));
  return {
    file: process.execPath,
    args: [
      ...(source ? ["--import", import.meta.resolve("tsx")] : []),
      entry,
      "internal",
      "run-host",
      "--spec",
      specPath,
      ...(gated ? ["--gate"] : []),
    ],
  };
}

/** Words in an environment variable's name that mark it a credential (a key, token, password, session or sign-in). */
const CREDENTIAL_PARTS = new Set(["KEY", "KEYS", "APIKEY", "TOKEN", "TOKENS", "SECRET", "SECRETS", "PASSWORD", "PASSWD", "PASS", "PASSPHRASE",
  "CREDENTIAL", "CREDENTIALS", "CREDS", "AUTH", "COOKIE", "COOKIES", "SESSION", "PRIVATE", "PAT", "BEARER", "SIGNATURE", "DSN"]);
/** Whether `name` looks like a credential. Generous on purpose: a value wrongly taken for one still reaches the agent
 * (through the host's spawn environment), it just is never written to the sealed spec on disk. */
export function isCredentialEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  if (/TOKEN|SECRET|PASSW|APIKEY|API_KEY|CREDENTIAL|PRIVATE_KEY|ACCESS_KEY|AUTH/.test(upper)) return true;
  return upper.split(/[^A-Z0-9]+/).some(part => CREDENTIAL_PARTS.has(part));
}

/** The spec as written to disk: every credential-named variable moved out of `env` into the host's spawn secrets
 * (named in `secretEnv`), so `spec.json` holds no credential whoever built the spec. */
export function withoutCredentialEnv(spec: RunHostSpec, secrets: Record<string, string>): { spec: RunHostSpec; secrets: Record<string, string> } {
  const env: Record<string, string> = {};
  const moved: Record<string, string> = { ...secrets };
  for (const [name, value] of Object.entries(spec.env)) {
    if (isCredentialEnvName(name)) moved[name] = value;
    else env[name] = value;
  }
  const secretEnv = [...new Set([...spec.secretEnv, ...Object.keys(moved)])];
  return { spec: { ...spec, env, secretEnv }, secrets: moved };
}

/** Minimal environment for the host process itself: Node + PATH/HOME/TMPDIR + only this launch's `secretEnv`. */
function runHostProcessEnv(secrets: Record<string, string>, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: baseEnv["PATH"] ?? "/usr/bin:/bin",
    HOME: baseEnv["HOME"] ?? homedir(),
    ELECTRON_RUN_AS_NODE: "1",
  };
  for (const key of ["TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "USER", "LOGNAME", "TOOLROLL_SECRET_STORE", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME"]) {
    if (baseEnv[key] !== undefined) env[key] = baseEnv[key];
  }
  // Forward any env var the agent's spec did not omit that the child might inherit (secrets are explicitly included).
  for (const [k, v] of Object.entries(secrets)) {
    if (v !== undefined) env[k] = v;
  }
  return withoutLeadTokenEnv(env);
}

export type SpawnRunHostResult = {
  pid: number;
  started: string;
  specPath: string;
  specDigest: string;
  /** Opens the host's start gate after the worker has durably recorded the host's witness. */
  releaseGate: () => void;
  /** Closes the gate without starting the agent if recording custody failed. */
  abortGate: () => void;
};

/**
 * Write the sealed spec and spawn a detached run-host behind a stdin start gate.
 * The caller MUST record the returned `pid` + `started` (witness + host record) before calling `releaseGate()`.
 */
export function spawnRunHost(
  spec: RunHostSpec,
  options: {
    secrets?: Record<string, string>;
    command?: (specPath: string, gated: boolean) => { file: string; args: string[] };
    probe?: ProcessProbe;
  } = {},
): SpawnRunHostResult {
  // Never the worker's whole environment: the host gets a minimal one plus this launch's secrets, and the agent gets
  // exactly what the spec names (its env and its secrets). No credential is written to spec.json.
  const sealed = withoutCredentialEnv(spec, options.secrets ?? {});
  const { specPath, digest } = writeRunHostSpec(sealed.spec);
  const cmd = (options.command ?? defaultRunHostCommand)(specPath, true);
  const env = runHostProcessEnv(sealed.secrets);
  const child = spawn(cmd.file, cmd.args, {
    cwd: spec.hostDir,
    env,
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
  } satisfies SpawnOptions);
  if (child.pid === undefined) {
    throw Error(`Could not start run host for run #${spec.runId}.`);
  }
  const pid = child.pid;
  const probe = options.probe ?? realProcessProbe;
  const started = probe.start(pid);
  if (started === null) {
    try { child.stdin?.end(); } catch { /* ignore */ }
    try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
    throw Error(`Could not read process identity for run host ${pid} (run #${spec.runId}).`);
  }
  child.stdin?.on("error", () => {});
  let gateClosed = false;
  const releaseGate = () => {
    if (gateClosed) return;
    gateClosed = true;
    try { child.stdin?.end("start\n"); } catch { /* ignore */ }
    try { (child.stdin as unknown as { unref?: () => void } | null)?.unref?.(); } catch { /* ignore */ }
    child.unref();
  };
  const abortGate = () => {
    if (gateClosed) return;
    gateClosed = true;
    try { child.stdin?.destroy(); } catch { /* ignore */ }
    try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
    child.unref();
  };
  return { pid, started, specPath, specDigest: digest, releaseGate, abortGate };
}

// ---- engine-backed run-host supervision (zero 80 ms /bin/ps or fsync polling) ---

export type SuperviseRunHostCallbacks = {
  onEvent?: (event: RunHostEvent) => void;
  onSessionId?: (sessionId: string) => void;
  onStreamEvent?: (event: Record<string, unknown>) => void;
  onDescendant?: (pid: number, group: boolean) => void;
  onDescendantExit?: (pid: number, group: boolean) => void;
  onAgentSpawn?: (pid: number, group: boolean) => void;
  onContainer?: (info: { backend: string; id: string; identity: string | null }) => void;
  onContainerEmpty?: () => void;
  onUnknown?: () => void;
  /** When this returns true, stop supervising IMMEDIATELY without stopping the host (worker handoff for update). */
  shouldHandoff?: () => boolean;
  /** When this returns non-null, ask the engine to write the verified stop file (explicit operator stop of this run). */
  shouldStopRun?: () => string | null;
  /** Live engine channel; defaults to `activeEngineClient()` (spawns an ephemeral engine if none is active). */
  engine?: EngineChannel;
  /** Database path used when spawning an ephemeral engine for daemon-less CLI / tests. */
  databaseFile?: string;
  /** Cadence (ms) for checking in-memory `shouldHandoff`/`shouldStopRun` flags (zero OS probes). */
  controlPollMs?: number;
  /** Optional wall-clock ceiling (ms); when exceeded, rejects with a clear timeout error. */
  deadlineMs?: number;
  /** Optional AbortSignal; when aborted, rejects with a clear abort error. */
  signal?: AbortSignal;
};

export type SuperviseRunHostOutcome =
  | { kind: "exited"; exit: RunHostExitRecord; lastSeq: number }
  | { kind: "handed-off"; lastSeq: number }
  | { kind: "crashed"; reason: string; lastSeq: number };

type EngineRunSummary = {
  runId: number;
  lastSeq: number;
  status: "alive" | "exited" | "crashed" | "unsupported-version" | "storage-error" | "handed-off";
  detail?: string;
};

type EngineEventsResponse = {
  runId: number;
  summary: EngineRunSummary | null;
  events: { seq?: number; event?: unknown }[];
};

function dispatchHostEvent(ev: RunHostEvent, callbacks: SuperviseRunHostCallbacks): void {
  callbacks.onEvent?.(ev);
  if (ev.kind === "agent-spawned") callbacks.onAgentSpawn?.(ev.pid, ev.group);
  else if (ev.kind === "descendant") callbacks.onDescendant?.(ev.pid, ev.group);
  else if (ev.kind === "descendant-exit") callbacks.onDescendantExit?.(ev.pid, ev.group);
  else if (ev.kind === "session") callbacks.onSessionId?.(ev.sessionId);
  else if (ev.kind === "stream-event") callbacks.onStreamEvent?.(ev.event);
  else if (ev.kind === "container") callbacks.onContainer?.({ backend: ev.backend, id: ev.id, identity: ev.identity });
  else if (ev.kind === "container-empty") callbacks.onContainerEmpty?.();
  else if (ev.kind === "unknown-process") callbacks.onUnknown?.();
}

/**
 * Supervise a detached run host through Rust `toolroll-engine`'s `kqueue`/`inotify` + `EVFILT_PROC`
 * `RunHostSupervisor` over the inherited executor socketpair FD (zero 80 ms `/bin/ps` polling, zero
 * per-event double-`fsyncSync` pointer rewrites; cursors commit atomically in SQLite).
 */
export async function superviseRunHost(
  stateDir: string,
  record: RunHostRecord,
  callbacks: SuperviseRunHostCallbacks = {},
  initialAfterSeq = record.lastSeq,
): Promise<SuperviseRunHostOutcome> {
  const signal = callbacks.signal;
  if (signal?.aborted) {
    throw Error(`Aborted supervising run host #${record.runId} (pid ${record.pid}) at seq ${initialAfterSeq}.`);
  }

  let ephemeral: { spawned: SpawnedEngine; client: EngineRoleClient } | null = null;
  let engine = callbacks.engine ?? activeEngineClient();
  if (engine === null) {
    const dbPath = callbacks.databaseFile ?? join(stateDir, "orders.db");
    const spawned = await spawnEngine({
      dbPath,
      stateDir,
      withExecutor: true,
      ephemeral: true,
      disableCheckpointer: true,
    });
    const client = new EngineRoleClient(spawned.executorStream!, spawned.executorToken!);
    ephemeral = { spawned, client };
    engine = client;
  }

  const runId = record.runId;
  let lastSeq = initialAfterSeq;
  let stopSent = false;
  let settled = false;
  let ready = false;
  const buffered: RolePushEvent[] = [];

  try {
    return await new Promise<SuperviseRunHostOutcome>((resolveRun, rejectRun) => {
      let offEvent: (() => void) | null = null;
      let controlTimer: ReturnType<typeof setInterval> | null = null;
      let deadlineTimer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = () => {
        offEvent?.();
        offEvent = null;
        if (controlTimer !== null) { clearInterval(controlTimer); controlTimer = null; }
        if (deadlineTimer !== null) { clearTimeout(deadlineTimer); deadlineTimer = null; }
        signal?.removeEventListener("abort", onAbort);
      };

      const finish = (outcome: SuperviseRunHostOutcome) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveRun(outcome);
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectRun(err);
      };

      const onAbort = () => {
        fail(Error(`Aborted supervising run host #${runId} (pid ${record.pid}) at seq ${lastSeq}.`));
      };
      if (signal !== undefined) signal.addEventListener("abort", onAbort, { once: true });

      if (callbacks.deadlineMs !== undefined && Number.isFinite(callbacks.deadlineMs)) {
        deadlineTimer = setTimeout(() => {
          fail(Error(`Timed out supervising run host #${runId} (pid ${record.pid}) after ${callbacks.deadlineMs}ms at seq ${lastSeq}.`));
        }, Math.max(0, callbacks.deadlineMs));
        deadlineTimer.unref?.();
      }

      const deliverRawEvent = (raw: unknown): boolean => {
        if (!isObj(raw) || raw["v"] !== RUN_HOST_PROTOCOL_VERSION) return false;
        const seq = raw["seq"];
        if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq <= lastSeq) return false;
        lastSeq = seq;
        dispatchHostEvent(raw as unknown as RunHostEvent, callbacks);
        return true;
      };

      const checkControls = () => {
        if (settled) return;
        if (callbacks.shouldHandoff?.() === true) {
          finish({ kind: "handed-off", lastSeq });
          return;
        }
        if (!stopSent) {
          const stopReason = callbacks.shouldStopRun?.() ?? null;
          if (stopReason !== null) {
            stopSent = true;
            void engine.request("POST", `/v1/supervise/runs/${runId}/stop`, {
              reason: stopReason,
              mode: "safe-point",
            }, 5_000).then(res => {
              if (res.status !== 200 && !settled) void syncFromEngine();
            }).catch(() => {
              if (!settled) stopSent = false;
            });
          }
        }
      };

      const fetchAndFinishExited = async (expectedLastSeq?: number): Promise<void> => {
        if (settled) return;
        if (expectedLastSeq !== undefined && expectedLastSeq > lastSeq) {
          try {
            const evRes = await engine.request<EngineEventsResponse>("GET", `/v1/supervise/runs/${runId}/events?afterSeq=${lastSeq}`, null, 5_000);
            if (evRes.status === 200 && Array.isArray(evRes.body?.events)) {
              for (const row of evRes.body.events) deliverRawEvent(row.event);
            }
          } catch { /* proceed to exit fetch */ }
        }
        const exRes = await engine.request<RunHostExitRecord>("GET", `/v1/supervise/runs/${runId}/exit`, null, 5_000);
        if (exRes.status === 200 && isObj(exRes.body) && exRes.body.runId === runId && exRes.body.specDigest === record.specDigest) {
          finish({ kind: "exited", exit: exRes.body, lastSeq });
          return;
        }
        // Fallback read only if engine exit route returned transient error after committing terminal state.
        const diskExit = readRunHostExit(record.hostDir);
        if (diskExit !== null && diskExit.runId === runId && diskExit.specDigest === record.specDigest) {
          finish({ kind: "exited", exit: diskExit, lastSeq });
          return;
        }
        fail(Error(`Run host #${runId} exited but verified exit record could not be read (status ${exRes.status}).`));
      };

      const handlePush = (ev: RolePushEvent) => {
        if (settled) return;
        if (ev.event === "dispatch.ready" && isObj(ev.payload) && ev.payload["reason"] === "restart") {
          void syncFromEngine();
          return;
        }
        if (!ev.event.startsWith("run_host.") || !isObj(ev.payload)) return;
        if (ev.payload["runId"] !== runId) return;
        if (ev.event === "run_host.event") {
          if (deliverRawEvent(ev.payload["event"])) checkControls();
          return;
        }
        if (ev.event === "run_host.exited") {
          const expectedLast = typeof ev.payload["lastSeq"] === "number" ? ev.payload["lastSeq"] : undefined;
          void fetchAndFinishExited(expectedLast).catch(err => fail(err instanceof Error ? err : Error(String(err))));
          return;
        }
        if (ev.event === "run_host.crashed") {
          const reason = typeof ev.payload["reason"] === "string"
            ? ev.payload["reason"]
            : `Run host process ${record.pid} exited without writing an exit record.`;
          finish({ kind: "crashed", reason, lastSeq });
          return;
        }
        if (ev.event === "run_host.handed_off") {
          finish({ kind: "handed-off", lastSeq });
        }
      };

      const syncFromEngine = async (): Promise<void> => {
        if (settled) return;
        const evRes = await engine.request<EngineEventsResponse>(
          "GET",
          `/v1/supervise/runs/${runId}/events?afterSeq=${lastSeq}`,
          null,
          10_000,
        );
        if (settled) return;
        if (evRes.status === 200 && isObj(evRes.body)) {
          if (Array.isArray(evRes.body.events)) {
            for (const row of evRes.body.events) deliverRawEvent(row.event);
          }
          const summary = evRes.body.summary;
          if (summary !== null && summary !== undefined) {
            if (summary.status === "exited") {
              await fetchAndFinishExited(summary.lastSeq);
              return;
            }
            if (summary.status === "crashed") {
              finish({
                kind: "crashed",
                reason: summary.detail ?? `Run host process ${record.pid} exited without writing an exit record.`,
                lastSeq,
              });
              return;
            }
            if (summary.status === "handed-off") {
              finish({ kind: "handed-off", lastSeq });
              return;
            }
            if (summary.status === "unsupported-version") {
              finish({
                kind: "crashed",
                reason: summary.detail ?? "Unsupported run-host protocol version.",
                lastSeq,
              });
              return;
            }
          }
        }
        checkControls();
      };

      // Subscribe BEFORE registering launch or replaying so no live event is ever lost.
      offEvent = engine.onEvent(ev => {
        if (settled) return;
        if (!ready) { buffered.push(ev); return; }
        handlePush(ev);
      });

      const pollMs = Math.max(25, callbacks.controlPollMs ?? 250);
      controlTimer = setInterval(checkControls, pollMs);
      controlTimer.unref?.();

      void (async () => {
        const reg = await registerRunHostLaunch(engine, runId, {
          phase: "host-launch-started",
          hostDirName: basename(record.hostDir),
          specDigest: record.specDigest,
          pid: record.pid,
          started: record.started,
        });
        if (!reg.ok && reg.status !== 200) {
          throw Error(`Could not register durable launch for run #${runId}: ${reg.error ?? `status ${reg.status}`}`);
        }
        await syncFromEngine();
        ready = true;
        for (const ev of buffered.splice(0)) handlePush(ev);
        checkControls();
      })().catch(err => fail(err instanceof Error ? err : Error(String(err))));
    });
  } finally {
    if (ephemeral !== null) {
      ephemeral.client.close();
      await ephemeral.spawned.stop();
    }
  }
}

/** Reconstruct bounded stdout/stderr from `events.jsonl` (or fall back to `exit.json`). */
export function hostExitToExecResult(exit: RunHostExitRecord): ExecResult {
  return {
    code: exit.code,
    stdout: exit.stdout,
    stderr: exit.stderr,
    timedOut: exit.timedOut,
    notFound: exit.notFound,
    ...(exit.stoppedByPlane ? { stoppedByPlane: true } : {}),
  };
}

// ---- the detached host process itself (`toolroll internal run-host`) -------

function waitForStartGate(): Promise<boolean> {
  return new Promise<boolean>(done => {
    let data = "";
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      process.stdin.removeAllListeners();
      try { process.stdin.pause(); } catch { /* ignore */ }
      done(ok);
    };
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      data += chunk;
      const nl = data.indexOf("\n");
      if (nl >= 0) finish(data.slice(0, nl).trim() === "start");
    });
    process.stdin.on("end", () => finish(data.trim() === "start"));
    process.stdin.on("error", () => finish(false));
    process.stdin.resume();
  });
}

function selectTransport(transport: RunHostTransport): (file: string, args: readonly string[], options?: RunOptions) => Promise<ExecResult> {
  switch (transport) {
    case "claude-stream-jsonl": return runClaudeStreamJsonl;
    case "stream-jsonl": return runStreamJsonl;
    case "gemini-stream-jsonl": return runGeminiStreamJsonl;
    case "pi-stream-jsonl": return runPiStreamJsonl;
    case "acp": return runAcpSession;
    case "plain": return runPlain;
  }
}

/**
 * Execute one run inside this detached host process. Never opens the SQLite database.
 * Writes seq-numbered `events.jsonl` and atomically renames `exit.json`.
 */
export async function runHostProcess(specPath: string, options: { gated?: boolean } = {}): Promise<number> {
  if (options.gated === true) {
    const opened = await waitForStartGate();
    if (!opened) return 125;
  }

  const read = readRunHostSpec(specPath);
  if (!read.ok) {
    writeSync(2, `${read.message}\n`);
    return read.reason === "unsupported-version" ? 65 : 1;
  }
  const { spec, digest: specDigest } = read;
  ensurePrivateDir(spec.hostDir);

  // Move secrets out of the host's process.env immediately so they reach only the agent.
  const secrets: Record<string, string> = {};
  for (const name of spec.secretEnv) {
    const val = process.env[name];
    delete process.env[name];
    if (val !== undefined && val !== "") secrets[name] = val;
  }
  // The copied Pi sign-in is the host's alone (for its carry-back), never the agent's.
  let piCopied: unknown = null;
  if (spec.piRenewal != null) {
    const raw = secrets[spec.piRenewal.copiedEnv] ?? process.env[spec.piRenewal.copiedEnv];
    delete secrets[spec.piRenewal.copiedEnv];
    delete process.env[spec.piRenewal.copiedEnv];
    try { piCopied = raw === undefined ? null : JSON.parse(raw); } catch { piCopied = null; }
  }

  const eventsPath = runHostEventsPath(spec.hostDir);
  const stopPath = runHostStopPath(spec.hostDir);
  const hostStarted = processStart(process.pid);
  let seq = 0;

  const emit = (body: RunHostEventBody): void => {
    seq += 1;
    const event = { v: RUN_HOST_PROTOCOL_VERSION, seq, at: new Date().toISOString(), ...body };
    const fd = openSync(eventsPath, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, 0o600);
    try {
      writeSync(fd, `${JSON.stringify(event)}\n`);
    } finally {
      closeSync(fd);
    }
  };

  emit({ kind: "host-started", hostPid: process.pid, hostStarted });

  let egress: EgressProxy | null = null;
  let stopped = false;
  let agentPid: number | null = null;
  let lastSessionId: string | null = null;
  let stopTimer: ReturnType<typeof setInterval> | null = null;
  let liveInput: LiveInput | null = null;
  let liveInputTimer: ReturnType<typeof setInterval> | null = null;
  let liveInputOffset = 0;

  const triggerStop = (reason: string) => {
    if (stopped) return;
    stopped = true;
    emit({ kind: "stop-received", reason });
    terminateOwnedProcesses(spec.owner);
    if (agentPid !== null) {
      try { process.kill(-agentPid, "SIGTERM"); } catch { /* ignore */ }
      const pidToKill = agentPid;
      setTimeout(() => { try { process.kill(-pidToKill, "SIGKILL"); } catch { /* ignore */ } }, HOST_STOP_GRACE_MS).unref();
    }
  };

  const checkStopFile = () => {
    if (stopped || !existsSync(stopPath)) return;
    let reason = "stop file requested";
    try {
      const parsed = JSON.parse(readFileSync(stopPath, "utf8")) as { reason?: unknown };
      if (typeof parsed.reason === "string" && parsed.reason !== "") reason = parsed.reason;
    } catch { /* ignore */ }
    triggerStop(reason);
  };

  // Watch for the stop file (safe-point stop from operator or non-adoptable rollback).
  stopTimer = setInterval(checkStopFile, STOP_POLL_MS);
  stopTimer.unref?.();

  // Direct SIGTERM to the host itself (not sent during an update handoff; sent only by explicit stop/shutdown).
  const onSigTerm = () => triggerStop("SIGTERM");
  process.on("SIGTERM", onSigTerm);

  const cleanupOwned = async () => {
    if (stopTimer !== null) { clearInterval(stopTimer); stopTimer = null; }
    if (liveInputTimer !== null) { clearInterval(liveInputTimer); liveInputTimer = null; }
    process.removeListener("SIGTERM", onSigTerm);
    const counts = egress === null ? null : egress.counts();
    try { await egress?.close(); } catch { /* best effort */ }
    egress = null;

    // The task keeps this launch's Codex and Pi sessions (a repair resumes them), and a renewed Pi sign-in goes back to
    // the person's file: only once the agent's whole process group is proven gone, so nothing of it can still rewrite
    // the folder while it is copied out (as invoke.ts does for a run without a host). Works across a worker handoff:
    // the host, not the worker, owns these folders.
    if (agentGroupGone(agentPid)) {
      if (spec.codexSessions != null) keepHostSessions(spec.codexSessions);
      if (spec.piRenewal != null) {
        if (piCopied !== null) {
          try { carryBackPiRenewal(spec.piRenewal.provider, piCopied, spec.piRenewal.dir, spec.piRenewal.personHome); } catch { /* best effort */ }
        }
      }
      if (spec.piSessions != null) keepHostSessions(spec.piSessions, PI_SESSION_NAME);
    }
    // Remove host-owned temp folders (isolatedDb, tools privateDir, codexHome, piHome).
    for (const owned of spec.ownedPaths ?? []) {
      try { rmSync(owned, { recursive: true, force: true }); } catch { /* best effort */ }
    }
    return counts;
  };

  try {
    const childEnv: Record<string, string> = withoutLeadTokenEnv({ ...spec.env, ...secrets }) as Record<string, string>;
    let fenceGrants: FenceGrants | undefined = spec.fenceGrants === undefined ? undefined : structuredClone(spec.fenceGrants);

    if (spec.network !== undefined && spec.network !== null && spec.network.mode === "allowlist") {
      egress = await startEgressProxy({ hosts: spec.network.hosts });
      Object.assign(childEnv, proxyEnv(egress, spec.network.loopback));
      if (fenceGrants !== undefined) {
        fenceGrants = {
          ...fenceGrants,
          network: {
            mode: "allowlist",
            proxyPort: egress.port,
            brokerPorts: spec.network.brokerPorts,
            loopback: spec.network.loopback,
            socketRoots: spec.network.socketRoots,
            token: egress.secret,
          },
        };
      }
    }

    if (spec.transport === "claude-stream-jsonl" && spec.liveBrief !== undefined) {
      liveInput = new LiveInput({});
      liveInput.begin(spec.liveBrief);
      const inbox = runHostLiveInputPath(spec.hostDir);
      liveInputTimer = setInterval(() => {
        if (!existsSync(inbox) || liveInput === null) return;
        try {
          const st = statSync(inbox);
          if (st.size <= liveInputOffset) return;
          const fd = openSync(inbox, constants.O_RDONLY);
          try {
            const buf = Buffer.alloc(st.size - liveInputOffset);
            const n = readSync(fd, buf, 0, buf.length, liveInputOffset);
            const text = buf.subarray(0, n).toString("utf8");
            const nl = text.lastIndexOf("\n");
            if (nl < 0) return;
            liveInputOffset += Buffer.byteLength(text.slice(0, nl + 1), "utf8");
            for (const line of text.slice(0, nl).split("\n")) {
              if (!line.trim()) continue;
              try {
                const parsed = JSON.parse(line) as { text?: unknown; uuid?: unknown };
                if (typeof parsed.text === "string" && parsed.text !== "") {
                  liveInput.send(parsed.text, typeof parsed.uuid === "string" ? parsed.uuid : randomUUID());
                }
              } catch { /* ignore */ }
            }
          } finally {
            closeSync(fd);
          }
        } catch { /* ignore */ }
      }, 100);
      liveInputTimer.unref?.();
    }

    const transportFn = selectTransport(spec.transport);
    const runOpts: RunOptions = {
      ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
      env: childEnv,
      ...(spec.omitEnv === undefined ? {} : { omitEnv: spec.omitEnv }),
      ...(spec.envAllowlist === undefined ? {} : { envAllowlist: spec.envAllowlist }),
      ...(spec.stdin === undefined ? {} : { stdin: spec.stdin }),
      ...(liveInput === null ? {} : { liveInput }),
      ...(spec.timeoutMs === undefined ? {} : { timeoutMs: spec.timeoutMs }),
      ...(spec.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: spec.idleTimeoutMs }),
      ...(spec.maxBuffer === undefined ? {} : { maxBuffer: spec.maxBuffer }),
      processGroup: spec.processGroup ?? true,
      owner: spec.owner,
      ...(spec.fence === undefined || spec.fence.length === 0 ? {} : { fence: spec.fence }),
      ...(fenceGrants === undefined ? {} : { fenceGrants }),
      ...(spec.confinement === undefined ? {} : { confinement: spec.confinement }),
      ...(spec.temp === undefined ? {} : { temp: spec.temp }),
      ...(spec.acp === undefined ? {} : {
        acp: {
          prompt: spec.acp.prompt,
          model: spec.acp.model,
          expect: spec.acp.expect,
          authMethod: spec.acp.authMethod,
          ...(spec.acp.resumeSession === undefined ? {} : { resumeSession: spec.acp.resumeSession }),
          ...(spec.acp.handshakeMs === undefined ? {} : { handshakeMs: spec.acp.handshakeMs }),
          ...(spec.acp.mcpOffer === undefined ? {} : { mcpOffer: spec.acp.mcpOffer }),
        },
      }),
      onSpawn: pid => {
        agentPid = pid;
        emit({ kind: "agent-spawned", pid, group: spec.processGroup ?? true });
        if (stopped) {
          terminateOwnedProcesses(spec.owner);
          try { process.kill(-pid, "SIGTERM"); } catch { /* ignore */ }
          setTimeout(() => { try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ } }, HOST_STOP_GRACE_MS).unref();
        }
      },
      onDescendant: (pid, group) => {
        emit({ kind: "descendant", pid, group });
      },
      onDescendantExit: (pid, group) => {
        emit({ kind: "descendant-exit", pid, group });
      },
      onSessionId: id => {
        lastSessionId = id;
        emit({ kind: "session", sessionId: id });
      },
      onStreamEvent: event => {
        emit({ kind: "stream-event", event });
      },
      onContainer: info => {
        emit({ kind: "container", backend: info.backend, id: info.id, identity: info.identity ?? null });
      },
      onContainerEmpty: () => {
        emit({ kind: "container-empty" });
      },
      onUnknown: () => {
        emit({ kind: "unknown-process" });
      },
    };

    checkStopFile();
    const result: ExecResult = stopped
      ? { code: 143, stdout: "", stderr: "", timedOut: false, notFound: false }
      : await transportFn(spec.file, spec.args, runOpts);
    if (result.stdout) emit({ kind: "stdout", data: result.stdout });
    if (result.stderr) emit({ kind: "stderr", data: result.stderr });
    emit({
      kind: "exited",
      code: result.code,
      timedOut: result.timedOut,
      notFound: result.notFound,
      stopped,
      stoppedByPlane: result.stoppedByPlane === true,
    });

    const egressCounts = await cleanupOwned();
    const exitRecord: RunHostExitRecord = {
      v: RUN_HOST_PROTOCOL_VERSION,
      runId: spec.runId,
      hostPid: process.pid,
      hostStarted,
      specDigest,
      code: result.code,
      timedOut: result.timedOut,
      notFound: result.notFound,
      stopped,
      stoppedByPlane: result.stoppedByPlane === true,
      stdout: result.stdout,
      stderr: result.stderr,
      sessionId: lastSessionId,
      lastSeq: seq,
      egressCounts,
      finishedAt: new Date().toISOString(),
      error: null,
    };
    writeAtomicPrivateJson(runHostExitPath(spec.hostDir), exitRecord);
    return result.code;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const egressCounts = await cleanupOwned();
    emit({ kind: "exited", code: 1, timedOut: false, notFound: false, stopped, stoppedByPlane: false });
    const exitRecord: RunHostExitRecord = {
      v: RUN_HOST_PROTOCOL_VERSION,
      runId: spec.runId,
      hostPid: process.pid,
      hostStarted,
      specDigest,
      code: 1,
      timedOut: false,
      notFound: false,
      stopped,
      stoppedByPlane: false,
      stdout: "",
      stderr: message,
      sessionId: lastSessionId,
      lastSeq: seq,
      egressCounts,
      finishedAt: new Date().toISOString(),
      error: message,
    };
    try { writeAtomicPrivateJson(runHostExitPath(spec.hostDir), exitRecord); } catch { /* ignore */ }
    return 1;
  }
}

/** Whether the agent's process group (its leader `pid`) has no process left: never spawned counts as gone. */
function agentGroupGone(pid: number | null): boolean {
  if (pid === null) return true;
  try { process.kill(-pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

/** Copy a launch's sessions (`<dir>/sessions`, proven to be that home's own folder) to its task's kept folder, under the
 * kept folder's one lock. Best effort and fail closed: anything unproven keeps nothing. */
function keepHostSessions(sessions: { dir: string; keepTo: string }, namePattern?: RegExp): void {
  try {
    const home = realpathSync(sessions.dir);
    withCodexSessionsLock(dirname(sessions.keepTo), () => keepSessions(join(home, "sessions"), home, sessions.keepTo, ...(namePattern === undefined ? [] : [namePattern])));
  } catch { /* not kept: the next launch starts without this session */ }
}

/** CLI entry: `toolroll internal run-host --spec <file> [--gate]`. */
export async function runHostCommand(args: readonly string[]): Promise<number> {
  const at = args.indexOf("--spec");
  const spec = at >= 0 ? args[at + 1] : undefined;
  const gated = args.includes("--gate");
  const expectedLen = gated ? 3 : 2;
  if (spec === undefined || spec === "" || args.length !== expectedLen) {
    writeSync(2, "usage: toolroll internal run-host --spec <file> [--gate] (started by Toolroll, not by hand)\n");
    return 2;
  }
  return runHostProcess(spec, { gated });
}
