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
  readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import type { EffortLevel } from "./contracts/provider.js";
import type { FenceGrants } from "./agent-fence.js";
import { startEgressProxy, proxyEnv, type EgressProxy, type LoopbackMode, type RunNetworkRecord } from "./egress.js";
import {
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  run as runPlain, runAcpSession, runClaudeStreamJsonl, runGeminiStreamJsonl, runStreamJsonl,
  terminateOwnedProcesses, type ExecResult, type RunOptions,
} from "./exec.js";
import { LiveInput } from "./live-input.js";
import { withoutLeadTokenEnv } from "./names.js";
import { carryBackPiRenewal, runPiStreamJsonl } from "./pi-build.js";
import { keepSessions, PI_SESSION_NAME, withCodexSessionsLock } from "./provider-home.js";
import { ensurePrivateStateFolder, processGone, processStart, realProcessProbe, type ProcessProbe } from "./runner-process.js";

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
  effort?: EffortLevel;
  allowedModels?: readonly string[];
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
  /** Session turn ceiling for Claude live-input mode (arms both the wrap-up warning and the hard turn cutoff). */
  liveMaxTurns?: number;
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
  return readRunHostRecordFile(runHostPointerPath(stateDir, runId));
}

export function readRunHostRecordFile(file: string): RunHostRecord | null {
  const buf = readPrivateFileStrict(file, MAX_RECORD_BYTES);
  if (buf === null) return null;
  try {
    const raw = JSON.parse(buf.toString("utf8")) as unknown;
    if (!isObj(raw) || raw["v"] !== RUN_HOST_PROTOCOL_VERSION) return null;
    if (
      typeof raw["runId"] !== "number" || !Number.isSafeInteger(raw["runId"])
      || !isStr(raw["hostDir"]) || !isStr(raw["specPath"]) || !isStr(raw["specDigest"])
      || !isStr(raw["runtimeDist"]) || typeof raw["pid"] !== "number" || !Number.isSafeInteger(raw["pid"]) || raw["pid"] <= 1
      || !isStr(raw["started"]) || raw["started"] === ""
    ) {
      return null;
    }
    return raw as unknown as RunHostRecord;
  } catch {
    return null;
  }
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

// ---- idempotent seq-numbered event reader ----------------------------------

/**
 * Read events from `events.jsonl` starting at `byteOffset`, skipping any event whose `seq <= afterSeq`.
 * Re-reading from byteOffset 0 (or any earlier offset) with the same `afterSeq` yields only unseen events,
 * making rollback and restart replay idempotent.
 */
export function readRunHostEvents(
  eventsPath: string,
  options: { afterSeq?: number; byteOffset?: number } = {},
): { events: RunHostEvent[]; nextByteOffset: number; lastSeq: number } {
  const afterSeq = options.afterSeq ?? 0;
  let byteOffset = Math.max(0, options.byteOffset ?? 0);
  if (!existsSync(eventsPath)) return { events: [], nextByteOffset: byteOffset, lastSeq: afterSeq };
  let fd: number | null = null;
  try {
    const link = lstatSync(eventsPath);
    if (!link.isFile() || link.isSymbolicLink()) return { events: [], nextByteOffset: byteOffset, lastSeq: afterSeq };
    if (byteOffset > link.size) byteOffset = 0;
    const toRead = link.size - byteOffset;
    if (toRead <= 0) return { events: [], nextByteOffset: byteOffset, lastSeq: afterSeq };
    fd = openSync(eventsPath, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
    const buf = Buffer.alloc(toRead);
    let read = 0;
    while (read < toRead) {
      const n = readSync(fd, buf, read, toRead - read, byteOffset + read);
      if (n === 0) break;
      read += n;
    }
    const text = buf.subarray(0, read).toString("utf8");
    const lastNewline = text.lastIndexOf("\n");
    if (lastNewline < 0) return { events: [], nextByteOffset: byteOffset, lastSeq: afterSeq };
    const complete = text.slice(0, lastNewline);
    const consumedBytes = Buffer.byteLength(text.slice(0, lastNewline + 1), "utf8");
    const events: RunHostEvent[] = [];
    let lastSeq = afterSeq;
    for (const line of complete.split("\n")) {
      if (line.trim() === "") continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { continue; }
      if (!isObj(parsed) || parsed["v"] !== RUN_HOST_PROTOCOL_VERSION) continue;
      const seq = parsed["seq"];
      if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq <= 0) continue;
      if (seq <= afterSeq || seq <= lastSeq) continue;
      events.push(parsed as unknown as RunHostEvent);
      lastSeq = seq;
    }
    return { events, nextByteOffset: byteOffset + consumedBytes, lastSeq };
  } catch {
    return { events: [], nextByteOffset: byteOffset, lastSeq: afterSeq };
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

// ---- inspection & adoption helpers -----------------------------------------

export type InspectedRunHost =
  | { status: "alive"; record: RunHostRecord; spec: RunHostSpec }
  | { status: "exited"; record: RunHostRecord; spec: RunHostSpec; exit: RunHostExitRecord }
  | { status: "crashed"; record: RunHostRecord; reason: string }
  | { status: "unsupported-version"; record: RunHostRecord; message: string }
  | { status: "no-host" };

/**
 * Inspect a single run's host record on disk:
 * - `"exited"` if a valid `exit.json` exists (with matching spec digest and v1 protocol),
 * - `"alive"` if the recorded pid + start identity matches a live process and spec digest + v1 match,
 * - `"unsupported-version"` if the spec on disk carries an unknown protocol version,
 * - `"crashed"` if the host record exists but the process is gone without `exit.json` (or spec digest mismatch),
 * - `"no-host"` if no host record exists for this run.
 */
export function inspectRunHost(
  stateDir: string,
  runId: number,
  probe: ProcessProbe = realProcessProbe,
): InspectedRunHost {
  const record = readRunHostRecord(stateDir, runId);
  if (record === null) return { status: "no-host" };
  const specRead = readRunHostSpec(record.specPath);
  if (!specRead.ok) {
    if (specRead.reason === "unsupported-version") {
      return { status: "unsupported-version", record, message: specRead.message };
    }
    return { status: "crashed", record, reason: specRead.message };
  }
  if (specRead.digest !== record.specDigest) {
    return { status: "crashed", record, reason: "Run-host spec digest does not match the recorded launch." };
  }
  const exit = readRunHostExit(record.hostDir);
  if (exit !== null && exit.runId === runId && exit.specDigest === record.specDigest) {
    return { status: "exited", record, spec: specRead.spec, exit };
  }
  const gone = processGone({ pid: record.pid, role: "worker", started: record.started }, probe);
  if (!gone) {
    return { status: "alive", record, spec: specRead.spec };
  }
  // Re-check exit.json once after observing exit to close the race between host writing exit.json and exiting.
  const exitAfter = readRunHostExit(record.hostDir);
  if (exitAfter !== null && exitAfter.runId === runId && exitAfter.specDigest === record.specDigest) {
    return { status: "exited", record, spec: specRead.spec, exit: exitAfter };
  }
  return { status: "crashed", record, reason: `Run host process ${record.pid} exited without writing an exit record.` };
}

/** List all run-host records present in `<stateDir>/run-hosts/`. */
export function listRunHostRecords(stateDir: string): RunHostRecord[] {
  const root = runHostsRoot(stateDir);
  if (!existsSync(root)) return [];
  const out: RunHostRecord[] = [];
  let names: string[];
  try { names = readdirSync(root); } catch { return []; }
  for (const name of names) {
    if (!/^run-\d+\.json$/.test(name)) continue;
    const rec = readRunHostRecordFile(join(root, name));
    if (rec !== null) out.push(rec);
  }
  return out.sort((a, b) => a.runId - b.runId);
}

/** Runtime dist directories still in use by live run-host processes (never pruned by `pruneRuntimes`). */
export function liveRunHostRuntimes(stateDir: string, probe: ProcessProbe = realProcessProbe): string[] {
  const dists = new Set<string>();
  for (const rec of listRunHostRecords(stateDir)) {
    const inspected = inspectRunHost(stateDir, rec.runId, probe);
    if (inspected.status === "alive") {
      if (inspected.spec.runtimeDist) dists.add(inspected.spec.runtimeDist);
    }
  }
  return [...dists];
}

/** Pids of live run hosts in `stateDir`, each proved by its recorded pid, start time, spec digest and protocol version
 * (inspectRunHost): what an update hands over and so never waits on or stops. A record that does not prove its host is
 * not listed, so a stray process is never left out of a stop by a pid alone. */
export function liveRunHostPids(stateDir: string, probe: ProcessProbe = realProcessProbe): number[] {
  const pids: number[] = [];
  for (const rec of listRunHostRecords(stateDir)) {
    const inspected = inspectRunHost(stateDir, rec.runId, probe);
    if (inspected.status === "alive") pids.push(inspected.record.pid);
  }
  return pids;
}

/** Count currently live run-host processes in `stateDir`. */
export function countLiveRunHosts(stateDir: string, probe: ProcessProbe = realProcessProbe): number {
  let count = 0;
  for (const rec of listRunHostRecords(stateDir)) {
    const inspected = inspectRunHost(stateDir, rec.runId, probe);
    if (inspected.status === "alive") count++;
  }
  return count;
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

// ---- tailing a live or exited host from the worker -------------------------

export type TailRunHostCallbacks = {
  onEvent?: (event: RunHostEvent) => void;
  onSessionId?: (sessionId: string) => void;
  onStreamEvent?: (event: Record<string, unknown>) => void;
  onDescendant?: (pid: number, group: boolean) => void;
  onDescendantExit?: (pid: number, group: boolean) => void;
  onAgentSpawn?: (pid: number, group: boolean) => void;
  onContainer?: (info: { backend: string; id: string; identity: string | null }) => void;
  onContainerEmpty?: () => void;
  onUnknown?: () => void;
  /** Called periodically with the latest applied seq so the caller can persist it. */
  onSeq?: (seq: number) => void;
  /** When this returns true, stop tailing IMMEDIATELY without stopping the host (worker handoff for update). */
  shouldHandoff?: () => boolean;
  /** When this returns true, write the host's stop file (explicit operator stop of this run). */
  shouldStopRun?: () => string | null;
  pollMs?: number;
  probe?: ProcessProbe;
  /** Optional wall-clock ceiling (ms) for tailing; when exceeded, throws a clear timeout error. Leave unset in production workers. */
  deadlineMs?: number;
  /** Optional AbortSignal to bound tailing; when aborted, throws a clear abort error. */
  signal?: AbortSignal;
};

export type TailRunHostOutcome =
  | { kind: "exited"; exit: RunHostExitRecord; lastSeq: number }
  | { kind: "handed-off"; lastSeq: number }
  | { kind: "crashed"; reason: string; lastSeq: number };

/**
 * Tail a run host's `events.jsonl` from `afterSeq` until `exit.json` appears, the host dies without an exit record,
 * or `shouldHandoff()` becomes true (worker restarting for an update — leaves the host running!).
 */
export async function tailRunHost(
  record: RunHostRecord,
  callbacks: TailRunHostCallbacks = {},
  initialAfterSeq = record.lastSeq,
): Promise<TailRunHostOutcome> {
  const eventsPath = runHostEventsPath(record.hostDir);
  const pollMs = Math.max(20, callbacks.pollMs ?? 80);
  const probe = callbacks.probe ?? realProcessProbe;
  const deadlineAt = callbacks.deadlineMs !== undefined && Number.isFinite(callbacks.deadlineMs)
    ? Date.now() + Math.max(0, callbacks.deadlineMs)
    : null;
  const signal = callbacks.signal;
  let lastSeq = initialAfterSeq;
  let byteOffset = 0;
  let stopSent = false;

  const waitTick = (ms: number): Promise<void> => new Promise<void>(resolve => {
    if (signal === undefined) {
      setTimeout(resolve, ms);
      return;
    }
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });

  const drainEvents = () => {
    const read = readRunHostEvents(eventsPath, { afterSeq: lastSeq, byteOffset });
    byteOffset = read.nextByteOffset;
    if (read.events.length === 0) return;
    for (const ev of read.events) {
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
    lastSeq = read.lastSeq;
    callbacks.onSeq?.(lastSeq);
  };

  for (;;) {
    drainEvents();

    const exit = readRunHostExit(record.hostDir);
    if (exit !== null && exit.runId === record.runId && exit.specDigest === record.specDigest) {
      drainEvents();
      return { kind: "exited", exit, lastSeq };
    }

    if (callbacks.shouldHandoff?.() === true) {
      return { kind: "handed-off", lastSeq };
    }

    if (!stopSent) {
      const stopReason = callbacks.shouldStopRun?.() ?? null;
      if (stopReason !== null) {
        stopSent = true;
        try { writeRunHostStop(record.hostDir, stopReason, "safe-point"); } catch { /* best effort */ }
      }
    }

    const gone = processGone({ pid: record.pid, role: "worker", started: record.started }, probe);
    if (gone) {
      drainEvents();
      const exitAfter = readRunHostExit(record.hostDir);
      if (exitAfter !== null && exitAfter.runId === record.runId && exitAfter.specDigest === record.specDigest) {
        return { kind: "exited", exit: exitAfter, lastSeq };
      }
      return { kind: "crashed", reason: `Run host process ${record.pid} exited without writing an exit record.`, lastSeq };
    }

    if (signal?.aborted) {
      throw Error(`Aborted tailing run host #${record.runId} (pid ${record.pid}) at seq ${lastSeq}.`);
    }
    if (deadlineAt !== null && Date.now() >= deadlineAt) {
      throw Error(`Timed out tailing run host #${record.runId} (pid ${record.pid}) after ${callbacks.deadlineMs}ms at seq ${lastSeq}.`);
    }

    const sleepMs = deadlineAt === null ? pollMs : Math.max(1, Math.min(pollMs, deadlineAt - Date.now()));
    await waitTick(sleepMs);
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

/** Fallback wall-clock limit for `transport: "plain"` when a run-host spec omits both timeoutMs and idleTimeoutMs. */
const DEFAULT_RUN_HOST_PLAIN_TIMEOUT_MS = 30 * 60_000;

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
      liveInput = new LiveInput({
        ...(spec.liveMaxTurns === undefined ? {} : { maxTurns: spec.liveMaxTurns }),
        ...(spec.timeoutMs === undefined ? {} : { hardDeadlineMs: spec.timeoutMs }),
      });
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
    const missingClocks = spec.timeoutMs === undefined && spec.idleTimeoutMs === undefined;
    const runOpts: RunOptions = {
      ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
      env: childEnv,
      ...(spec.omitEnv === undefined ? {} : { omitEnv: spec.omitEnv }),
      ...(spec.envAllowlist === undefined ? {} : { envAllowlist: spec.envAllowlist }),
      ...(spec.stdin === undefined ? {} : { stdin: spec.stdin }),
      ...(liveInput === null ? {} : { liveInput }),
      ...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : missingClocks && spec.transport === "plain" ? { timeoutMs: DEFAULT_RUN_HOST_PLAIN_TIMEOUT_MS } : {}),
      ...(spec.idleTimeoutMs !== undefined ? { idleTimeoutMs: spec.idleTimeoutMs } : missingClocks && spec.transport !== "plain" ? { idleTimeoutMs: DEFAULT_STREAM_IDLE_TIMEOUT_MS } : {}),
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
          ...(spec.acp.effort === undefined ? {} : { effort: spec.acp.effort }),
          ...(spec.acp.allowedModels === undefined ? {} : { allowedModels: spec.acp.allowedModels }),
          expect: spec.acp.expect,
          authMethod: spec.acp.authMethod,
          ...(spec.acp.resumeSession === undefined ? {} : { resumeSession: spec.acp.resumeSession }),
          ...(spec.acp.handshakeMs === undefined ? {} : { handshakeMs: spec.acp.handshakeMs }),
          ...(spec.acp.mcpOffer === undefined ? {} : { mcpOffer: spec.acp.mcpOffer }),
        },
      }),
      beforeSpawn: () => {
        checkStopFile();
        return !stopped;
      },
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
