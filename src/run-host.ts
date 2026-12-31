/**
 * Detached per-run agent host: `toolroll internal run-host --spec <file>`.
 *
 * Each build, plan, repair or review agent runs inside its own detached host process so stopping or restarting
 * Toolroll's worker during an update never kills running agents. The host owns the agent's stdio,
 * timeouts, and per-run temp/provider folders. It writes seq-numbered `events.jsonl` and an atomically renamed
 * `exit.json` in a private folder beside the database (`<stateDir>/run-hosts/`), and never opens the database.
 *
 * The worker spawns the host behind a stdin start gate (`--gate`), records its pid + start identity + spec digest
 * before opening the gate, and tails `events.jsonl` from a stored sequence number. A restarted worker adopts live
 * hosts by pid + start identity + matching spec digest + supported protocol version, closes out hosts that wrote
 * `exit.json`, or retires hosts that vanished without an exit record.
 */
import type { Store } from "./store.js";
import { programEnv } from "./program-folders.js";
import { answerTo, askingFirst } from "./asked-first.js";
import { askAboutLeases, hostedLeaseHeld, hostIdentityKey, runOccupancyProblem } from "./host-custody.js";
import { spawn, type SpawnOptions } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import type { EffortLevel } from "./contracts/provider.js";
import { readClaudePipe } from "./claude-pipe.js";
import { agentNamed, GUARD_REFUSAL } from "./toolroll-guard.js";
import type { FenceGrants } from "./agent-fence.js";
import { type LoopbackMode, type RunNetworkRecord } from "./egress.js";
import {
  activeEngineClient, execEngineLivenessAsync, execEngineLivenessSync, OwnEngine, registerRunHostLaunch,
  type EngineChannel, type RolePushEvent,
} from "./engine-launch.js";
import {
  DEFAULT_STREAM_IDLE_TIMEOUT_MS, sendClaudeToken, takeClaudeToken, watchClaudePipe,
  run as runPlain, runAcpSession, runClaudeStreamJsonl, runGeminiStreamJsonl, runStreamJsonl,
  terminateOwnedProcesses, type ExecResult, type RunOptions,
} from "./exec.js";
import { LiveInput } from "./live-input.js";
import { withoutLeadTokenEnv } from "./names.js";
import { carryBackPiRenewal, runPiStreamJsonl } from "./pi-build.js";
import { keepSessions, PI_SESSION_NAME, withCodexSessionsLock } from "./provider-home.js";
import { keepGeminiChat, type GeminiHome } from "./gemini-home.js";
import { ensurePrivateStateFolder, processGone, processStart, realProcessProbe, type ProcessProbe } from "./runner-process.js";

export const RUN_HOST_PROTOCOL_VERSION = 1 as const;
export const RUN_HOSTS_DIR = "run-hosts";
const MAX_SPEC_BYTES = 2 * 1024 * 1024;
const MAX_RECORD_BYTES = 512 * 1024;
const STOP_POLL_MS = 100;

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
  budget?: NonNullable<RunOptions["acp"]>["budget"];
};

export type RunHostPiRenewalSpec = {
  provider: string;
  /** The sign-in entry copied into the launch's folder: never in spec.json. It rides the host's spawn environment under
   * `copiedEnv` (JSON), is taken out before the agent starts, and is compared with on carry-back. */
  copiedEnv: string;
  dir: string;
  personHome: string;
};

/** The sealed launch spec names credentials only. Claude's access token travels separately on a pipe. */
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
  geminiHome?: GeminiHome;
  /** Codex sessions directory copy-back on clean exit (kept only once the agent group is gone). */
  codexSessions?: { dir: string; keepTo: string } | null;
  /** Pi renewal carry-back on clean exit (kept only once the agent group is gone). */
  piRenewal?: RunHostPiRenewalSpec | null;
  /** Pi sessions copy-back on clean exit. */
  piSessions?: { dir: string; keepTo: string } | null;
  /** Detached read-only review worktree owned by this host when handed off across restarts. */
  ownedReviewWorktree?: { repo: string; checkout: string } | null;
};

/** One sequenced event written to `events.jsonl`. Monotonically increasing `seq >= 1` makes re-reading idempotent. */
export type RunHostEvent =
  | { v: 1; seq: number; at: string; kind: "host-started"; hostPid: number; hostStarted: string | null }
  | { v: 1; seq: number; at: string; kind: "spawn-reserved"; group: boolean }
  | { v: 1; seq: number; at: string; kind: "spawn-failed" }
  | { v: 1; seq: number; at: string; kind: "agent-spawned"; pid: number; group: boolean }
  | { v: 1; seq: number; at: string; kind: "descendant"; pid: number; group: boolean }
  | { v: 1; seq: number; at: string; kind: "descendant-exit"; pid: number; group: boolean }
  | { v: 1; seq: number; at: string; kind: "session"; sessionId: string }
  | { v: 1; seq: number; at: string; kind: "stream-event"; event: Record<string, unknown> }
  | { v: 1; seq: number; at: string; kind: "stdout"; data: string }
  | { v: 1; seq: number; at: string; kind: "stderr"; data: string }
  | { v: 1; seq: number; at: string; kind: "container"; backend: string; id: string; identity: string | null }
  | { v: 1; seq: number; at: string; kind: "container-empty"; backend?: string; id?: string; identity?: string | null }
  | { v: 1; seq: number; at: string; kind: "unknown-process" }
  | { v: 1; seq: number; at: string; kind: "stop-received"; reason: string }
  | { v: 1; seq: number; at: string; kind: "exited"; code: number; timedOut: boolean; notFound: boolean; stopped: boolean; stoppedByPlane: boolean };

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type RunHostEventBody = DistributiveOmit<RunHostEvent, "v" | "seq" | "at">;

/** Final exit record written atomically to `exit.json` once the agent and its resources have closed. */
export type RunHostExitRecord = Pick<ExecResult, "containment" | "transientSpawnFailure"> & {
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
    /** Read-only investigate mode context persisted across worker adoption so the successor reads the surviving agent's output dir and checks against the original pre-launch snapshot. */
    investigateMode?: boolean;
    investigateDir?: string;
    investigateBefore?: {
      branch: string;
      head: string;
      digest: string;
    };
  };
  /** Reviewer request linkage and detached checkout custody, when role === "reviewer". */
  reviewer?: {
    requestId: number;
    sourceRunId: number;
    evidenceRoot?: string;
    partIndex?: number;
    partTotal?: number;
    shownLessons?: number[];
    checkout?: string;
    repo?: string;
    sourceHead?: string;
    poolRoot?: string;
    ignoredSnapshot?: string[];
  };
  /** Planner options, when role === "planner". */
  planner?: {
    outputDir?: string;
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
  const version = raw["v"];
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version <= 0) {
    return { ok: false, reason: "invalid", message: "Run-host spec is missing or has an invalid protocol version." };
  }
  if (version !== RUN_HOST_PROTOCOL_VERSION) {
    return {
      ok: false,
      reason: "unsupported-version",
      message: `Unsupported run-host protocol version ${String(version)}; this runtime speaks v${RUN_HOST_PROTOCOL_VERSION}.`,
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

export function readRunHostRecord(stateDir: string, runId: number, databaseFile?: string): RunHostRecord | null {
  const census = scanRunHosts(stateDir, databaseFile === undefined ? {} : { databaseFile });
  if (census.status !== "ok") return null;
  return census.records.find(rec => rec.runId === runId) ?? null;
}

export function removeRunHostRecord(stateDir: string, runId: number): void {
  try { rmSync(runHostPointerPath(stateDir, runId), { force: true }); } catch { /* ignore */ }
}

/** Called under the writer lock after the gated child exited without receiving start permission. */
export function discardAbortedHostPointer(stateDir: string, store: Store, rec: RunHostRecord): void {
  const db = store.handle;
  if (store.getRun(rec.runId)?.leaseId !== rec.leaseId) throw Error("Aborted launch lease changed");
  const key = `run_launch:${rec.runId}`;
  const row = db.prepare("SELECT value FROM housekeeping_cursor WHERE key=?").get(key);
  if (row) {
    const bound = JSON.parse(String(row.value));
    if (bound.phase === "host-launch-started" && hostIdentityKey({...bound, runId: rec.runId}) !== hostIdentityKey(rec))
      throw Error("Aborted launch identity changed");
  }
  const path = runHostPointerPath(stateDir, rec.runId);
  if (existsSync(path)) {
    const raw = readPrivateFileStrict(path, MAX_RECORD_BYTES);
    if (!raw) throw Error("Cannot verify the aborted host pointer");
    const saved = JSON.parse(raw.toString("utf8")) as RunHostRecord;
    if (saved.hostDir !== rec.hostDir || saved.leaseId !== rec.leaseId || hostIdentityKey(saved) !== hostIdentityKey(rec))
      throw Error("Aborted host pointer changed");
    rmSync(path);
  }
  db.prepare("DELETE FROM housekeeping_cursor WHERE key=?").run(key);
}

/** Delete only the exact launch whose role and custody both committed settlement.
 * Production pointer publication uses the same SQLite write boundary. */
export function pruneClosedRunHostRecords(stateDir: string, store: Store, now: Date): number {
  const census = scanRunHosts(stateDir, { ...(store.databaseFile() ? { databaseFile: store.databaseFile()! } : {}) });
  return pruneCensus(stateDir, store, now, census);
}

/** Startup can wait for the native census without holding up other projects' lease timers. Check
 * the activation gate again after the wait, before the same synchronous identity checks and unlink. */
export async function pruneStartupRunHosts(stateDir: string, store: Store, clock: () => Date, gated: () => boolean): Promise<void> {
  if (gated()) return;
  const args = censusArgs(stateDir, store.databaseFile() ?? undefined);
  const census = parseCensus(await execEngineLivenessAsync<RawEngineCensus>(args));
  if (!gated()) pruneCensus(stateDir, store, clock(), census);
}

/** Pruning and runtime switches can record exits only after they recheck the run under the lock. */
export function askAboutRunOccupancy(store: Store, runId: number, now: Date): void {
  store.goneRunProcesses(runId, now);
  runOccupancyProblem(store, runId, now, 0);
}

function pruneCensus(stateDir: string, store: Store, now: Date, census: RunHostCensus): number {
  if (census.status !== "ok") return 0;
  const livePidSet = new Set(census.livePids);
  let removed = 0;
  for (const rec of census.records) {
    // Never unlink a pointer whose host PID is still live in the census or not positively proven gone.
    if (livePidSet.has(rec.pid) || !verifyHostProcessGone(rec.pid, rec.started)) continue;
    // Asked with the database free: a host or a process that has ended stays ended, and the record is compared again below.
    const inspect = () => answerTo(() => ["run host", stateDir, rec.runId, hostIdentityKey(rec)], () => inspectRunHost(stateDir, rec.runId, undefined, store.databaseFile() ?? undefined), ["run host", stateDir, rec.runId]);
    const launched = () => store.handle.prepare("SELECT 1 FROM housekeeping_cursor WHERE key=?").get(`run_launch:${rec.runId}`) !== undefined
      || store.serviceCursor(`host-reserved:${rec.runId}`) !== 0;
    const ask = (): void => {
      const run = store.getRun(rec.runId);
      if (!run || run.outcome === null || run.leaseId !== rec.leaseId) return;
      if (launched()) askAboutLeases(store, [rec.leaseId], now);
      else { inspect(); askAboutRunOccupancy(store, rec.runId, now); }
    };
    askingFirst(store.handle, ask, () => store.transact(() => {
      const run = store.getRun(rec.runId);
      if (!run || run.outcome === null || run.leaseId !== rec.leaseId) return;
      const key = hostIdentityKey(rec);
      if (launched()) {
        if (!store.serviceCursor(`host-sealed:${rec.runId}:${key}`) || hostedLeaseHeld(store, rec.leaseId, now)) return;
      } else {
        const inspected = inspect();
        if (!inspected || inspected.status === "alive" || inspected.status === "storage-error") return;
        if (inspected.status === "unsupported-version" && inspected.hostGone !== true) return;
        if (runOccupancyProblem(store, rec.runId, now) !== null) return;
      }
      const path = runHostPointerPath(stateDir, rec.runId);
      const bytes = readPrivateFileStrict(path, MAX_RECORD_BYTES);
      if (!bytes) return;
      const current = JSON.parse(bytes.toString("utf8")) as RunHostRecord;
      if (current.hostDir !== rec.hostDir || current.leaseId !== rec.leaseId || hostIdentityKey(current) !== key) return;
      rmSync(path);
      removed++;
    }));
  }
  return removed;
}

/** Delete a single run-host pointer only if its on-disk content still matches `expected`. */
export function removeVerifiedRunHostRecord(stateDir: string, expected: Pick<RunHostRecord, "runId" | "hostDir" | "leaseId" | "pid" | "started" | "specDigest">): boolean {
  const path = runHostPointerPath(stateDir, expected.runId);
  const bytes = readPrivateFileStrict(path, MAX_RECORD_BYTES);
  if (!bytes) return false;
  try {
    const current = JSON.parse(bytes.toString("utf8")) as RunHostRecord;
    if (current.hostDir !== expected.hostDir || current.leaseId !== expected.leaseId || hostIdentityKey(current) !== hostIdentityKey(expected)) {
      return false;
    }
    rmSync(path);
    return true;
  } catch {
    return false;
  }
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

/** Write `stop.json` only after re-verifying the pointer identity and private host directory containment. */
export function writeRunHostStopBound(
  stateDir: string,
  expected: Pick<RunHostRecord, "runId" | "hostDir" | "leaseId" | "pid" | "started" | "specDigest">,
  reason: string,
  mode: "safe-point" | "hard" = "safe-point",
): boolean {
  const rootPath = runHostsRoot(stateDir);
  const ptrBytes = readPrivateFileStrict(runHostPointerPath(stateDir, expected.runId), MAX_RECORD_BYTES);
  if (!ptrBytes) return false;
  let current: RunHostRecord;
  try {
    current = JSON.parse(ptrBytes.toString("utf8")) as RunHostRecord;
  } catch {
    return false;
  }
  if (current.runId !== expected.runId || current.hostDir !== expected.hostDir
      || current.leaseId !== expected.leaseId || hostIdentityKey(current) !== hostIdentityKey(expected)) {
    return false;
  }
  try {
    const rootSt = lstatSync(rootPath);
    if (!rootSt.isDirectory() || rootSt.isSymbolicLink()) return false;
    const rootReal = realpathSync(rootPath);
    const hostSt = lstatSync(current.hostDir);
    if (!hostSt.isDirectory() || hostSt.isSymbolicLink()) return false;
    const hostReal = realpathSync(current.hostDir);
    if (dirname(hostReal) !== rootReal) return false;
    writeAtomicPrivateJson(runHostStopPath(hostReal), { v: 1, mode, reason, at: new Date().toISOString() });
    return true;
  } catch {
    return false;
  }
}

// ---- inspection & adoption helpers (routed through Rust `toolroll-engine`) -

export type InspectedRunHost =
  | { status: "alive"; record: RunHostRecord; spec: RunHostSpec }
  | { status: "exited"; record: RunHostRecord; spec: RunHostSpec; exit: RunHostExitRecord }
  | { status: "crashed"; record: RunHostRecord; reason: string }
  | { status: "unsupported-version"; record: RunHostRecord; message: string; hostGone?: boolean }
  | { status: "storage-error"; reason: string }
  | { status: "no-host" };

export type RunHostCensus =
  | { status: "ok"; records: RunHostRecord[]; liveRuntimes: string[]; livePids: number[]; liveCount: number }
  | { status: "unknown"; reason: string };

type RawEngineCensus = {
  status?: unknown;
  reason?: unknown;
  records?: unknown;
  liveRuntimes?: unknown;
  livePids?: unknown;
  liveCount?: unknown;
};

/**
 * Scan `<stateDir>/run-hosts/` via native Rust `toolroll-engine liveness list-run-hosts`.
 * Never guesses `orders.db`: pass `databaseFile` explicitly to enforce durable launch bindings.
 * A failed, timed-out, malformed, or untrusted scan returns `{ status: "unknown", reason }` — never empty/zero.
 */
export function scanRunHosts(
  stateDir: string,
  options: { databaseFile?: string; timeoutMs?: number } = {},
): RunHostCensus {
  return parseCensus(execEngineLivenessSync<RawEngineCensus>(censusArgs(stateDir, options.databaseFile), options.timeoutMs));
}

function censusArgs(stateDir: string, databaseFile?: string): string[] {
  return ["list-run-hosts", "--state-dir", stateDir, ...(databaseFile !== undefined ? ["--db", databaseFile] : [])];
}

function parseCensus(res: RawEngineCensus | null): RunHostCensus {
  if (res === null) {
    return { status: "unknown", reason: "toolroll-engine list-run-hosts failed or timed out" };
  }
  if (res.status !== "ok") {
    const reason = typeof res.reason === "string" && res.reason !== ""
      ? res.reason
      : "toolroll-engine list-run-hosts returned unknown status";
    return { status: "unknown", reason };
  }
  if (
    !Array.isArray(res.records)
    || !Array.isArray(res.liveRuntimes)
    || !Array.isArray(res.livePids)
    || typeof res.liveCount !== "number"
  ) {
    return { status: "unknown", reason: "toolroll-engine list-run-hosts returned malformed census" };
  }
  return {
    status: "ok",
    records: res.records as RunHostRecord[],
    liveRuntimes: res.liveRuntimes as string[],
    livePids: res.livePids as number[],
    liveCount: res.liveCount,
  };
}

/**
 * Inspect a single run's host record on disk via Rust `toolroll-engine liveness inspect-run-host`:
 * uses pinned `PrivateDir` (`openat`/`O_NOFOLLOW`/`fstat`), enforces durable launch bindings when
 * `databaseFile` is supplied (never guesses `orders.db`), checks PID identity before `spec.json`,
 * and fails closed as `storage-error` on unreadable/malformed specs or DB binding errors.
 */
export function inspectRunHost(
  stateDir: string,
  runId: number,
  probe: ProcessProbe = realProcessProbe,
  databaseFile?: string,
): InspectedRunHost {
  void probe;
  const args = [
    "inspect-run-host",
    "--state-dir",
    stateDir,
    "--run-id",
    String(runId),
    ...(databaseFile !== undefined ? ["--db", databaseFile] : []),
  ];
  const res = execEngineLivenessSync<InspectedRunHost>(args);
  if (res === null) {
    return { status: "storage-error", reason: "toolroll-engine inspect-run-host failed" };
  }
  return res;
}

/** Non-blocking variant of `inspectRunHost` for startup adoption so open runs inspect in parallel off the event loop. */
export async function inspectRunHostAsync(
  stateDir: string,
  runId: number,
  probe: ProcessProbe = realProcessProbe,
  databaseFile?: string,
): Promise<InspectedRunHost> {
  void probe;
  const args = [
    "inspect-run-host",
    "--state-dir",
    stateDir,
    "--run-id",
    String(runId),
    ...(databaseFile !== undefined ? ["--db", databaseFile] : []),
  ];
  const res = await execEngineLivenessAsync<InspectedRunHost>(args);
  if (res === null) {
    return { status: "storage-error", reason: "toolroll-engine inspect-run-host failed" };
  }
  return res;
}

/** List all run-host records present in `<stateDir>/run-hosts/` via Rust `toolroll-engine`, or `"unknown"` on scan failure. */
export function listRunHostRecords(stateDir: string, databaseFile?: string): RunHostRecord[] | "unknown" {
  const census = scanRunHosts(stateDir, databaseFile === undefined ? {} : { databaseFile });
  return census.status === "ok" ? census.records : "unknown";
}

/** Runtime dist directories still in use by live run-host processes (never pruned by `pruneRuntimes`), or `"unknown"` on scan failure. */
export function liveRunHostRuntimes(
  stateDir: string,
  probe: ProcessProbe = realProcessProbe,
  databaseFile?: string,
): string[] | "unknown" {
  void probe;
  const census = scanRunHosts(stateDir, databaseFile === undefined ? {} : { databaseFile });
  return census.status === "ok" ? census.liveRuntimes : "unknown";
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

/** Whether a staged runtime `dist` emits per-launch `host-accepted:<journal>:<launch>` custody receipts and supports engine supervision. */
export function distSupportsCustodyReceipts(dist: string): boolean {
  try {
    const raw = JSON.parse(readFileSync(join(dist, "capabilities.json"), "utf8")) as Record<string, unknown>;
    return raw["v"] === 1 && raw["adoptRunHost"] === true && raw["custodyReceipts"] === true;
  } catch {
    return false;
  }
}

export function distSupportsClaudePipe(dist: string): boolean {
  try {
    const raw = JSON.parse(readFileSync(join(dist, "capabilities.json"), "utf8")) as Record<string, unknown>;
    return raw["v"] === 1 && raw["claudePipe"] === true;
  } catch { return false; }
}

/** Whether a staged runtime `dist` runs the Rust engine supervisor and can adopt engine-owned live hosts. */
export const distSupportsEngineSupervision = distSupportsCustodyReceipts;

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
 * without ever being written to the sealed spec on disk. */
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
    ...programEnv(),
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
  abortGate: () => Promise<boolean>;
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
  // The host needs only credentials named by the spec. Claude's pipe stays empty until custody is recorded.
  const sealed = withoutCredentialEnv(spec, options.secrets ?? {});
  const { specPath, digest } = writeRunHostSpec(sealed.spec);
  const cmd = (options.command ?? defaultRunHostCommand)(specPath, true);
  const env = runHostProcessEnv(sealed.secrets);
  const claude = spec.transport === "claude-stream-jsonl" || (spec.fenceGrants?.guard?.agent ?? agentNamed(spec.file)) === "claude";
  const token = claude ? takeClaudeToken(env) : undefined;
  const child = spawn(cmd.file, cmd.args, {
    cwd: spec.hostDir,
    env,
    detached: true,
    stdio: token ? ["pipe", "ignore", "ignore", "pipe"] : ["pipe", "ignore", "ignore"],
  } satisfies SpawnOptions);
  child.stdin?.on("error", () => {});
  if (child.pid === undefined) {
    child.once("error", () => {});
    child.stdio?.[3]?.destroy();
    child.stdin?.destroy();
    throw Error(`Could not start run host for run #${spec.runId}.`);
  }
  if (token) watchClaudePipe(child, 3);
  const pid = child.pid;
  let gateClosed = false;
  const abortGate = async (): Promise<boolean> => {
    if (gateClosed) return child.exitCode !== null || child.signalCode !== null;
    gateClosed = true;
    const exited = new Promise<boolean>(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) { resolve(true); return; }
      const onExit = () => { clearTimeout(killTimer); clearTimeout(timer); resolve(true); };
      // Safe against PID reuse: `child` is our own unreaped direct child handle, so its PID cannot be recycled until waitpid emits `exit`.
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill("SIGKILL"); } catch { /* ignore */ }
        }
      }, 1500);
      killTimer.unref?.();
      const timer = setTimeout(() => { clearTimeout(killTimer); child.off("exit", onExit); resolve(false); }, 5000);
      timer.unref?.();
      child.once("exit", onExit);
    });
    child.stdio[3]?.destroy();
    child.stdin?.destroy();
    return exited;
  };
  const probe = options.probe ?? realProcessProbe;
  let started: string | null;
  try { started = probe.start(pid); } catch { started = null; }
  if (started === null) {
    child.stdio[3]?.destroy();
    const err = Error(`Could not read process identity for run host ${pid} (run #${spec.runId}).`) as Error & {
      hostSpawnAttempted?: boolean;
      abortGate?: () => Promise<boolean>;
    };
    err.hostSpawnAttempted = true;
    err.abortGate = abortGate;
    throw err;
  }
  const releaseGate = () => {
    if (gateClosed) return;
    gateClosed = true;
    const start = () => {
      try { child.stdin?.end(JSON.stringify({ start: started, ...(token ? { claudePipe: true } : {}) }) + "\n"); }
      catch { child.stdin?.destroy(); }
      try { (child.stdin as unknown as { unref?: () => void } | null)?.unref?.(); } catch { /* Already closed. */ }
    };
    if (token) {
      try { sendClaudeToken(child, token, 3, start); }
      catch { child.stdin?.destroy(); }
    } else start();
    child.unref();
  };
  return { pid, started, specPath, specDigest: digest, releaseGate, abortGate };
}

// ---- engine-backed run-host supervision (zero 80 ms /bin/ps or fsync polling) ---

export type SuperviseRunHostCallbacks = {
  appliedThrough?: () => number;
  applyEvent?: (event: RunHostEvent, apply: () => void) => void;
  sealExit?: (lastSeq: number) => void;
  sealCrash?: (lastSeq: number) => void;
  onEvent?: (event: RunHostEvent) => void;
  onSessionId?: (sessionId: string) => void;
  onStreamEvent?: (event: Record<string, unknown>) => void;
  onSpawnReserved?: (group: boolean, seq?: number) => void;
  onSpawnFailed?: (seq?: number) => void;
  onDescendant?: (pid: number, group: boolean, seq?: number) => void;
  onDescendantExit?: (pid: number, group: boolean, seq?: number) => void;
  onAgentSpawn?: (pid: number, group: boolean, seq?: number) => void;
  onContainer?: (info: { backend: string; id: string; identity: string | null }, seq?: number) => void;
  onContainerEmpty?: (info: { backend: string; id: string; identity: string | null }, seq?: number) => void;
  onUnknown?: (seq?: number) => void;
  /** When this returns true, stop supervising IMMEDIATELY without stopping the host (worker handoff for update). */
  shouldHandoff?: () => boolean;
  /** When this returns non-null, ask the engine to write the verified stop file (person or worker shutdown). */
  shouldStopRun?: () => string | null;
  /** Monotonic deadline for hard shutdown. Expiry leaves custody open for adoption. */
  shutdownDeadline?: () => number | undefined;
  /** Live engine channel; defaults to `activeEngineClient()` (spawns an ephemeral engine if none is active). */
  engine?: EngineChannel;
  /** Database path used when spawning an ephemeral engine for daemon-less CLI / tests. */
  databaseFile?: string;
  /** Cadence (ms) for checking in-memory `shouldHandoff`/`shouldStopRun` flags (zero OS probes). */
  controlPollMs?: number;
  /** True when the caller already registered the durable launch binding before opening the host gate. */
  alreadyRegistered?: boolean;
  /** True on adoption after a worker restart so supervision resumes from the engine's durable applied cursor. */
  resumeFromCursor?: boolean;
  /** Base retry delay (ms) after transient IPC or replay failures. */
  retryMs?: number;
  /** Optional wall-clock ceiling (ms); when exceeded, rejects with a clear timeout error. */
  deadlineMs?: number;
  /** Optional AbortSignal; when aborted, rejects with a clear abort error. */
  signal?: AbortSignal;
};

export type SuperviseRunHostOutcome =
  | { kind: "exited"; exit: RunHostExitRecord; lastSeq: number }
  | { kind: "handed-off"; lastSeq: number }
  | { kind: "crashed"; reason: string; lastSeq: number };

type EngineEventGap = {
  committedSeq: number;
  exitLastSeq: number;
  reason?: string;
};

type EngineRunSummary = {
  runId: number;
  pid?: number;
  started?: string;
  specDigest?: string;
  lastSeq: number;
  appliedSeq?: number;
  status: "alive" | "exited" | "crashed" | "unsupported-version" | "storage-error" | "handed-off";
  exit?: { lastSeq?: number };
  eventGap?: EngineEventGap;
  hostGone?: boolean;
  detail?: string;
};

/** Confirm host death via native Rust `toolroll-engine liveness verify` (returns true only on proven `gone`). */
function verifyHostProcessGone(pid: number, started: string): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1 || started === "") return false;
  const res = execEngineLivenessSync<{ status: "alive" | "gone" | "unknown"; reason?: string }>([
    "verify",
    "--pid",
    String(pid),
    "--started",
    started,
  ]);
  return res?.status === "gone";
}

function parseEventGap(raw: unknown): EngineEventGap | null {
  if (!isObj(raw)) return null;
  const committedSeq = raw["committedSeq"];
  const exitLastSeq = raw["exitLastSeq"];
  if (
    typeof committedSeq !== "number"
    || !Number.isSafeInteger(committedSeq)
    || committedSeq < 0
    || typeof exitLastSeq !== "number"
    || !Number.isSafeInteger(exitLastSeq)
    || exitLastSeq < 0
  ) {
    return null;
  }
  return {
    committedSeq,
    exitLastSeq,
    ...(typeof raw["reason"] === "string" && raw["reason"] !== "" ? { reason: raw["reason"] } : {}),
  };
}

type EngineEventsResponse = {
  runId: number;
  summary: EngineRunSummary | null;
  appliedSeq?: number;
  ingestedSeq?: number;
  events: { seq?: number; event?: unknown }[];
};

function exitMatchesHostRecord(exit: unknown, record: RunHostRecord): exit is RunHostExitRecord {
  if (!isObj(exit)) return false;
  return exit["v"] === RUN_HOST_PROTOCOL_VERSION
    && exit["runId"] === record.runId
    && exit["specDigest"] === record.specDigest
    && exit["hostPid"] === record.pid
    && typeof exit["hostStarted"] === "string"
    && exit["hostStarted"] === record.started
    && typeof exit["code"] === "number"
    && typeof exit["lastSeq"] === "number"
    && Number.isSafeInteger(exit["lastSeq"])
    && exit["lastSeq"] >= 0;
}

const HOST_EVENT_KINDS = new Set<RunHostEvent["kind"]>([
  "host-started", "spawn-reserved", "spawn-failed", "agent-spawned", "descendant", "descendant-exit",
  "session", "stream-event", "stdout", "stderr", "container", "container-empty", "unknown-process", "stop-received", "exited",
]);

function dispatchHostEvent(ev: RunHostEvent, callbacks: SuperviseRunHostCallbacks): void {
  if (!HOST_EVENT_KINDS.has(ev.kind)) throw Error("Unrecognized host event kind");
  const positivePid = (v: number) => Number.isSafeInteger(v) && v > 1;
  if (typeof ev.at !== "string" || !Number.isFinite(Date.parse(ev.at))) throw Error("Invalid host event time");
  switch (ev.kind) {
    case "unknown-process": case "spawn-failed": break;
    case "spawn-reserved":
      if (typeof ev.group !== "boolean") throw Error("Invalid spawn reservation");
      break;
    case "agent-spawned": case "descendant": case "descendant-exit":
      if (!positivePid(ev.pid) || typeof ev.group !== "boolean") throw Error("Invalid process witness");
      break;
    case "container":
      if (typeof ev.backend !== "string" || !ev.backend || typeof ev.id !== "string" || !ev.id
          || (ev.identity !== null && typeof ev.identity !== "string")) throw Error("Invalid container identity");
      break;
    case "container-empty":
      if (typeof ev.backend !== "string" || !ev.backend || typeof ev.id !== "string" || !ev.id
          || (ev.identity !== undefined && ev.identity !== null && typeof ev.identity !== "string")) {
        throw Error("Invalid container identity");
      }
      break;
    case "host-started":
      if (!positivePid(ev.hostPid) || typeof ev.hostStarted !== "string" || !ev.hostStarted) throw Error("Invalid host start identity");
      break;
    case "stdout": case "stderr": if (typeof ev.data !== "string") throw Error("Invalid host output"); break;
    case "stream-event": if (!isObj(ev.event)) throw Error("Invalid stream event"); break;
    case "session": if (typeof ev.sessionId !== "string" || !ev.sessionId) throw Error("Invalid session identifier"); break;
    case "stop-received": if (typeof ev.reason !== "string") throw Error("Invalid stop reason"); break;
    case "exited":
      if (!Number.isSafeInteger(ev.code) || [ev.timedOut, ev.notFound, ev.stopped, ev.stoppedByPlane].some(flag => typeof flag !== "boolean"))
        throw Error("Invalid host exit event");
      break;
  }
  callbacks.onEvent?.(ev);
  if (ev.kind === "spawn-reserved") callbacks.onSpawnReserved?.(ev.group, ev.seq);
  else if (ev.kind === "spawn-failed") callbacks.onSpawnFailed?.(ev.seq);
  else if (ev.kind === "agent-spawned") callbacks.onAgentSpawn?.(ev.pid, ev.group, ev.seq);
  else if (ev.kind === "descendant") callbacks.onDescendant?.(ev.pid, ev.group, ev.seq);
  else if (ev.kind === "descendant-exit") callbacks.onDescendantExit?.(ev.pid, ev.group, ev.seq);
  else if (ev.kind === "session") callbacks.onSessionId?.(ev.sessionId);
  else if (ev.kind === "stream-event") callbacks.onStreamEvent?.(ev.event);
  else if (ev.kind === "container") callbacks.onContainer?.({ backend: ev.backend, id: ev.id, identity: ev.identity }, ev.seq);
  else if (ev.kind === "container-empty") {
    callbacks.onContainerEmpty?.({
      backend: ev.backend!,
      id: ev.id!,
      identity: typeof ev.identity === "string" ? ev.identity : null,
    }, ev.seq);
  }
  else if (ev.kind === "unknown-process") callbacks.onUnknown?.(ev.seq);
}

function sortEventRows(rows: readonly { seq?: number; event?: unknown }[]): { seq?: number; event?: unknown }[] {
  return [...rows].sort((a, b) => {
    const sa = typeof a.seq === "number" ? a.seq : (isObj(a.event) && typeof a.event["seq"] === "number" ? a.event["seq"] : 0);
    const sb = typeof b.seq === "number" ? b.seq : (isObj(b.event) && typeof b.event["seq"] === "number" ? b.event["seq"] : 0);
    return sa - sb;
  });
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
  const startedAt = performance.now();
  const deadline = callbacks.deadlineMs;
  const timeout = deadline !== undefined && Number.isFinite(deadline)
    ? AbortSignal.timeout(Math.min(2_147_483_647, Math.max(0, Math.floor(deadline)))) : undefined;
  const startupSignal = timeout && signal ? AbortSignal.any([timeout, signal]) : timeout ?? signal;
  if (signal?.aborted) {
    throw Error(`Aborted supervising run host #${record.runId} (pid ${record.pid}) at seq ${initialAfterSeq}.`);
  }

  let ownedEngine: OwnEngine | null = null;
  let engine = callbacks.engine ?? activeEngineClient();
  if (engine === null) {
    const dbPath = callbacks.databaseFile ?? join(stateDir, "orders.db");
    ownedEngine = await OwnEngine.start({
      dbPath,
      stateDir,
      disableCheckpointer: true,
    }, startupSignal);
    engine = ownedEngine;
  }

  const runId = record.runId;
  let lastSeq = callbacks.appliedThrough?.() ?? (callbacks.resumeFromCursor ? 0 : initialAfterSeq);
  let failedSeq: number | null = null;
  let observedEventGap: EngineEventGap | null = null;
  let stopSent = false;
  let stopInFlight = false;
  let stopFailures = 0;
  let nextStopAttemptAt = 0;
  let handoffInFlight = false;
  let handoffFailures = 0;
  let nextHandoffAttemptAt = 0;
  let settled = false;
  let ready = false;
  let launchRegistered = callbacks.alreadyRegistered === true;
  let cursorResumed = callbacks.appliedThrough !== undefined || callbacks.resumeFromCursor !== true;
  let ackedSeq = lastSeq;
  let pendingAckSeq = lastSeq;
  let ackInFlight = false;
  let syncRunning = false;
  let syncQueued = false;
  let retryFailures = 0;
  let lastSyncedAt = 0;

  const pollMs = Math.max(25, callbacks.controlPollMs ?? 250);
  const retryBaseMs = Math.max(20, callbacks.retryMs ?? Math.min(pollMs, 100));

  try {
    return await new Promise<SuperviseRunHostOutcome>((resolveRun, rejectRun) => {
      let offEvent: (() => void) | null = null;
      let controlTimer: ReturnType<typeof setInterval> | null = null;
      let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
      let retryTimer: ReturnType<typeof setTimeout> | null = null;
      let stopRetryTimer: ReturnType<typeof setTimeout> | null = null;
      let handoffRetryTimer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = () => {
        offEvent?.();
        offEvent = null;
        if (controlTimer !== null) { clearInterval(controlTimer); controlTimer = null; }
        if (deadlineTimer !== null) { clearTimeout(deadlineTimer); deadlineTimer = null; }
        if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null; }
        if (stopRetryTimer !== null) { clearTimeout(stopRetryTimer); stopRetryTimer = null; }
        if (handoffRetryTimer !== null) { clearTimeout(handoffRetryTimer); handoffRetryTimer = null; }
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
      if (signal?.aborted) { onAbort(); return; }
      if (signal !== undefined) signal.addEventListener("abort", onAbort, { once: true });

      if (callbacks.deadlineMs !== undefined && Number.isFinite(callbacks.deadlineMs)) {
        deadlineTimer = setTimeout(() => {
          fail(Error(`Timed out supervising run host #${runId} (pid ${record.pid}) after ${callbacks.deadlineMs}ms at seq ${lastSeq}.`));
        }, Math.max(0, callbacks.deadlineMs - (performance.now() - startedAt)));
        deadlineTimer.unref?.();
      }

      const scheduleAck = (seq: number) => {
        if (seq > pendingAckSeq) pendingAckSeq = seq;
        if (ackInFlight || settled || pendingAckSeq <= ackedSeq) return;
        ackInFlight = true;
        void (async () => {
          try {
            while (!settled && pendingAckSeq > ackedSeq) {
              const target = pendingAckSeq;
              const res = await engine.request("POST", `/v1/supervise/runs/${runId}/ack`, { seq: target }, 3_000);
              if (res.status === 200) ackedSeq = Math.max(ackedSeq, target);
              else break;
            }
          } catch {
            // Best-effort ack: custody callbacks remain idempotent on replay if the worker crashes before ack lands.
          } finally {
            ackInFlight = false;
          }
        })();
      };

      const flushAck = async (): Promise<void> => {
        if (settled || lastSeq <= ackedSeq) return;
        try {
          const res = await engine.request("POST", `/v1/supervise/runs/${runId}/ack`, { seq: lastSeq }, 1_500);
          if (res.status === 200) ackedSeq = Math.max(ackedSeq, lastSeq);
        } catch { /* best effort */ }
      };

      const scheduleRetry = () => {
        if (settled || retryTimer !== null) return;
        const delay = Math.min(retryBaseMs * (2 ** Math.min(retryFailures, 5)), 2_000);
        retryFailures += 1;
        retryTimer = setTimeout(() => {
          retryTimer = null;
          triggerSync();
        }, delay);
        retryTimer.unref?.();
      };

      const scheduleStopRetry = () => {
        if (settled || stopSent) return;
        const delay = Math.min(retryBaseMs * (2 ** Math.min(stopFailures, 5)), 2_000);
        stopFailures += 1;
        nextStopAttemptAt = Date.now() + delay;
        if (stopRetryTimer !== null) return;
        stopRetryTimer = setTimeout(() => {
          stopRetryTimer = null;
          if (settled) return;
          checkControls();
          triggerSync();
        }, delay);
        stopRetryTimer.unref?.();
      };

      const scheduleHandoffRetry = () => {
        if (settled) return;
        const delay = Math.min(retryBaseMs * (2 ** Math.min(handoffFailures, 5)), 2_000);
        handoffFailures += 1;
        nextHandoffAttemptAt = Date.now() + delay;
        if (handoffRetryTimer !== null) return;
        handoffRetryTimer = setTimeout(() => {
          handoffRetryTimer = null;
          if (settled) return;
          checkControls();
        }, delay);
        handoffRetryTimer.unref?.();
      };

      // Commit the event callback BEFORE advancing `lastSeq` so a thrown custody write is never skipped,
      // enforce strict contiguity (`seq === lastSeq + 1`) so interior gaps can never pass silently,
      // and hold later sequence numbers until replay retries and commits `failedSeq` in order.
      const deliverRawEvent = (raw: unknown): "applied" | "ignored" | "held" | { kind: "gap"; expected: number; got: number } => {
        if (!isObj(raw) || raw["v"] !== RUN_HOST_PROTOCOL_VERSION) return "ignored";
        const seq = raw["seq"];
        if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq <= 0 || seq <= lastSeq) return "ignored";
        if (failedSeq !== null && seq > failedSeq) {
          scheduleRetry();
          return "held";
        }
        const expected = lastSeq + 1;
        if (seq > expected) {
          return { kind: "gap", expected, got: seq };
        }
        try {
          const event = raw as unknown as RunHostEvent;
          const apply = () => dispatchHostEvent(event, callbacks);
          if (callbacks.applyEvent) callbacks.applyEvent(event, apply);
          else apply();
        } catch (err) {
          failedSeq = failedSeq === null ? seq : Math.min(failedSeq, seq);
          scheduleRetry();
          throw err;
        }
        lastSeq = seq;
        if (failedSeq !== null && seq >= failedSeq) failedSeq = null;
        scheduleAck(lastSeq);
        return "applied";
      };

      const expectedLaunchKey = `run_host_cursor:${runId}:${hostIdentityKey(record)}`;
      const awaitingRegistration: RolePushEvent[] = [];
      let bufferBytesLeft = MAX_RECORD_BYTES;

      const handoffResponseConfirmsLaunch = (body: unknown): boolean => {
        if (!isObj(body)) return false;
        const launches = body["handedOffLaunches"];
        if (Array.isArray(launches)) {
          return launches.some(entry => isObj(entry) && entry["runId"] === runId && entry["launchKey"] === expectedLaunchKey);
        }
        const ids = body["handedOff"];
        return Array.isArray(ids) && ids.includes(runId);
      };

      const checkControls = () => {
        if (settled) return;
        const stopBy = callbacks.shutdownDeadline?.();
        if (stopBy !== undefined && performance.now() >= stopBy) { finish({ kind: "handed-off", lastSeq }); return; }
        if (callbacks.shouldHandoff?.() === true) {
          if (!handoffInFlight && Date.now() >= nextHandoffAttemptAt) {
            handoffInFlight = true;
            void engine.request("POST", "/v1/supervise/handoff", {
              runId,
              launchKey: expectedLaunchKey,
            }, 5_000).then(res => {
              handoffInFlight = false;
              if (settled) return;
              if (res.status === 200 && handoffResponseConfirmsLaunch(res.body)) {
                if (handoffRetryTimer !== null) { clearTimeout(handoffRetryTimer); handoffRetryTimer = null; }
                finish({ kind: "handed-off", lastSeq });
              } else {
                scheduleHandoffRetry();
                triggerSync();
              }
            }).catch(() => {
              handoffInFlight = false;
              if (!settled) scheduleHandoffRetry();
            });
          }
          return;
        }
        // A registered launch can receive its bound stop even while the first events read is pending.
        if (launchRegistered && !stopSent && !stopInFlight && Date.now() >= nextStopAttemptAt) {
          const stopReason = callbacks.shouldStopRun?.() ?? null;
          if (stopReason !== null) {
            stopInFlight = true;
            void engine.request("POST", `/v1/supervise/runs/${runId}/stop`, {
              launchKey: expectedLaunchKey,
              reason: stopReason,
              mode: "safe-point",
            }, 5_000).then(res => {
              stopInFlight = false;
              if (settled) return;
              if (res.status === 200) {
                stopSent = true;
                stopFailures = 0;
                nextStopAttemptAt = 0;
                if (stopRetryTimer !== null) { clearTimeout(stopRetryTimer); stopRetryTimer = null; }
              } else {
                // Non-200 (e.g. 503 or 409): keep stopSent false and back off stop retries independently of healthy reads.
                stopSent = false;
                scheduleStopRetry();
              }
            }).catch(() => {
              stopInFlight = false;
              if (!settled) {
                stopSent = false;
                scheduleStopRetry();
              }
            });
          }
        }
      };

      const replayUpTo = async (targetSeq: number): Promise<{ kind: "ok" } | { kind: "retry" } | { kind: "gap"; reason: string }> => {
        if (!observedEventGap && lastSeq >= targetSeq && failedSeq === null) return { kind: "ok" };
        let evRes: { status: number; body: EngineEventsResponse };
        try {
          evRes = await engine.request<EngineEventsResponse>(
            "GET",
            `/v1/supervise/runs/${runId}/events?afterSeq=${lastSeq}`,
            null,
            5_000,
          );
        } catch {
          return { kind: "retry" };
        }
        if (settled) return { kind: "ok" };
        if (evRes.status !== 200 || !isObj(evRes.body) || !Array.isArray(evRes.body.events)) {
          return { kind: "retry" };
        }
        const gapFromSummary = parseEventGap(evRes.body.summary?.eventGap);
        if (gapFromSummary !== null) observedEventGap = gapFromSummary;
        for (const row of sortEventRows(evRes.body.events)) {
          let delivered: ReturnType<typeof deliverRawEvent>;
          try {
            delivered = deliverRawEvent(row.event);
          } catch {
            return { kind: "retry" };
          }
          if (typeof delivered === "object" && delivered.kind === "gap") {
            return {
              kind: "gap",
              reason: `Run host #${runId} event stream has a sequence gap (expected seq ${delivered.expected}, got seq ${delivered.got}).`,
            };
          }
        }
        if (!observedEventGap && lastSeq >= targetSeq && failedSeq === null) return { kind: "ok" };
        if (observedEventGap !== null && failedSeq === null && lastSeq >= observedEventGap.committedSeq) {
          const extra = observedEventGap.reason ? `: ${observedEventGap.reason}` : "";
          return {
            kind: "gap",
            reason: `Run host #${runId} exited with an unrecoverable event gap (applied seq ${lastSeq}, committed ${observedEventGap.committedSeq}, exit.lastSeq ${observedEventGap.exitLastSeq}${extra}).`,
          };
        }
        return { kind: "retry" };
      };

      const fetchAndFinishExited = async (expectedLastSeq?: number): Promise<"done" | "retry"> => {
        if (settled) return "done";
        let exRes: { status: number; body: RunHostExitRecord };
        try {
          exRes = await engine.request<RunHostExitRecord>("GET", `/v1/supervise/runs/${runId}/exit`, null, 5_000);
        } catch {
          return "retry";
        }
        if (settled) return "done";
        if (exRes.status === 400 || exRes.status === 403 || exRes.status === 409) {
          fail(Error(`Run host #${runId} exit record was rejected by the engine (status ${exRes.status}).`));
          return "done";
        }
        if (exRes.status !== 200) {
          return "retry";
        }
        if (!exitMatchesHostRecord(exRes.body, record)) {
          fail(Error(`Run host #${runId} exit record failed host identity verification (expected pid ${record.pid}).`));
          return "done";
        }
        const targetSeq = Math.max(expectedLastSeq ?? 0, exRes.body.lastSeq);
        const caughtUp = await replayUpTo(targetSeq);
        if (settled) return "done";
        if (caughtUp.kind === "gap") {
          await flushAck();
          fail(Error(caughtUp.reason));
          return "done";
        }
        if (caughtUp.kind !== "ok") return "retry";
        await flushAck();
        if (settled) return "done";
        if (lastSeq !== exRes.body.lastSeq) {
          fail(Error("Applied event sequence exceeds the bound exit sequence"));
          return "done";
        }
        try { callbacks.sealExit?.(lastSeq); } catch { return "retry"; }
        finish({ kind: "exited", exit: exRes.body, lastSeq });
        return "done";
      };

      const finishCrashed = async (reason: string, expectedLastSeq?: number): Promise<"done" | "retry"> => {
        if (settled) return "done";
        if (expectedLastSeq !== undefined && (lastSeq < expectedLastSeq || failedSeq !== null)) {
          const caughtUp = await replayUpTo(expectedLastSeq);
          if (settled) return "done";
          if (caughtUp.kind === "gap") {
            await flushAck();
            fail(Error(caughtUp.reason));
            return "done";
          }
          if (caughtUp.kind !== "ok") return "retry";
        }
        if (!verifyHostProcessGone(record.pid, record.started)) {
          await flushAck();
          fail(Error(`Run host #${runId} (pid ${record.pid}) reported crashed, but host exit is not confirmed.`));
          return "done";
        }
        try { callbacks.sealCrash?.(lastSeq); }
        catch (error) { fail(Error(`Run #${runId} crashed and its custody remains held: ${String(error)}`)); return "done"; }
        await flushAck();
        finish({ kind: "crashed", reason, lastSeq });
        return "done";
      };

      // A push and replay can report the same terminal commit while its verification
      // or final acknowledgement is outstanding. Only one of them may seal custody.
      let closing: Promise<void> | null = null;
      const closeOnce = (work: () => Promise<"done" | "retry">): Promise<void> => {
        closing ??= work().then(result => {
          if (result === "retry") scheduleRetry();
        }).catch(scheduleRetry).finally(() => { closing = null; });
        return closing;
      };

      const handlePush = (ev: RolePushEvent) => {
        if (settled) return;
        if (ev.event === "dispatch.ready" && isObj(ev.payload) && ev.payload["reason"] === "restart") {
          retryFailures = 0;
          stopFailures = 0;
          nextStopAttemptAt = 0;
          if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null; }
          if (stopRetryTimer !== null) { clearTimeout(stopRetryTimer); stopRetryTimer = null; }
          triggerSync();
          return;
        }
        if (!ev.event.startsWith("run_host.") || !isObj(ev.payload)) return;
        if (ev.payload["runId"] !== runId) return;
        const key = ev.payload["launchKey"];
        if (key !== undefined && key !== expectedLaunchKey) return;
        if (!ready) {
          // Only a bound push with a known starting cursor can overtake the initial replay.
          // Older engines and adoption without a local cursor still need that response.
          if (!cursorResumed || key !== expectedLaunchKey ||
              (ev.event !== "run_host.event" && ev.event !== "run_host.exited" && ev.event !== "run_host.crashed")) {
            syncQueued = true;
            return;
          }
          if (!launchRegistered) {
            // Registration itself reconciles the journal. Keep a bounded prefix until it
            // confirms the binding, leaving overflow for the normal durable replay.
            if (bufferBytesLeft > 0) {
              bufferBytesLeft -= Buffer.byteLength(JSON.stringify(ev));
              if (bufferBytesLeft >= 0) awaitingRegistration.push(ev);
            }
            return;
          }
        }
        if (ev.event === "run_host.event") {
          if (callbacks.applyEvent && key !== expectedLaunchKey) { triggerSync(); return; }
          try {
            const delivered = deliverRawEvent(ev.payload["event"]);
            if (delivered === "applied") checkControls();
            else if (typeof delivered === "object" && delivered.kind === "gap") triggerSync();
          } catch {
            scheduleRetry();
          }
          return;
        }
        if (ev.event === "run_host.exited") {
          const gapFromPush = parseEventGap(ev.payload["eventGap"]);
          if (gapFromPush !== null) observedEventGap = gapFromPush;
          const topSeq = typeof ev.payload["lastSeq"] === "number" ? ev.payload["lastSeq"] : 0;
          const exitSeq = isObj(ev.payload["exit"]) && typeof ev.payload["exit"]["lastSeq"] === "number" ? ev.payload["exit"]["lastSeq"] : 0;
          const expectedLast = Math.max(topSeq, exitSeq);
          void closeOnce(() => fetchAndFinishExited(expectedLast));
          return;
        }
        if (ev.event === "run_host.crashed") {
          const reason = typeof ev.payload["reason"] === "string"
            ? ev.payload["reason"]
            : `Run host process ${record.pid} exited without writing an exit record.`;
          const expectedLast = typeof ev.payload["lastSeq"] === "number" ? ev.payload["lastSeq"] : undefined;
          void closeOnce(() => finishCrashed(reason, expectedLast));
          return;
        }
        if (ev.event === "run_host.unsupported_version") {
          const detail = typeof ev.payload["message"] === "string"
            ? ev.payload["message"]
            : "Unsupported run-host protocol version.";
          void flushAck().finally(() => fail(Error(detail)));
          return;
        }
        if (ev.event === "run_host.handed_off") {
          if (callbacks.applyEvent && key !== expectedLaunchKey) { triggerSync(); return; }
          finish({ kind: "handed-off", lastSeq });
        }
      };

      const syncOnce = async (): Promise<void> => {
        if (settled) return;
        if (!launchRegistered) {
          let reg: { ok: boolean; status: number; error?: string };
          try {
            reg = await registerRunHostLaunch(engine, runId, {
              phase: "host-launch-started",
              hostDirName: basename(record.hostDir),
              specDigest: record.specDigest,
              pid: record.pid,
              started: record.started,
            });
          } catch {
            if (!settled) scheduleRetry();
            return;
          }
          if (settled) return;
          if (!reg.ok && reg.status !== 200) {
            if (reg.status === 400 || reg.status === 403 || reg.status === 409) {
              fail(Error(`Could not register durable launch for run #${runId}: ${reg.error ?? `status ${reg.status}`}`));
              return;
            }
            scheduleRetry();
            return;
          }
          launchRegistered = true;
          for (const ev of awaitingRegistration) handlePush(ev);
          awaitingRegistration.length = 0;
          if (settled) return;
        }

        if (!ready) {
          checkControls();
          if (settled) return;
        }
        let evRes: { status: number; body: EngineEventsResponse };
        try {
          evRes = await engine.request<EngineEventsResponse>(
            "GET",
            `/v1/supervise/runs/${runId}/events?afterSeq=${lastSeq}`,
            null,
            10_000,
          );
        } catch {
          if (!settled) scheduleRetry();
          return;
        }
        if (settled) return;
        if (evRes.status !== 200 || !isObj(evRes.body)) {
          scheduleRetry();
          return;
        }
        if (!cursorResumed) {
          cursorResumed = true;
          const durableApplied = typeof evRes.body.appliedSeq === "number"
            ? evRes.body.appliedSeq
            : (typeof evRes.body.summary?.appliedSeq === "number" ? evRes.body.summary.appliedSeq : 0);
          if (Number.isSafeInteger(durableApplied) && durableApplied > lastSeq) {
            lastSeq = durableApplied;
            ackedSeq = Math.max(ackedSeq, durableApplied);
            pendingAckSeq = Math.max(pendingAckSeq, durableApplied);
          }
        }
        const gapFromSync = parseEventGap(evRes.body.summary?.eventGap);
        if (gapFromSync !== null) observedEventGap = gapFromSync;
        if (Array.isArray(evRes.body.events)) {
          for (const row of sortEventRows(evRes.body.events)) {
            let delivered: ReturnType<typeof deliverRawEvent>;
            try {
              delivered = deliverRawEvent(row.event);
            } catch {
              scheduleRetry();
              return;
            }
            if (typeof delivered === "object" && delivered.kind === "gap") {
              await flushAck();
              fail(Error(`Run host #${runId} event stream has a sequence gap (expected seq ${delivered.expected}, got seq ${delivered.got}).`));
              return;
            }
          }
        }
        retryFailures = 0;
        lastSyncedAt = Date.now();
        if (!ready) {
          ready = true;

          if (settled) return;
        }
        const summary = evRes.body.summary;
        if (summary !== null && summary !== undefined) {
          if (summary.status === "exited") {
            const expectedLast = Math.max(summary.lastSeq, summary.exit?.lastSeq ?? 0);
            await closeOnce(() => fetchAndFinishExited(expectedLast));
            return;
          }
          if (summary.status === "crashed") {
            const reason = summary.detail ?? `Run host process ${record.pid} exited without writing an exit record.`;
            await closeOnce(() => finishCrashed(reason, summary.lastSeq));
            return;
          }
          if (summary.status === "handed-off") {
            const summaryMatches = (summary.pid === undefined || summary.pid === record.pid)
              && (summary.started === undefined || summary.started === record.started)
              && (summary.specDigest === undefined || summary.specDigest === record.specDigest);
            if (summaryMatches) {
              finish({ kind: "handed-off", lastSeq });
              return;
            }
          }
          if (summary.status === "unsupported-version") {
            await flushAck();
            fail(Error(summary.detail ?? "Unsupported run-host protocol version."));
            return;
          }
        }
        checkControls();
      };

      const triggerSync = () => {
        if (settled) return;
        if (syncRunning) {
          syncQueued = true;
          return;
        }
        syncRunning = true;
        void (async () => {
          try {
            do {
              syncQueued = false;
              await syncOnce();
            } while (syncQueued && !settled);
          } finally {
            syncRunning = false;
          }
        })();
      };

      // Subscribe BEFORE registering launch or replaying so no live event or restart notification is ever lost.
      offEvent = engine.onEvent(handlePush);

      const backstopSyncMs = Math.max(1_000, pollMs * 4);
      controlTimer = setInterval(() => {
        checkControls();
        if (!settled && !syncRunning && retryTimer === null && lastSyncedAt > 0 && Date.now() - lastSyncedAt >= backstopSyncMs) {
          triggerSync();
        }
      }, pollMs);
      controlTimer.unref?.();

      triggerSync();
    });
  } finally {
    if (ownedEngine !== null) {
      await ownedEngine.stop();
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
    ...(exit.containment === undefined ? {} : { containment: exit.containment }),
    ...(exit.transientSpawnFailure ? { transientSpawnFailure: true } : {}),
  };
}

// ---- legacy (pre-engine) run-host tailing (zero cross-supervisor transfer) --

export type LegacyTailHandoffInfo = {
  runId: number;
  launch: string;
  leaseId: string;
  lastSeq: number;
};

export type LegacyTailRunHostOutcome = SuperviseRunHostOutcome | { kind: "yielded"; lastSeq: number };

export type LegacyTailRunHostCallbacks = {
  appliedThrough?: () => number;
  applyLegacyEvent?: (event: RunHostEvent, apply: () => void) => void;
  onEvent?: (event: RunHostEvent) => void;
  onSessionId?: (sessionId: string) => void;
  onStreamEvent?: (event: Record<string, unknown>) => void;
  onDescendant?: (pid: number, group: boolean) => void;
  onDescendantExit?: (pid: number, group: boolean) => void;
  onAgentSpawn?: (pid: number, group: boolean) => void;
  onContainer?: (info: { backend: string; id: string; identity: string | null }) => void;
  onContainerEmpty?: (info?: { backend: string; id: string; identity: string | null }) => void;
  onUnknown?: () => void;
  shouldHandoff?: () => boolean;
  /** Required before detaching on `shouldHandoff`: must confirm custody handoff / successor acceptance for this exact launch. */
  confirmHandoff?: (info: LegacyTailHandoffInfo) => boolean | Promise<boolean>;
  /** Optional yield predicate (e.g. gated adoption yielding into settlement once activation clears). */
  shouldYield?: () => boolean;
  shouldStopRun?: () => string | null;
  /** Monotonic deadline for hard shutdown. Expiry leaves custody open for adoption. */
  shutdownDeadline?: () => number | undefined;
  probe?: ProcessProbe;
  pollMs?: number;
  deadlineMs?: number;
  signal?: AbortSignal;
};

function legacyExitMatchesHostRecord(exit: unknown, record: RunHostRecord): exit is RunHostExitRecord {
  if (!isObj(exit)) return false;
  return exit["v"] === RUN_HOST_PROTOCOL_VERSION
    && exit["runId"] === record.runId
    && exit["specDigest"] === record.specDigest
    && exit["hostPid"] === record.pid
    && (exit["hostStarted"] === record.started || exit["hostStarted"] === null)
    && typeof exit["code"] === "number"
    && typeof exit["lastSeq"] === "number"
    && Number.isSafeInteger(exit["lastSeq"])
    && exit["lastSeq"] >= 0;
}

function readLegacyRunHostEvents(
  eventsPath: string,
  afterSeq: number,
  byteOffset: number,
): { events: RunHostEvent[]; nextByteOffset: number; lastSeq: number } {
  let offset = Math.max(0, byteOffset);
  if (!existsSync(eventsPath)) return { events: [], nextByteOffset: offset, lastSeq: afterSeq };
  let fd: number | null = null;
  try {
    const link = lstatSync(eventsPath);
    if (!link.isFile() || link.isSymbolicLink()) return { events: [], nextByteOffset: offset, lastSeq: afterSeq };
    if (offset > link.size) offset = 0;
    const toRead = link.size - offset;
    if (toRead <= 0) return { events: [], nextByteOffset: offset, lastSeq: afterSeq };
    fd = openSync(eventsPath, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
    const buf = Buffer.alloc(toRead);
    let read = 0;
    while (read < toRead) {
      const n = readSync(fd, buf, read, toRead - read, offset + read);
      if (n === 0) break;
      read += n;
    }
    const text = buf.subarray(0, read).toString("utf8");
    const lastNewline = text.lastIndexOf("\n");
    if (lastNewline < 0) return { events: [], nextByteOffset: offset, lastSeq: afterSeq };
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
    return { events, nextByteOffset: offset + consumedBytes, lastSeq };
  } catch {
    return { events: [], nextByteOffset: offset, lastSeq: afterSeq };
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function dispatchLegacyHostEvent(ev: RunHostEvent, callbacks: LegacyTailRunHostCallbacks): void {
  callbacks.onEvent?.(ev);
  if (ev.kind === "agent-spawned") callbacks.onAgentSpawn?.(ev.pid, ev.group);
  else if (ev.kind === "descendant") callbacks.onDescendant?.(ev.pid, ev.group);
  else if (ev.kind === "descendant-exit") callbacks.onDescendantExit?.(ev.pid, ev.group);
  else if (ev.kind === "session") callbacks.onSessionId?.(ev.sessionId);
  else if (ev.kind === "stream-event") callbacks.onStreamEvent?.(ev.event);
  else if (ev.kind === "container") callbacks.onContainer?.({ backend: ev.backend, id: ev.id, identity: ev.identity });
  else if (ev.kind === "container-empty") {
    const info = typeof ev.backend === "string" && ev.backend !== "" && typeof ev.id === "string" && ev.id !== ""
      ? { backend: ev.backend, id: ev.id, identity: typeof ev.identity === "string" ? ev.identity : null }
      : undefined;
    callbacks.onContainerEmpty?.(info);
  } else if (ev.kind === "unknown-process") callbacks.onUnknown?.();
}

/** Drain unseen events (`seq > cursor`) from a pre-engine legacy host without replaying already-applied history. */
export function drainLegacyRunHostEvents(
  record: RunHostRecord,
  callbacks: LegacyTailRunHostCallbacks,
  afterSeq = Math.max(record.lastSeq, callbacks.appliedThrough?.() ?? 0),
): number {
  const read = readLegacyRunHostEvents(runHostEventsPath(record.hostDir), afterSeq, 0);
  let lastSeq = afterSeq;
  for (const ev of read.events) {
    const apply = () => dispatchLegacyHostEvent(ev, callbacks);
    if (callbacks.applyLegacyEvent) callbacks.applyLegacyEvent(ev, apply);
    else apply();
    lastSeq = ev.seq;
  }
  return lastSeq;
}

/**
 * Supervise a pre-engine legacy run host (launched before Slice 2, without `run_launch:<id>`) directly on the
 * legacy path until it exits, crashes, yields to settlement, or hands off after explicit custody confirmation.
 * Never registers the launch with the Rust engine, never replays pre-update history from seq 1, and never detaches
 * on `shouldHandoff` alone without `confirmHandoff` confirming custody for this exact launch.
 */
export async function tailLegacyRunHost(
  stateDir: string,
  record: RunHostRecord,
  callbacks: LegacyTailRunHostCallbacks & { shouldYield: () => boolean },
): Promise<LegacyTailRunHostOutcome>;
export async function tailLegacyRunHost(
  stateDir: string,
  record: RunHostRecord,
  callbacks?: Omit<LegacyTailRunHostCallbacks, "shouldYield">,
): Promise<SuperviseRunHostOutcome>;
export async function tailLegacyRunHost(
  stateDir: string,
  record: RunHostRecord,
  callbacks: LegacyTailRunHostCallbacks = {},
): Promise<LegacyTailRunHostOutcome> {
  const eventsPath = runHostEventsPath(record.hostDir);
  const pollMs = Math.max(25, callbacks.pollMs ?? 100);
  const probe = callbacks.probe ?? realProcessProbe;
  const deadlineAt = callbacks.deadlineMs !== undefined && Number.isFinite(callbacks.deadlineMs)
    ? Date.now() + Math.max(0, callbacks.deadlineMs)
    : null;
  const signal = callbacks.signal;
  const launch = hostIdentityKey(record);
  let lastSeq = Math.max(record.lastSeq, callbacks.appliedThrough?.() ?? 0);
  let byteOffset = 0;
  let stopSent = false;

  const drain = () => {
    const read = readLegacyRunHostEvents(eventsPath, lastSeq, byteOffset);
    byteOffset = read.nextByteOffset;
    for (const ev of read.events) {
      const apply = () => dispatchLegacyHostEvent(ev, callbacks);
      if (callbacks.applyLegacyEvent) callbacks.applyLegacyEvent(ev, apply);
      else apply();
      lastSeq = ev.seq;
    }
  };

  for (;;) {
    drain();
    const exit = readRunHostExit(record.hostDir);
    if (legacyExitMatchesHostRecord(exit, record)) {
      drain();
      return { kind: "exited", exit, lastSeq };
    }
    if (performance.now() >= (callbacks.shutdownDeadline?.() ?? Infinity)) return { kind: "handed-off", lastSeq };
    if (callbacks.shouldHandoff?.() === true) {
      drain();
      const exitBeforeHandoff = readRunHostExit(record.hostDir);
      if (legacyExitMatchesHostRecord(exitBeforeHandoff, record)) {
        return { kind: "exited", exit: exitBeforeHandoff, lastSeq };
      }
      let confirmed = false;
      if (callbacks.confirmHandoff !== undefined) {
        try {
          confirmed = (await callbacks.confirmHandoff({
            runId: record.runId,
            launch,
            leaseId: record.leaseId,
            lastSeq,
          })) === true;
        } catch {
          confirmed = false;
        }
      }
      if (confirmed) {
        return { kind: "handed-off", lastSeq };
      }
    }
    if (!stopSent) {
      const stopReason = callbacks.shouldStopRun?.() ?? null;
      if (stopReason !== null && writeRunHostStopBound(stateDir, record, stopReason, "safe-point")) {
        stopSent = true;
      }
    }
    if (processGone({ pid: record.pid, started: record.started }, probe)) {
      drain();
      const exitAfter = readRunHostExit(record.hostDir);
      if (legacyExitMatchesHostRecord(exitAfter, record)) {
        return { kind: "exited", exit: exitAfter, lastSeq };
      }
      return {
        kind: "crashed",
        reason: `Run host process ${record.pid} exited without writing an exit record.`,
        lastSeq,
      };
    }
    if (callbacks.shouldYield?.() === true) {
      drain();
      return { kind: "yielded", lastSeq };
    }
    if (signal?.aborted) {
      throw Error(`Aborted tailing legacy run host #${record.runId} (pid ${record.pid}) at seq ${lastSeq}.`);
    }
    if (deadlineAt !== null && Date.now() >= deadlineAt) {
      throw Error(`Timed out tailing legacy run host #${record.runId} (pid ${record.pid}) after ${callbacks.deadlineMs}ms at seq ${lastSeq}.`);
    }
    await new Promise<void>(resolveWait => {
      if (signal === undefined) {
        const t = setTimeout(resolveWait, pollMs);
        t.unref?.();
        return;
      }
      if (signal.aborted) { resolveWait(); return; }
      const onAbort = () => { clearTimeout(t); resolveWait(); };
      const t = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolveWait(); }, pollMs);
      t.unref?.();
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}

// ---- the detached host process itself (`toolroll internal run-host`) -------

function waitForStartGate(): Promise<{ start: string; claudePipe: boolean } | null> {
  return new Promise(done => {
    let data = "";
    const finish = () => {
      process.stdin.removeAllListeners();
      process.stdin.pause();
      try {
        const gate: unknown = JSON.parse(data);
        done(isObj(gate) && typeof gate.start === "string" && gate.start ? { start: gate.start, claudePipe: gate.claudePipe === true } : null);
      } catch { done(null); }
    };
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      data += chunk;
      if (data.includes("\n") || data.length > 1024) finish();
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", () => done(null));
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
export async function runHostProcess(
  specPath: string,
  options: {
    gated?: boolean;
    requireGuard?: true;
    fsyncFd?: (fd: number) => void;
    writeExitFile?: (path: string, record: RunHostExitRecord) => void;
  } = {},
): Promise<number> {
  const gate = options.gated ? await waitForStartGate() : null;
  const piped = gate?.claudePipe ? await readClaudePipe(3) : null;
  if (gate?.claudePipe && (!piped || process.platform !== "darwin")) return 125;
  const hostStarted = options.gated ? gate?.start ?? null : processStart(process.pid);
  if (options.gated && !hostStarted) return 125;
  const doFsync = options.fsyncFd ?? fsyncSync;
  const doWriteExit = options.writeExitFile ?? writeAtomicPrivateJson;

  const read = readRunHostSpec(specPath);
  if (!read.ok) {
    writeSync(2, `${read.message}\n`);
    return read.reason === "unsupported-version" ? 65 : 1;
  }
  const { spec, digest: specDigest } = read;
  const guard = spec.fenceGrants?.guard;
  if (process.platform !== "win32" && (options.gated || options.requireGuard) && (!guard || spec.confinement !== "required" || !spec.fence?.length ||
      typeof guard.databaseFile !== "string" || dirname(spec.hostDir) !== runHostsRoot(dirname(guard.databaseFile)))) {
    writeSync(2, GUARD_REFUSAL + "\n");
    return 126;
  }
  ensurePrivateDir(spec.hostDir);

  // Move secrets out of the host's process.env immediately so they reach only the agent.
  const secrets: Record<string, string> = {};
  for (const name of spec.secretEnv) {
    const val = process.env[name];
    delete process.env[name];
    if (val !== undefined && val !== "") secrets[name] = val;
  }
  if (piped) {
    if (!spec.secretEnv.includes("CLAUDE_CODE_OAUTH_TOKEN")) return 125;
    secrets["CLAUDE_CODE_OAUTH_TOKEN"] = piped;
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
  let seq = 0;
  let eventsNeedsFsync = false;

  const flushEventsFsync = (): void => {
    if (!eventsNeedsFsync) return;
    const fd = openSync(eventsPath, constants.O_WRONLY, 0o600);
    try {
      doFsync(fd);
      eventsNeedsFsync = false;
    } finally {
      closeSync(fd);
    }
  };

  const emit = (body: RunHostEventBody): void => {
    const event = { v: RUN_HOST_PROTOCOL_VERSION, seq: seq + 1, at: new Date().toISOString(), ...body };
    const buf = Buffer.from(`${JSON.stringify(event)}\n`, "utf8");
    const fd = openSync(eventsPath, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, 0o600);
    try {
      let written = 0;
      while (written < buf.length) {
        const n = writeSync(fd, buf, written, buf.length - written);
        if (n <= 0) throw Error("Short write appending run-host event");
        written += n;
      }
      // Once the complete newline-terminated line is appended, advance `seq` immediately so a
      // subsequent fsync retry never emits a conflicting event at the same sequence number.
      seq = event.seq;
      try {
        doFsync(fd);
        eventsNeedsFsync = false;
      } catch (fsyncErr) {
        eventsNeedsFsync = true;
        throw fsyncErr;
      }
    } finally {
      closeSync(fd);
    }
  };

  emit({ kind: "host-started", hostPid: process.pid, hostStarted });

  let stopped = false;
  let stopEmitted = false;
  let exitEmitted = false;
  let pendingSpawnReservations = 0;
  let pendingExitRecord: RunHostExitRecord | null = null;
  let agentPid: number | null = null;
  let lastSessionId: string | null = null;
  let stopTimer: ReturnType<typeof setInterval> | null = null;
  let liveInput: LiveInput | null = null;
  let liveInputTimer: ReturnType<typeof setInterval> | null = null;
  let liveInputOffset = 0;

  const triggerStop = (reason: string) => {
    stopped = true;
    if (!stopEmitted) {
      const seqBefore = seq;
      try {
        emit({ kind: "stop-received", reason });
        stopEmitted = true;
      } catch {
        // If the append wrote the line before fsync failed, mark stopEmitted true and retry only fsync.
        if (seq > seqBefore) stopEmitted = true;
      }
    } else if (eventsNeedsFsync) {
      try { flushEventsFsync(); } catch { /* retry on next poll */ }
    }
    terminateOwnedProcesses(spec.owner);
  };

  const checkStopFile = () => {
    if (stopped && stopEmitted) {
      if (eventsNeedsFsync) {
        try { flushEventsFsync(); } catch { /* retry on next poll */ }
      }
      return;
    }
    if (!existsSync(stopPath)) return;
    const bytes = readPrivateFileStrict(stopPath, MAX_SPEC_BYTES);
    if (!bytes) return;
    try {
      const stop: unknown = JSON.parse(bytes.toString("utf8"));
      if (isObj(stop) && stop.v === 1 && (stop.mode === "safe-point" || stop.mode === "hard")
          && typeof stop.reason === "string" && stop.reason) triggerStop(stop.reason);
    } catch { /* A partial or invalid request carries no stop authority. */ }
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
    const counts = null;

    // The task keeps this launch's Codex and Pi sessions (a repair resumes them), and a renewed Pi sign-in goes back to
    // the person's file: only once the agent's whole process group is proven gone, so nothing of it can still rewrite
    // the folder while it is copied out (as invoke.ts does for a run without a host). Works across a worker handoff:
    // the host, not the worker, owns these folders.
    if (!agentGroupGone(agentPid)) return counts;
    {
      if (spec.codexSessions != null) keepHostSessions(spec.codexSessions);
      if (spec.piRenewal != null) {
        if (piCopied !== null) {
          try { carryBackPiRenewal(spec.piRenewal.provider, piCopied, spec.piRenewal.dir, spec.piRenewal.personHome); } catch { /* best effort */ }
        }
      }
      if (spec.piSessions != null) keepHostSessions(spec.piSessions, PI_SESSION_NAME);
      if (spec.geminiHome) keepGeminiChat(spec.geminiHome);
    }
    // Remove host-owned temp folders (isolatedDb, tools privateDir, codexHome, piHome).
    for (const owned of spec.ownedPaths ?? []) {
      try { rmSync(owned, { recursive: true, force: true }); } catch { /* best effort */ }
    }
    if (spec.geminiHome?.marker && !existsSync(spec.geminiHome.dir)) {
      try { rmSync(spec.geminiHome.marker, { force: true }); } catch { /* retried on startup */ }
    }
    return counts;
  };

  const publishExitRecord = async (recordToWrite: RunHostExitRecord): Promise<void> => {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        flushEventsFsync();
        doWriteExit(runHostExitPath(spec.hostDir), recordToWrite);
        return;
      } catch (pubErr) {
        lastErr = pubErr;
        if (attempt < 2) await new Promise(r => setTimeout(r, 25 * (attempt + 1)));
      }
    }
    throw lastErr;
  };

  const emitSpawnFailedOnce = (): boolean => {
    if (pendingSpawnReservations <= 0) return true;
    const seqBefore = seq;
    try {
      emit({ kind: "spawn-failed" });
      pendingSpawnReservations -= 1;
      return true;
    } catch {
      if (seq > seqBefore) {
        // Line was appended before fsync failed: count it resolved and let flushEventsFsync retry durability.
        pendingSpawnReservations -= 1;
        return true;
      }
      return false;
    }
  };

  const resolvePendingSpawnReservations = (): boolean => {
    while (pendingSpawnReservations > 0) {
      if (!emitSpawnFailedOnce()) return false;
    }
    return true;
  };

  try {
    const childEnv: Record<string, string> = withoutLeadTokenEnv({ ...spec.env, ...secrets }) as Record<string, string>;
    const fenceGrants: FenceGrants | undefined = spec.fenceGrants === undefined ? undefined : structuredClone(spec.fenceGrants);

    if (spec.transport === "claude-stream-jsonl" && spec.liveBrief !== undefined) {
      liveInput = new LiveInput({
        ...(spec.liveMaxTurns === undefined ? {} : { maxTurns: spec.liveMaxTurns }),
        ...(spec.timeoutMs === undefined ? {} : { hardDeadlineMs: spec.timeoutMs }),
        liveBudget: {
          startedAtMs: Date.now(),
          ...(spec.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: spec.idleTimeoutMs }),
        },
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
          ...(spec.acp.budget === undefined ? {} : { budget: spec.acp.budget }),
        },
      }),
      beforeSpawn: () => {
        checkStopFile();
        if (stopped) return false;
        // Durably reserve the child witness BEFORE OS spawn() so a host crash between spawn() and
        // onSpawn() (e.g. on macOS without native cgroup containment) holds custody instead of retiring.
        const seqBefore = seq;
        try {
          emit({ kind: "spawn-reserved", group: spec.processGroup ?? true });
          pendingSpawnReservations += 1;
        } catch (err) {
          // If `spawn-reserved` was already appended before fsync failed, no child will start:
          // record the pending reservation and resolve it with `spawn-failed` before failing out.
          if (seq > seqBefore) {
            pendingSpawnReservations += 1;
            emitSpawnFailedOnce();
          }
          throw err;
        }
        return true;
      },
      onSpawn: pid => {
        if (pendingSpawnReservations > 0) pendingSpawnReservations -= 1;
        agentPid = pid;
        emit({ kind: "agent-spawned", pid, group: spec.processGroup ?? true });
        if (stopped) {
          terminateOwnedProcesses(spec.owner);
        }
      },
      onSpawnFailed: () => {
        if (pendingSpawnReservations > 0) {
          const seqBefore = seq;
          try {
            emit({ kind: "spawn-failed" });
            pendingSpawnReservations -= 1;
          } catch (err) {
            if (seq > seqBefore) pendingSpawnReservations -= 1;
            throw err;
          }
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
      onContainerEmpty: info => {
        if (info) emit({ kind: "container-empty", backend: info.backend, id: info.id, identity: info.identity ?? null });
        else emit({ kind: "container-empty" });
      },
      onUnknown: () => {
        emit({ kind: "unknown-process" });
      },
    };

    checkStopFile();
    const result: ExecResult = stopped
      ? { code: 143, stdout: "", stderr: "", timedOut: false, notFound: false }
      : await transportFn(spec.file, spec.args, runOpts);
    if (!resolvePendingSpawnReservations()) {
      throw Error("Failed to record spawn-failed for unspawned reservation");
    }
    if (result.stdout) emit({ kind: "stdout", data: result.stdout });
    if (result.stderr) emit({ kind: "stderr", data: result.stderr });
    const egressCounts = await cleanupOwned();
    const seqBeforeExit = seq;
    try {
      emit({
        kind: "exited",
        code: result.code,
        timedOut: result.timedOut,
        notFound: result.notFound,
        stopped,
        stoppedByPlane: result.stoppedByPlane === true,
      });
      exitEmitted = true;
    } catch (exitEmitErr) {
      if (seq > seqBeforeExit) {
        // The `exited` line was already appended; only fsync failed. Preserve the real result and
        // let `publishExitRecord` retry `flushEventsFsync()` before publishing `exit.json`.
        exitEmitted = true;
      } else {
        throw exitEmitErr;
      }
    }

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
      ...(result.containment === undefined ? {} : { containment: result.containment }),
      ...(result.transientSpawnFailure ? { transientSpawnFailure: true } : {}),
      stdout: result.stdout,
      stderr: result.stderr,
      sessionId: lastSessionId,
      lastSeq: seq,
      egressCounts,
      finishedAt: new Date().toISOString(),
      error: null,
    };
    pendingExitRecord = exitRecord;
    await publishExitRecord(exitRecord);
    return result.code;
  } catch (error) {
    // Once the real terminal event and exit record have been formed, NEVER replace them with a
    // synthetic code=1/empty-stdout exit file: retry publishing the original exit record instead.
    if (pendingExitRecord !== null) {
      try {
        await publishExitRecord(pendingExitRecord);
        return pendingExitRecord.code;
      } catch {
        return 1;
      }
    }
    const message = error instanceof Error ? error.message : String(error);
    const egressCounts = await cleanupOwned();
    const reservationsResolved = resolvePendingSpawnReservations();
    if (reservationsResolved && !exitEmitted) {
      const seqBeforeCatchExit = seq;
      try {
        emit({ kind: "exited", code: 1, timedOut: false, notFound: false, stopped, stoppedByPlane: false });
        exitEmitted = true;
      } catch {
        if (seq > seqBeforeCatchExit) exitEmitted = true;
      }
    }
    if (reservationsResolved && exitEmitted) {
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
      try {
        await publishExitRecord(exitRecord);
      } catch { /* ignore */ }
    }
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
  return runHostProcess(spec, { gated, requireGuard: true });
}
