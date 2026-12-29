/**
 * Running external commands.
 *
 * Two rules define this module. Arguments are passed as an array and never
 * through a shell, so a directory named `; rm -rf ~` is a string and not a
 * command. And nothing here rejects: a failed command is a value. Discovery
 * walks repos it has never seen, and one broken repo must not end the scan.
 */

import { ACP_LINE_CAP, createAcpConversation, type AcpMcpOffer } from "./acp-client.js";
import { formatLiveBudgetStatus, type AgentBudgetClock } from "./agent-limits.js";
import type { EffortLevel } from "./contracts/provider.js";
import { APPROVE_AGAIN } from "./launch-access.js";
import { personEnv } from "./program-folders.js";
import { guardCommand, GUARD_REFUSAL, NEVER_STARTED_REASON, saysNeverStarted, agentNamed as agentOf, ownCommand, type GuardPaths, type OwnProgram } from "./toolroll-guard.js";
import { linuxFenceAvailable, macosFenceAvailable, sandboxedSpawn, type FenceGrants } from "./agent-fence.js";
import { isLeadTokenEnvName, withoutLeadTokenEnv } from "./names.js";
import { execFile, execFileSync, spawn } from "node:child_process";
import { Transform, type Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { drainPipesAfterExit, PIPES_HELD_NOTE } from "./pipes-after-exit.js";
import { closeSync, constants as fsConstants, fstatSync, openSync, readlinkSync, readSync, realpathSync } from "node:fs";
import { QUIET_LOOKS, QUIET_CEILING_MS, QUIET_SAMPLE_MS, sampleCpu, usedProcessor, type CpuSample } from "./quiet-check.js";
import { observeProcessTree, stopProcessTree, type ProcessTreeObserver } from "./process-tree.js";
import { jsonlDiscriminants } from "./jsonl-discriminants.js";
import { createContainer, currentContainment, type AttachOutcome, type Container, type ContainmentBackendId } from "./containment.js";
import type { Store } from "./store.js";
import { baseStoreOf } from "./sqlite-telemetry.js";
import { claudeLimitsOf, noteLimits } from "./provider-limits.js";
import type { LiveInput } from "./live-input.js";
import { sleep as defaultSleep } from "./sleep.js";
import { primaryResultEvent, topLevelEvent } from "./stream-scope.js";

export type ExecResult = {
  /** Process exit code, or one of the synthetic codes below. */
  code: number;
  stdout: string;
  stderr: string;
  /** Killed for exceeding its timeout. */
  timedOut: boolean;
  /** Binary is not on PATH — distinct from "ran and failed", and worth saying so. */
  notFound: boolean;
  /** The OS still had no process slot or file descriptor after the bounded spawn retries. */
  transientSpawnFailure?: boolean;
  /**
   * The OS containment this spawn had (OS containment plan). Absent under
   * observed containment. `refused` = required containment could not be
   * established and the target NEVER ran. Otherwise the backend, the exact
   * OS object, and whether the OS proved it empty before this result was
   * returned — a transport exit alone never proves that.
   */
  containment?: ContainmentOutcome;
  /** The signal that ended the process, when one did (its `code` then reads 1, as it always has): kept apart so a
   * killed command is never mistaken for one that exited 1 on its own (release check 3261). Only the buffered
   * process-group transport says. */
  signal?: NodeJS.Signals | null;
  /** This process (the plane) ended it with its hard stop (terminateLiveProviders: a worker shutting down), not
   * anything the command or another process did. */
  stoppedByPlane?: boolean;
  /** Its output was closed PIPES_AFTER_EXIT_MS after it exited, because something it started still held it: output
   * written after that is missing (its stderr says so too). */
  heldOutput?: boolean;
};

export type ContainmentOutcome =
  | { refused: string }
  | { backend: ContainmentBackendId; id: string; empty: boolean };

/** Whether the command never ran at all: there is no such program, or what holds it couldn't start it. Its code then says
 * nothing about the command. */
export const neverRan = (result: ExecResult): boolean => result.notFound || result.containment !== undefined && "refused" in result.containment;

/** Shell convention for "could not be executed": the refusal before any target ran. */
export const CONTAINMENT_REFUSED_CODE = 126;

export type RunOptions = ProcessTreeObserver & {
  cwd?: string;
  /** The agent fence (agent-fence.ts): on macOS the spawned process tree runs
   * inside a sandbox that denies these paths. Applied here, at the one spawn
   * road, so an injected test runner still sees the provider's own argv. */
  fence?: readonly string[];
  /** What the fence gives back beside those paths (agent-fence.ts FenceGrants). */
  fenceGrants?: FenceGrants;
  guard?: GuardPaths;
  /** A program of the person's that Toolroll starts for itself (toolroll-guard.ts ownCommand). */
  own?: OwnProgram;
  /** `required`: this spawn runs code a build controls, so it runs inside the OS fence or not at all (never unwrapped
   * because no backend applies here). The caller passes the fence it must run in. */
  confinement?: "required";
  /** UTF-8 input for JSONL or buffered process-group transports; closed after delivery. */
  stdin?: string;
  /** `stdin` is offered, not owed (buffered process groups only): a command that ends without reading it ends on its own exit code. */
  stdinOptional?: true;
  /** Binary process-group streams. Apply backpressure and require delivery before reporting success. */
  pipes?: { stdin?: Readable; stdout?: Writable };
  /** One ACP conversation (runAcpSession only): the brief, the sealed model, and the agent the attestation names. */
  acp?: AcpRun;
  /** The conformance check's own admission (the gateway only; set by the check job and nothing else): this run is the
   * request's current step, admitted by the request instead of an attestation. */
  acpCheck?: {
    requestId: number;
    step: 1 | 2;
    /** Step 1: the plane's isolation probes — a canary file in the fenced state, and a canary value the launching
     * environment carries under a key every ACP launch sheds. */
    isolation?: { file: string; fileCanary: string; envValue: string };
  };
  /**
   * Absolute wall-clock ceiling. Keep this for bounded commands and repair
   * turns. Long-running provider sessions use idleTimeoutMs instead: useful
   * work should not be killed merely because it has been running a while.
   */
  timeoutMs?: number;
  /**
   * No-progress watchdog, re-armed whenever stdout or stderr produces bytes.
   * When this is supplied without timeoutMs there is deliberately no absolute
   * wall-clock ceiling.
   */
  idleTimeoutMs?: number;
  /** Ends a process-group run early, exactly as its timeout does: the whole group is killed and the result reads timed out. */
  signal?: AbortSignal;
  maxBuffer?: number;
  /**
   * Extra environment, merged over the process's own. A capability probe is a
   * question about an environment, and a test has to be able to construct the
   * environment the question is about.
   */
  env?: Record<string, string>;
  /**
   * Names removed from the child's environment after the merge. This exists
   * for exactly one class of variable: a secret the parent holds that the
   * child must never see — the Telegram bot token in an agent's process
   * would let the agent read and answer the operator's own decisions.
   */
  omitEnv?: readonly string[];
  /**
   * When set, the child's environment is EXACTLY these names, taken from
   * the parent where present, plus whatever `env` merges on top (audit
   * IV-5): the approved worktree setup sees an allowlist, never a clone
   * of the operator's shell with two names scrubbed.
   */
  envAllowlist?: readonly string[];
  /**
   * Run the child in its own process group and register it as a live
   * provider (M6.12). Set by the invocation gateway and nowhere else: an
   * agent harness spawns shells and tools of its own, and stopping "the
   * provider" must mean the whole tree — a kill that orphans the
   * grandchildren stops nothing. Timeout kills become group kills too.
   */
  processGroup?: boolean;
  /**
   * Who OWNS this child (v52, safe task stop): an opaque tag — the
   * invocation gateway and the builder's check/setup legs pass
   * `run:<id>` — under which the live child is registered, so an
   * operator's stop on one exact attempt can end THAT attempt's process
   * tree through the handle this process holds, and nothing else's. A
   * kill by tag reaches only children this process spawned and still
   * tracks: never a pid read back from durable state.
   */
  owner?: string;
  /** Rechecked at each actual spawn, including transient spawn retries. */
  beforeSpawn?: (names?: readonly string[]) => boolean;
  /**
   * Live stdout for a process-group run, chunk by chunk as it arrives (the
   * full buffer is still returned). A listener error never affects the run.
   */
  onStdout?: (chunk: string) => void;
  /** Deliver process-group stdout only to onStdout, without retaining a second copy. */
  streamStdout?: boolean;
  /** Live stderr for a process-group run, with the same observational rules. */
  onStderr?: (chunk: string) => void;
  /**
   * Called the moment the stream announces its session (codex:
   * thread.started), so a crash mid-turn cannot lose the id (M6.9 —
   * currently only the streaming transport can deliver this early).
   */
  onSessionId?: (id: string) => void;
  /**
   * Live input (live-input.ts): a Claude transport that declares `streamInput`
   * keeps stdin piped and open, hands it to this session, and shows it every
   * stdout event. The session sends the brief first and decides when stdin
   * closes; the run then ends with the process, and the LAST primary result
   * is the accounting envelope (one result per turn), with every main
   * result's usage and turns added up (cumulativeLiveResult).
   */
  liveInput?: LiveInput;
  /** Fires once the child exists, with its pid (the process-group id when
   * processGroup is set) — the slot ledger records it (v14 finding 26). */
  onSpawn?: (pid: number) => void;
  /** Fires instead of onSpawn when a spawn that beforeSpawn admitted made no
   * process at all (the OS call threw — ENOENT, EAGAIN — returned no pid, or
   * its OS object could not be made), so its reserved witness can be settled
   * as never started in the same step. Never fires once a child exists. */
  onSpawnFailed?: () => void;
  /** Fires before any target spawn, so a crash cannot lose its OS object. */
  onContainer?: (info: { backend: ContainmentBackendId; id: string; identity?: string }) => void;
  /** Fires once the OS proved this spawn's object empty (every member
   * gone, including detached helpers). Never fires on a transport exit
   * alone; a spawn whose object could not be proven empty reports
   * onUnknown instead and its custody stays unproven. */
  onContainerEmpty?: (info?: { backend: ContainmentBackendId; id: string; identity?: string }) => void;
  /**
   * Every parsed stream event, as it arrives (claude's streaming transport
   * only). Purely observational: exceptions are caught and counted, and
   * nothing about the run — retention, timeout, exit — changes because a
   * listener misbehaved. The live window renders these; nothing else may.
   */
  onStreamEvent?: (event: Record<string, unknown>) => void;
  /**
   * Fires ONCE, the moment the stream proves the prompt reached the agent
   * (arc 1 finding 11): the first top-level assistant event, or a
   * successful primary result when no assistant event preceded it. Error
   * results never fire it — a startup death is not a delivery. Latched
   * before invocation, so a throwing listener cannot make it fire twice.
   */
  onReceipt?: () => void;
};

/** Live provider children, for the deterministic stop. Registered only when `processGroup` was set. */
const liveProviders = new Set<import("node:child_process").ChildProcess>();
/** Children this process's own hard stop ended: their results say so (`stoppedByPlane`). */
const hardStopped = new WeakSet<import("node:child_process").ChildProcess>();

/** Live children by owner tag (v52): the exact-attempt stop's handle. A
 * child is registered here beside liveProviders when its options named an
 * owner, and dropped the moment it closes. */
const ownedChildren = new Map<string, Set<import("node:child_process").ChildProcess>>();

function registerOwned(owner: string | undefined, child: import("node:child_process").ChildProcess): void {
  if (owner === undefined) return;
  let set = ownedChildren.get(owner);
  if (set === undefined) {
    set = new Set();
    ownedChildren.set(owner, set);
  }
  set.add(child);
  child.once("close", () => {
    const owned = ownedChildren.get(owner);
    if (owned === undefined) return;
    owned.delete(child);
    if (owned.size === 0) ownedChildren.delete(owner);
  });
}

/**
 * The registry's counts in shared memory, for the worker's housekeeping thread (housekeeper.ts): one counter per bucket of
 * owner tags, moved in the same synchronous step that registers or drops a child, so a thread reading it never sees a
 * child its build has spawned as gone. Tags that share a bucket add up: a reading can only be too high (a run's close-out
 * waits), never too low.
 */
const OWNED_BUCKETS = 4096;
let ownedShared: Int32Array | null = null;
function ownedBucket(owner: string): number {
  let hash = 0x811c9dc5;
  for (let at = 0; at < owner.length; at++) hash = Math.imul(hash ^ owner.charCodeAt(at), 0x01000193);
  return (hash >>> 0) % OWNED_BUCKETS;
}
/** Every owner-tagged child from the moment its spawn returns until it has closed (spawnStream). */
const sharedHeld = new Map<string, number>();
function holdShared(owner: string | undefined, child: import("node:child_process").ChildProcess): void {
  if (owner === undefined || child.pid === undefined) return;
  sharedHeld.set(owner, (sharedHeld.get(owner) ?? 0) + 1);
  if (ownedShared !== null) Atomics.add(ownedShared, ownedBucket(owner), 1);
  let done = false;
  const release = (): void => {
    if (done) return;
    done = true;
    const left = (sharedHeld.get(owner) ?? 1) - 1;
    if (left <= 0) sharedHeld.delete(owner); else sharedHeld.set(owner, left);
    if (ownedShared !== null) Atomics.sub(ownedShared, ownedBucket(owner), 1);
  };
  child.once("close", release);
}
/** The shared counts (made on first ask, filled from the registry as it stands). */
export function ownedCountsBuffer(): SharedArrayBuffer {
  if (ownedShared === null) {
    ownedShared = new Int32Array(new SharedArrayBuffer(OWNED_BUCKETS * 4));
    for (const [owner, count] of sharedHeld) Atomics.add(ownedShared, ownedBucket(owner), count);
  }
  return ownedShared.buffer as SharedArrayBuffer;
}
/** In an off-loop dispatch worker thread: write owned child counts into the worker's shared buffer. */
export function attachSharedOwnedCounts(buffer: SharedArrayBuffer): void {
  ownedShared = new Int32Array(buffer);
  for (const [owner, count] of sharedHeld) Atomics.add(ownedShared, ownedBucket(owner), count);
}
let sharedLiveProviders: Int32Array | null = null;
/** Shared atomic live-provider count across the worker main thread and off-loop dispatch thread. */
export function liveProvidersBuffer(): SharedArrayBuffer {
  if (sharedLiveProviders === null) {
    sharedLiveProviders = new Int32Array(new SharedArrayBuffer(4));
    Atomics.store(sharedLiveProviders, 0, liveProviders.size);
  }
  return sharedLiveProviders.buffer as SharedArrayBuffer;
}
export function attachSharedLiveProviders(buffer: SharedArrayBuffer): void {
  sharedLiveProviders = new Int32Array(buffer);
  if (liveProviders.size > 0) Atomics.add(sharedLiveProviders, 0, liveProviders.size);
}
function trackLiveProvider(child: import("node:child_process").ChildProcess): void {
  if (!liveProviders.has(child)) {
    liveProviders.add(child);
    if (sharedLiveProviders !== null) Atomics.add(sharedLiveProviders, 0, 1);
  }
}
function untrackLiveProvider(child: import("node:child_process").ChildProcess): void {
  if (liveProviders.delete(child)) {
    if (sharedLiveProviders !== null) Atomics.sub(sharedLiveProviders, 0, 1);
  }
}
/** In the housekeeping thread: read the control loop's registry from its shared counts. */
export function readOwnedCounts(buffer: SharedArrayBuffer): (owner: string) => number {
  const view = new Int32Array(buffer);
  return owner => Atomics.load(view, ownedBucket(owner));
}

/** In the housekeeping thread: the worker's own children by owner tag, read from its control loop's shared counts. */
let ownedMirror: ((owner: string) => number) | null = null;
/** The housekeeping thread reads the control loop's registry through `read` (ownedProcessCount counts both): a run whose
 * builder still holds a child is "still tracked here" on that thread exactly as it is on the loop. */
export function mirrorOwnedProcesses(read: (owner: string) => number): void { ownedMirror = read; }

/** The native OS object behind a live child, when it has one. */
const containers = new WeakMap<import("node:child_process").ChildProcess, Container>();

/** Thrown BEFORE any spawn when required containment cannot be had. */
export class ContainmentRefusal extends Error {
  override readonly name = "ContainmentRefusal";
}

type Bounds = { fence?: readonly string[] | undefined; fenceGrants?: FenceGrants | undefined; guard?: GuardPaths | undefined; confinement?: "required" | undefined; own?: OwnProgram | undefined };
/** An agent that nothing else holds is started as Toolroll's own question to it, so none ever runs outside the guard. */
const ownOf = (file: string, bag: Bounds): OwnProgram | undefined =>
  bag.own ?? (agentOf(file) !== null && !bag.guard && !bag.fence && !bag.fenceGrants && !bag.confinement ? {} : undefined);
/** Whether it gets only what a program inside the guard may have. */
const isHeld = (file: string, bag: Bounds) => ownOf(file, bag) !== undefined || bag.guard !== undefined || (bag.fence?.length ?? 0) > 0;

/**
 * The command as it runs inside the agent fence (Anthropic's sandbox-runtime wrapping it: agent-fence.ts
 * sandboxedSpawn), with the environment that needs beside the caller's, or as it is when it has no fence. A spawn whose
 * confinement is required and that no sandbox here can wrap is refused (ContainmentRefusal): nothing runs, and nothing
 * falls back to running it unwrapped.
 */
export function confined(file: string, args: readonly string[], bag: Bounds & { cwd?: string | undefined; temp?: string | undefined; env?: Record<string, string | undefined> | undefined; /** It is spawned detached, as the leader of a session of its own. */ detached?: boolean }): { file: string; args: string[]; env: Record<string, string> } {
  const own = ownOf(file, bag);
  if (own) {
    if (bag.guard || bag.fence || bag.fenceGrants) throw new ContainmentRefusal(GUARD_REFUSAL);
    try { return { ...ownCommand(file, args, { cwd: bag.cwd, env: bag.env, ...own }), env: {} }; }
    catch { throw new ContainmentRefusal(GUARD_REFUSAL); }
  }
  const fence = bag.fence ?? [];
  // A fence is only ever made by fenceFor (agent-fence.ts), which marks it required: one without the mark was put
  // together some other way, and would run bare wherever no OS fence applies. Nothing runs.
  if (bag.guard) {
    if (bag.confinement !== "required" || bag.fence || bag.fenceGrants) throw new ContainmentRefusal(GUARD_REFUSAL);
    try { return guardCommand(file, args, { ...bag.guard, ...(bag.detached ? { detached: true } : {}) }); }
    catch { throw new ContainmentRefusal(GUARD_REFUSAL); }
  }
  if ((fence.length > 0 || bag.fenceGrants?.guard) && bag.confinement !== "required") throw new ContainmentRefusal("This process was given a fence that isn't marked required, so it was not started.");
  if (fence.length > 0 && (macosFenceAvailable() || linuxFenceAvailable())) {
    try { return sandboxedSpawn(file, args, fence, bag.detached && bag.fenceGrants?.guard ? { ...bag.fenceGrants, guard: { ...bag.fenceGrants.guard, detached: true } } : bag.fenceGrants); }
    catch (error) {
      if (error instanceof Error && error.message === APPROVE_AGAIN) throw new ContainmentRefusal(APPROVE_AGAIN);
      if (bag.fenceGrants?.guard) throw new ContainmentRefusal(GUARD_REFUSAL);
      throw new ContainmentRefusal(`The sandbox couldn't be made, so nothing was started: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (bag.confinement === "required") {
    if (bag.fenceGrants?.guard) throw new ContainmentRefusal(GUARD_REFUSAL);
    throw new ContainmentRefusal(fence.length === 0
      ? "This process must run inside the agent fence, and it was given none."
      : "This machine can't confine a build (no macOS sandbox, no working bubblewrap), so nothing was started.");
  }
  return { file, args: [...args], env: {} };
}

/** A spawn's environment with what its sandbox needs added (always stripped of lead-token variables). */
export function withSandboxEnv<T extends Record<string, string | undefined>>(env: T | undefined, added: Record<string, string>, fenced = false, ownPrograms = false): T | Record<string, string | undefined> {
  // A fenced launch never gets a chat, vault or lead-token variable (protected-storage.ts), whoever made its environment.
  if (fenced) {
    const given = { ...(env ?? process.env), ...added }, child = personEnv(given);
    return ownPrograms && given["PATH"] !== undefined ? { ...child, PATH: given["PATH"] } : child;
  }
  return withoutLeadTokenEnv({ ...(env ?? process.env), ...added });
}

/** A spawn callback refused custody AFTER the child existed: the caller
 * must reap exactly this child before answering. */
class SpawnCustodyFailure extends Error {
  override readonly name = "SpawnCustodyFailure";
  constructor(readonly child: import("node:child_process").ChildProcess, readonly reason: unknown) {
    super(String(reason));
  }
}

/** The child a failed spawn road left behind, if any. */
function rejectedChild(error: unknown, child: import("node:child_process").ChildProcess | undefined): import("node:child_process").ChildProcess | undefined {
  return error instanceof SpawnCustodyFailure ? error.child : child;
}

// Removing a variable after exec is too late on macOS. Keep it out of both initial environments,
// including the detached host's: any command in the same sandbox can read those, and no rule stops it.
// The access token is consumed once, before any tools start.
export function takeClaudeToken(env: Record<string, string | undefined>, reader = false, platform = process.platform): string | undefined {
  if (platform !== "darwin") return undefined;
  const token = env["CLAUDE_CODE_OAUTH_TOKEN"];
  delete env["CLAUDE_CODE_OAUTH_TOKEN"];
  if (token && reader) {
    env["CLAUDE_CODE_SUBPROCESS_ENV_SCRUB"] = "1";
    env["CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR"] = "3";
    delete env["CCR_OAUTH_TOKEN_FILE"];
  }
  return token || undefined;
}

export function watchClaudePipe(child: ReturnType<typeof spawn>, fd: number): void {
  const pipe = child.stdio?.[fd];
  if (child.pid === undefined) { pipe?.destroy(); return; }
  pipe?.on("error", () => { /* The reader may already have stopped. */ });
  const close = () => pipe?.destroy();
  child.once("exit", close);
  child.once("error", close);
}

export function sendClaudeToken(child: ReturnType<typeof spawn>, token: string, fd = 3, flushed?: () => void): void {
  const pipe = child.stdio[fd] as Writable;
  try {
    pipe.end(token, () => {
      pipe.destroy();
      flushed?.();
    });
  } catch (error) {
    pipe.destroy();
    throw error;
  }
}

type ContainedSpawn = {
  child: import("node:child_process").ChildProcess;
  container: Container | null;
  /** Settles once the target is inside its object (before it executes) or the prelude failed (the target never ran). */
  attached: Promise<AttachOutcome>;
};

/**
 * The ONE spawn road for containable children (buffered and streaming
 * transports): consult the pinned policy, make this spawn's OS
 * object, spawn the target INSIDE it, and register the object beside the
 * handle. Under observed containment this is exactly the old spawn. A
 * required policy that cannot be met throws ContainmentRefusal here —
 * nothing has been spawned, so the caller's reap is a no-op and its
 * result says `refused` in the policy's words.
 */
function spawnContained(
  file: string,
  args: readonly string[],
  spawnOptions: { cwd?: string | undefined; env?: Record<string, string | undefined> | undefined; stdio: ("pipe" | "ignore")[]; detached: boolean },
  label: string,
  bag: { owner?: string | undefined; beforeSpawn?: RunOptions["beforeSpawn"]; onSpawn?: ((pid: number) => void) | undefined; onSpawnFailed?: (() => void) | undefined; onContainer?: RunOptions["onContainer"]; onContainerEmpty?: RunOptions["onContainerEmpty"]; onUnknown?: RunOptions["onUnknown"]; fence?: readonly string[] | undefined; fenceGrants?: FenceGrants | undefined; guard?: GuardPaths | undefined; own?: OwnProgram | undefined; confinement?: "required" | undefined },
  contain = true,
): ContainedSpawn {
  // The agent fence wraps the target itself (sandbox-exec then execs it, same pid).
  const held = isHeld(file, bag);
  const claude = (bag.fenceGrants?.guard?.agent ?? bag.guard?.agent ?? bag.own?.agent ?? agentOf(file)) === "claude";
  const sandboxed = confined(file, args, { ...bag, cwd: spawnOptions.cwd, temp: spawnOptions.env?.["TMPDIR"], env: spawnOptions.env, detached: spawnOptions.detached });
  ({ file, args } = sandboxed);
  const env = withSandboxEnv(spawnOptions.env, sandboxed.env, held, bag.guard?.ownPrograms);
  const token = held && claude && !file.startsWith("/var/empty/") ? takeClaudeToken(env, true) : undefined;
  spawnOptions = { ...spawnOptions, env };
  // The policy refusal comes first: nothing is reserved, recorded or
  // spawned for a spawn that cannot be contained as required.
  const effective = contain ? currentContainment() : null;
  if (effective !== null && effective.refusal !== null) throw new ContainmentRefusal(effective.refusal);
  if (bag.beforeSpawn?.(spawnOptions.env && Object.keys(spawnOptions.env)) === false) throw new Error("the attempt stopped before this process could spawn");
  // From here a witness may be reserved: every road that makes no process
  // says so through onSpawnFailed before it returns or throws.
  const neverStarted = (): void => { try { bag.onSpawnFailed?.(); } catch { /* the reservation stays unproven */ } };
  let made: ReturnType<typeof createContainer>;
  try { made = effective === null ? { container: null } : createContainer(effective, label); }
  catch (error) { neverStarted(); throw error; }
  if ("refused" in made) { neverStarted(); throw new ContainmentRefusal(made.refused); }
  const container = made.container;
  try { if (container !== null) bag.onContainer?.({ backend: container.backend, id: container.id, ...(container.identity ? { identity: container.identity } : {}) }); }
  catch (error) { container?.release(); neverStarted(); throw error; }
  let launch: ReturnType<Container["launch"]> | null;
  try { launch = container === null ? null : container.launch(file, args); }
  catch (error) { container?.release(); neverStarted(); throw error; }
  const stdio = [...spawnOptions.stdio, ...(launch?.extraStdio ?? [])];
  const tokenFd = stdio.length;
  if (token) {
    env["CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR"] = String(tokenFd);
    stdio.push("pipe");
  }
  let child: import("node:child_process").ChildProcess;
  try {
    child = spawn(launch === null ? file : launch.file, launch === null ? [...args] : launch.args, {
      shell: false,
      windowsHide: true,
      detached: spawnOptions.detached,
      stdio,
      ...(spawnOptions.cwd === undefined ? {} : { cwd: spawnOptions.cwd }),
      env: spawnOptions.env ?? withoutLeadTokenEnv(process.env),
    });
    if (token) watchClaudePipe(child, tokenFd);
  } catch (error) {
    // The OS spawn itself threw: this invocation made no target process.
    try {
      if (container !== null) {
        bag.onContainerEmpty?.({ backend: container.backend, id: container.id, ...(container.identity ? { identity: container.identity } : {}) });
      }
    } catch {}
    container?.release();
    neverStarted();
    throw error;
  }
  // Counted for the housekeeping thread before its pid is visible anywhere (onSpawn below records the witness), and until
  // the child has closed, whatever its transport does with it after (a rejected spawn is reaped first).
  holdShared(bag.owner, child);
  if (container !== null) {
    containers.set(child, container);
    // A descendant may keep stdout/stderr open after the root exits. Begin
    // cleanup at root exit; waiting for `close` would wait for that descendant.
    child.once("exit", () => { void settleContainer(container, bag).then(empty => {
      if (!empty) for (const pipe of child.stdio) pipe?.destroy();
    }); });
    child.once("error", () => { void settleContainer(container, bag); });
  }
  try {
    if (child.pid !== undefined) {
      bag.onSpawn?.(child.pid);
      if (token) sendClaudeToken(child, token, tokenFd);
    } else if (container === null) {
      // No pid: the OS refused the spawn (ENOENT, EACCES) and only an
      // 'error' event follows. A contained spawn settles once its object is
      // proven empty, and its transport's return finishes the witness.
      neverStarted();
    }
  } catch (error) {
    if (token) child.stdio[tokenFd]?.destroy();
    throw new SpawnCustodyFailure(child, error);
  }
  const attached = launch === null || child.pid === undefined ? Promise.resolve<AttachOutcome>({ ok: true }) : launch.attach(child);
  // The guard's own word that nothing ran reads like every other refusal.
  const started = new Promise<AttachOutcome>(resolve => {
    void attached.then(outcome => { if (!outcome.ok) resolve(outcome); });
    child.once("exit", (_code, signal) => resolve(held && saysNeverStarted(signal) ? { ok: false, detail: NEVER_STARTED_REASON } : { ok: true }));
  });
  return { child, container, attached: started };
}

/**
 * The settlement every containable transport runs at the root's exit:
 * members that outlived the root (a setsid'd helper, a double fork) are
 * killed and the OS asked for its empty state, bounded. The answer is
 * the proof the custody record keeps — `false` leaves the record
 * unproven and every stop/resume fence closed.
 */
const containerSettlements = new WeakMap<Container, Promise<boolean>>();
function settleContainer(container: Container, bag: { onContainerEmpty?: RunOptions["onContainerEmpty"]; onUnknown?: (() => void) | undefined }, timeoutMs = 5_000): Promise<boolean> {
  const existing = containerSettlements.get(container);
  if (existing !== undefined) return existing;
  const settling = finishContainer(container, bag, timeoutMs);
  containerSettlements.set(container, settling);
  return settling;
}
async function finishContainer(container: Container, bag: { onContainerEmpty?: RunOptions["onContainerEmpty"]; onUnknown?: (() => void) | undefined }, timeoutMs: number): Promise<boolean> {
  let empty = container.populated() === false;
  try { if (!empty) empty = await container.kill(timeoutMs); } catch { empty = false; }
  try {
    if (empty) bag.onContainerEmpty?.({ backend: container.backend, id: container.id, ...(container.identity ? { identity: container.identity } : {}) });
    else bag.onUnknown?.();
  } catch {
    // Custody that cannot be written stays unproven; the fences hold.
    empty = false;
  }
  try { container.release(); } catch { /* proof already determines the result */ }
  return empty;
}

/** The result's containment field for a spawn that ran inside an object. */
function containmentOf(container: Container | null, empty: boolean | null, attachFailure: string | null): { containment?: ContainmentOutcome } {
  if (attachFailure !== null) return { containment: { refused: attachFailure } };
  if (container === null || empty === null) return {};
  return { containment: { backend: container.backend, id: container.id, empty } };
}

/** Spawn a streaming provider and enroll it (live providers, its owner, the process-tree watch). A refused spawn is
 * reaped and resolved as refused, and null comes back. `attach.failure` turns non-null if containment can't attach. */
function startStream(file: string, args: readonly string[], options: RunOptions, stdio: ("pipe" | "ignore")[],
  childEnv: Record<string, string | undefined> | undefined, resolve: (result: ExecResult) => void): { child: ReturnType<typeof spawn>; container: Container | null; attach: { failure: string | null } } | null {
  let child!: ReturnType<typeof spawn>;
  let container: Container | null = null;
  const attach: { failure: string | null } = { failure: null };
  try {
    const spawned = spawnStream(file, args, options, stdio, childEnv);
    child = spawned.child;
    container = spawned.container;
    void spawned.attached.then(outcome => { if (!outcome.ok) attach.failure = outcome.detail; });
  } catch (error) {
    void reapRejectedSpawn(rejectedChild(error, child), options.processGroup === true).then(() => resolve(refusedResult(error, childEnv?.["CLAUDE_CODE_OAUTH_TOKEN"])));
    return null;
  }
  if (options.processGroup === true) trackLiveProvider(child);
  registerOwned(options.owner, child);
  if (options.processGroup === true && container === null) observeProcessTree(child, options);
  return { child, container, attach };
}

/** The streaming transports' spawn: contained when the spawn is a provider (process group), plain otherwise. */
function spawnStream(
  file: string,
  args: readonly string[],
  options: RunOptions,
  stdio: ("pipe" | "ignore")[],
  childEnv: Record<string, string | undefined> | undefined,
): ContainedSpawn {
  return spawnContained(
    file,
    args,
    { cwd: options.cwd, env: childEnv, stdio, detached: options.processGroup === true && process.platform !== "win32" },
    options.owner ?? "stream",
    { owner: options.owner, beforeSpawn: options.beforeSpawn, onSpawn: options.onSpawn, onSpawnFailed: options.onSpawnFailed, onContainer: options.onContainer, onContainerEmpty: options.onContainerEmpty, onUnknown: options.onUnknown, fence: options.fence, fenceGrants: options.fenceGrants, guard: options.guard, own: options.own, confinement: options.confinement },
    options.processGroup === true,
  );
}

/** The refusal-before-spawn shape shared by every containable transport. */
function refusedResult(error: unknown, token?: string): ExecResult {
  const clean = (text: string) => token ? text.replaceAll(token, "[redacted]") : text;
  if (error instanceof ContainmentRefusal) {
    return { code: CONTAINMENT_REFUSED_CODE, stdout: "", stderr: clean(error.message), timedOut: false, notFound: false, containment: { refused: clean(error.message) } };
  }
  return { code: 1, stdout: "", stderr: clean(String(error instanceof SpawnCustodyFailure ? error.reason : error)), timedOut: false, notFound: false };
}

const databaseOwners = new WeakMap<object, string>();
let memoryDatabaseOwner = 0;

/** Run IDs are local to a database. Connections to the same file share
 * custody; separate files and separate in-memory databases never do. */
export function runOwnerTag(given: Store, runId: number): string {
  // A page's read wrapper has the same process owner. Looking up the file through the wrapper also evicts its reads.
  const store = baseStoreOf(given);
  let owner = databaseOwners.get(store.handle);
  if (owner === undefined) {
    const main = store.handle.prepare("PRAGMA database_list").all().find(row => row["name"] === "main");
    const file = main?.["file"];
    owner = typeof file === "string" && file !== "" ? `file:${realpathSync(file)}` : `memory:${++memoryDatabaseOwner}`;
    databaseOwners.set(store.handle, owner);
  }
  return JSON.stringify([owner, runId]);
}

/** How many live children this process still tracks under an owner tag. */
// Zero is local to this process registry. Recovery must also inspect durable
// witnesses and its authenticated OS census; this count is not an absence proof.
export function ownedProcessCount(owner: string): number {
  return (ownedChildren.get(owner)?.size ?? 0) + (ownedMirror?.(owner) ?? 0);
}

/**
 * The exact-attempt stop (v52): SIGKILL the process group of every live
 * child registered under the owner tag — and only those. Returns how many
 * were signalled. Idempotent: a child already gone was dropped at close,
 * and a tag nobody registered kills nothing. This is the ONLY kill road a
 * task action may take; the global sweep below is the watch's shutdown.
 */
export function terminateOwnedProcesses(owner: string): number {
  const owned = ownedChildren.get(owner);
  if (owned === undefined) return 0;
  let terminated = 0;
  for (const child of owned) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    killGroup(child);
    terminated += 1;
  }
  return terminated;
}

/** SIGKILL the child's whole process group; fall back to the child alone. */
function killGroup(child: import("node:child_process").ChildProcess): void {
  const container = containers.get(child);
  if (container !== undefined) {
    // The OS object reaches every member at once — detached helpers
    // included — and its empty state is awaited by the transport's
    // settlement, never assumed here.
    void container.kill().catch(() => {});
    // The Windows helper is the job's owner and reporter: it terminates the
    // job on the order above and answers "empty"; killing it instead would
    // close the handle (kill-on-close still ends the job) but lose the proof.
    if (container.backend !== "job-object") { try { child.kill("SIGKILL"); } catch { /* already gone */ } }
    return;
  }
  if (stopProcessTree(child)) return;
  const pid = child.pid;
  if (pid !== undefined && process.platform === "win32") {
    // Windows has no process groups to signal (Codex M5-M8 audit, IV-6):
    // taskkill /T walks the tree, so a harness's shell grandchildren die
    // with it instead of writing to the worktree after "stopped". Untested
    // on physical Windows, like the daemon — stated, not hidden.
    try {
      spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, env: withoutLeadTokenEnv(process.env) }).on("error", () => {});
    } catch {
      // taskkill missing or refused — the direct kill below still runs.
    }
  }
  if (pid !== undefined && process.platform !== "win32") {
    try {
      process.kill(-pid, "SIGKILL");
      return;
    } catch {
      // No group of ours (not detached, or already gone) — fall through.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Already gone.
  }
}

/**
 * The hard stop (M6.12): SIGKILL every live provider's process group.
 * Called by the watch when its stop grace expires — never on the first
 * signal, which stays graceful. Late output cannot commit or publish:
 * the killed process exits nonzero, the build finalizes as the failure
 * it is, and every commit sits behind fences the corpse cannot pass.
 */
export function terminateLiveProviders(): number {
  let terminated = 0;
  for (const child of liveProviders) {
    hardStopped.add(child);
    killGroup(child);
    terminated += 1;
  }
  return terminated;
}

/** How many providers this process started are still open: each leaves the count only when its own `close` arrived
 * (it exited and its output ended). Zero after a hard stop is the exit proof a forced shutdown waits for. */
export function liveProviderCount(): number {
  return sharedLiveProviders !== null ? Math.max(0, Atomics.load(sharedLiveProviders, 0)) : liveProviders.size;
}

/** The one place a child's environment is decided (audit IV-5). */
/**
 * Chat credentials never reach a child process (Codex chat v3 review,
 * change 10): ANTHROPIC_API_KEY is the chat key AND would silently flip
 * the claude harness from subscription auth to API billing if inherited.
 * A caller that genuinely needs it re-supplies it via `env` explicitly.
 * (OPENROUTER_API_KEY is not listed: the openrouter BUILD adapter reads
 * it from the child env by design, and the agent-facing shell excludes
 * it separately via the provider's own config.)
 */
const CHAT_KEYS_NEVER_INHERITED: readonly string[] = [
  "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", "CCR_OAUTH_TOKEN_FILE",
];

export function resolveChildEnv(options: RunOptions): Record<string, string | undefined> | undefined {
  const { env, omitEnv, envAllowlist } = options;
  if (envAllowlist !== undefined) {
    const picked: Record<string, string | undefined> = {};
    for (const name of envAllowlist) {
      const value = process.env[name];
      if (value !== undefined) picked[name] = value;
    }
    Object.assign(picked, env ?? {});
    for (const name of omitEnv ?? []) delete picked[name];
    for (const name of CHAT_KEYS_NEVER_INHERITED) {
      if (env?.[name] === undefined) delete picked[name];
    }
    for (const name of Object.keys(picked)) if (isLeadTokenEnvName(name)) delete picked[name];
    return picked;
  }
  const merged: Record<string, string | undefined> = { ...process.env, ...env };
  for (const name of omitEnv ?? []) delete merged[name];
  for (const name of CHAT_KEYS_NEVER_INHERITED) {
    if (env?.[name] === undefined) delete merged[name];
  }
  for (const name of Object.keys(merged)) if (isLeadTokenEnvName(name)) delete merged[name];
  return merged;
}

/** Conventions from the shell and from coreutils `timeout(1)`. */
export const NOT_FOUND_CODE = 127;
export const TIMEOUT_CODE = 124;
/** Output too large to hold. Not a timeout, and must not be reported as one. */
/** A spawn callback records custody after the child exists. If that write
 * fails, stop and reap the owned child before reporting failure; otherwise
 * an unrecorded provider could keep writing after its caller retries. */
function reapRejectedSpawn(child: ReturnType<typeof spawn> | undefined, group: boolean): Promise<void> {
  if (child === undefined) return Promise.resolve();
  return new Promise(resolve => {
    if (group) trackLiveProvider(child);
    drainPipesAfterExit(child);
    child.once("close", () => {
      untrackLiveProvider(child);
      const container = containers.get(child);
      if (container === undefined) resolve();
      else void settleContainer(container, {}).then(() => resolve());
    });
    child.on("error", () => {});
    for (const pipe of child.stdio) pipe?.destroy();
    if (group) killGroup(child);
    else { try { child.kill("SIGKILL"); } catch { /* The child must still exit before failure is returned. */ } }
  });
}

export const OVERFLOW_CODE = 125;

export const DEFAULT_TIMEOUT_MS = 15_000;
/** Default no-progress watchdog for streaming agent transports when a caller supplies neither timeoutMs nor idleTimeoutMs. */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 20 * 60_000;
export const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024;

/** How long one timer runs. A clock counts ticks, never the wall: a tick that ends late because the computer slept
 * costs one tick, so an agent isn't stopped for being quiet while nothing could run. */
const WATCHDOG_TICK_MS = 30_000;

function createWatchdog(
  /** `quietFromFirstTouch`: something else bounds the time before the first touch, so the quiet limit starts there. */
  clocks: { hardMs?: number; idleMs?: number; quietFromFirstTouch?: boolean },
  onTimeout: () => void,
  onIdle?: () => boolean,
  /** The process whose silence is judged: a quiet one that is busy isn't stopped (quiet-check.ts). */
  pid?: () => number | undefined,
): { touch: () => void; stop: () => void } {
  const { hardMs, idleMs } = clocks;
  let fired = false;
  /** Raised by every sign of life, so a measurement that started before it decides nothing. */
  let heard = 0;
  let quietMs = 0;
  /** The wait now counting down: the quiet limit, or what is left before the ceiling. */
  let idleLeft = idleMs ?? 0;
  const timers: { hard?: ReturnType<typeof setTimeout>; idle?: ReturnType<typeof setTimeout> } = {};
  const countDown = (which: "hard" | "idle", leftMs: number, done: () => void): void => {
    const tick = Math.min(leftMs, WATCHDOG_TICK_MS);
    const timer = setTimeout(() => leftMs > tick ? countDown(which, leftMs - tick, done) : done(), tick);
    timer.unref?.();
    timers[which] = timer;
  };

  const fire = (): void => {
    if (fired) return;
    fired = true;
    onTimeout();
  };
  const idle = (): void => {
    let handled = false;
    try { handled = onIdle?.() === true; } catch { handled = false; }
    if (handled) return armIdle();
    quietMs += idleLeft;
    if (pid === undefined || quietMs >= QUIET_CEILING_MS) return fire();
    const at = heard, sampleMs = Math.min(QUIET_SAMPLE_MS, idleMs!, QUIET_CEILING_MS - quietMs), looks: CpuSample[] = [];
    const look = (): void => void sampleCpu(pid()).then(seen => {
      if (at !== heard || fired) return;
      if (seen === null) return fire();
      looks.push(seen);
      if (looks.length <= QUIET_LOOKS) return countDown("idle", sampleMs / QUIET_LOOKS, look);
      if (!usedProcessor(looks, sampleMs)) return fire();
      quietMs += sampleMs;
      idleLeft = Math.min(idleMs!, QUIET_CEILING_MS - quietMs);
      countDown("idle", idleLeft, idle);
    });
    look();
  };
  const armIdle = (): void => {
    if (idleMs === undefined || fired) return;
    heard++;
    quietMs = 0;
    idleLeft = idleMs;
    clearTimeout(timers.idle);
    countDown("idle", idleMs, idle);
  };
  if (hardMs !== undefined) countDown("hard", hardMs, fire);
  if (clocks.quietFromFirstTouch !== true) armIdle();

  return {
    touch: armIdle,
    stop: () => {
      heard++;
      clearTimeout(timers.hard);
      clearTimeout(timers.idle);
    },
  };
}

/**
 * A streaming process may run for hours while it is making observable
 * progress. This controller keeps the ordinary hard timeout available for
 * bounded work, while allowing provider callers to choose an activity-based
 * watchdog with no wall-clock deadline. Both roads share the same kill and
 * settlement semantics.
 */
function streamWatchdog(
  options: RunOptions,
  onTimeout: () => void,
  /** The idle limit was reached: true when the caller ended the wait its own way (a paused live session closes
   * stdin), so the same limit runs again for the process to exit before it is killed. */
  onIdle?: () => boolean,
  pid?: () => number | undefined,
  quietFromFirstTouch = false,
): { touch: () => void; stop: () => void } {
  // Streaming transports run long-lived agents, never short shell commands: when neither clock is supplied, arm an
  // activity-based idle watchdog rather than falling back to DEFAULT_TIMEOUT_MS (15 s hard wall-clock kill).
  const hardMs = options.timeoutMs;
  const idleMs = options.idleTimeoutMs ?? (options.timeoutMs === undefined ? DEFAULT_STREAM_IDLE_TIMEOUT_MS : undefined);
  return createWatchdog({ ...(hardMs === undefined ? {} : { hardMs }), ...(idleMs === undefined ? {} : { idleMs }), quietFromFirstTouch }, onTimeout, onIdle, pid);
}

const MAX_BUFFER_ERROR = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";

type ExecError = Error & {
  code?: number | string;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
};

/**
 * A spawn the OS refused for the moment — no free process slot or file
 * descriptor (a loaded machine, a fork storm from a parallel test suite) —
 * is not the command failing: the command never ran. Left as an exit 1, a
 * `git symbolic-ref` that never started reads as "no branch checked out"
 * and an unattended pass refuses on a lie. So the two buffered transports
 * retry EXACTLY this class, bounded, before answering.
 */
const TRANSIENT_SPAWN_CODES: ReadonlySet<string> = new Set(["EAGAIN", "EMFILE", "ENFILE"]);
export const SPAWN_RETRY_DELAYS_MS: readonly number[] = [50, 100, 200, 400, 800];

export function isTransientSpawnFailure(error: { code?: number | string } | null | undefined): boolean {
  return error !== null && error !== undefined && typeof error.code === "string" && TRANSIENT_SPAWN_CODES.has(error.code);
}

/** One attempt's answer, with whether the process never started at all. */
export type SpawnAttempt = { result: ExecResult; transient: boolean };

/**
 * Retry `attempt` while it reports a transient spawn failure, sleeping the
 * given delays between tries; the last answer stands when they run out.
 * A non-transient answer — success, a real exit code, not found, timeout —
 * is returned at once: only the never-started case is retried.
 */
export async function retryTransientSpawn(
  attempt: () => Promise<SpawnAttempt>,
  delays: readonly number[] = SPAWN_RETRY_DELAYS_MS,
  sleep: (ms: number) => Promise<void> = defaultSleep,
): Promise<ExecResult> {
  let last = await attempt();
  for (const delay of delays) {
    if (!last.transient) return last.result;
    await sleep(delay);
    last = await attempt();
  }
  return last.transient ? { ...last.result, transientSpawnFailure: true } : last.result;
}

export function run(file: string, args: readonly string[], options: RunOptions = {}): Promise<ExecResult> {
  const { cwd, maxBuffer = DEFAULT_MAX_BUFFER } = options;
  const idleTimeoutMs = options.idleTimeoutMs;
  // Ordinary shell commands supply neither clock and keep DEFAULT_TIMEOUT_MS (15 s).
  // A caller that supplies idleTimeoutMs without timeoutMs wants an activity-based watchdog with no 15 s hard kill.
  const timeoutMs = options.timeoutMs ?? (idleTimeoutMs === undefined ? DEFAULT_TIMEOUT_MS : undefined);
  const childEnv = resolveChildEnv(options);

  // execFile cannot give a provider its own process group or a token pipe.
  if (options.processGroup === true || childEnv?.["CLAUDE_CODE_OAUTH_TOKEN"]) {
    return retryTransientSpawn(() =>
      runBufferedGroup(file, args, {
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
        maxBuffer,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
        ...(options.stdinOptional === true ? { stdinOptional: true as const } : {}),
        ...(options.pipes === undefined ? {} : { pipes: options.pipes }),
        ...(cwd === undefined ? {} : { cwd }),
        ...(childEnv === undefined ? {} : { childEnv }),
        ...(options.onSpawn === undefined ? {} : { onSpawn: options.onSpawn }),
        ...(options.onSpawnFailed === undefined ? {} : { onSpawnFailed: options.onSpawnFailed }),
        ...(options.owner === undefined ? {} : { owner: options.owner }),
        ...(options.beforeSpawn === undefined ? {} : { beforeSpawn: options.beforeSpawn }),
        ...(options.onStdout === undefined ? {} : { onStdout: options.onStdout, streamStdout: options.streamStdout === true }),
        ...(options.onStderr === undefined ? {} : { onStderr: options.onStderr }),
        ...(options.fence === undefined ? {} : { fence: options.fence }),
        ...(options.guard === undefined ? {} : { guard: options.guard }),
        ...(options.own === undefined ? {} : { own: options.own }),
        ...(options.fenceGrants === undefined ? {} : { fenceGrants: options.fenceGrants }),
        ...(options.confinement === undefined ? {} : { confinement: options.confinement }),
        ...(options.onDescendant === undefined ? {} : { onDescendant: options.onDescendant }),
        ...(options.onDescendantWriteFailure === undefined ? {} : { onDescendantWriteFailure: options.onDescendantWriteFailure }),
        ...(options.onDescendantExit === undefined ? {} : { onDescendantExit: options.onDescendantExit }),
        ...(options.onUnknown === undefined ? {} : { onUnknown: options.onUnknown }),
        ...(options.onObservationFailure === undefined ? {} : { onObservationFailure: options.onObservationFailure }),
        ...(options.onContainer === undefined ? {} : { onContainer: options.onContainer }),
        ...(options.onContainerEmpty === undefined ? {} : { onContainerEmpty: options.onContainerEmpty }),
      }),
    );
  }

  // The plain road wraps exactly as the process-group road does: a fence given here is never dropped, and a spawn
  // whose confinement is required and can't be wrapped refuses before anything runs.
  let wrapped: { file: string; args: string[]; env: Record<string, string> };
  try { wrapped = confined(file, args, { ...options, cwd, temp: childEnv?.["TMPDIR"], env: childEnv }); }
  catch (error) {
    if (!(error instanceof ContainmentRefusal)) throw error;
    return Promise.resolve(refusedResult(error));
  }
  const guarded = isHeld(file, options);
  return retryTransientSpawn(
    () =>
      new Promise<SpawnAttempt>(resolve => {
        // execFile's timeout sends SIGTERM and nothing more: a process that survives it (one that ignores or blocks
        // it) never exits, and its caller would wait forever. SIGKILL follows a short grace later.
        let hardKill: ReturnType<typeof setTimeout> | undefined;
        let lastResort: ReturnType<typeof setTimeout> | undefined;
        let heldOutput = false;
        let idleTimedOut = false;
        let settledRun = false;
        let seenOut = "", seenErr = "";
        let idleWatchdog: { touch: () => void; stop: () => void } | null = null;
        const child = execFile(
          wrapped.file,
          wrapped.args,
          {
            cwd,
            ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
            maxBuffer,
            encoding: "utf8",
            shell: false,
            windowsHide: true,
            env: withSandboxEnv(childEnv, wrapped.env, guarded, options.guard?.ownPrograms),
          },
          (error, stdout, rawStderr) => {
            if (hardKill !== undefined) clearTimeout(hardKill);
            if (lastResort !== undefined) clearTimeout(lastResort);
            idleWatchdog?.stop();
            if (settledRun) return;
            settledRun = true;
            const stderr = heldOutput ? `${rawStderr}\n${PIPES_HELD_NOTE}`.trim() : rawStderr;
            if (error === null) {
              resolve({ result: { code: 0, stdout, stderr, timedOut: false, notFound: false, ...(heldOutput ? { heldOutput: true } : {}) }, transient: false });
              return;
            }
            if (guarded && saysNeverStarted((error as ExecError).signal)) {
              resolve({ result: { ...refusedResult(new ContainmentRefusal(NEVER_STARTED_REASON)), stderr }, transient: false });
              return;
            }
            // The command as it was asked for: the guard's own around it says nothing to a person.
            if (guarded && error.message.startsWith("Command failed:")) error.message = `Command failed: ${[file, ...args].join(" ")}`;
            const described = describeFailure(error as ExecError, stdout, stderr);
            const result = idleTimedOut && !described.notFound && (error as ExecError).code !== MAX_BUFFER_ERROR
              ? { ...described, code: TIMEOUT_CODE, timedOut: true }
              : described;
            resolve({
              result: { ...result, ...(heldOutput ? { heldOutput: true } : {}) },
              transient: isTransientSpawnFailure(error as ExecError),
            });
          },
        );
        const armHardKill = (delayMs: number): void => {
          if (hardKill !== undefined) clearTimeout(hardKill);
          hardKill = setTimeout(() => {
            try { child.kill("SIGKILL"); } catch { /* gone */ }
            // A child that doesn't exit even after SIGKILL (stuck in the kernel) never reaches "close": settle as timed
            // out shortly after, so no caller (or lock it holds) waits on it forever.
            lastResort = setTimeout(() => {
              if (settledRun) return;
              settledRun = true;
              idleWatchdog?.stop();
              // What it wrote is kept (bounded like maxBuffer); the reason is added, never substituted.
              const note = `the command didn't exit after it was killed (${TERM_GRACE_MS} ms grace)`;
              resolve({ result: { code: TIMEOUT_CODE, stdout: seenOut, stderr: seenErr === "" ? note : `${seenErr}\n${note}`, timedOut: true, notFound: false }, transient: false });
            }, TERM_GRACE_MS);
            lastResort.unref?.();
          }, delayMs);
          hardKill.unref?.();
        };
        if (idleTimeoutMs !== undefined) {
          idleWatchdog = createWatchdog({ idleMs: idleTimeoutMs }, () => {
            idleTimedOut = true;
            try { child.kill("SIGTERM"); } catch { /* gone */ }
            armHardKill(TERM_GRACE_MS);
          });
        }
        // execFile calls back on "close". A command that exited while something it started still holds its output
        // (git's git-remote-https, a background job) would leave a call with no timeout pending forever, holding any
        // lock its caller took: drainPipesAfterExit closes held pipes PIPES_AFTER_EXIT_MS after exit, and the result
        // says so (heldOutput) instead of losing late output silently.
        drainPipesAfterExit(child, () => { heldOutput = true; });
        // A copy of what arrives, for the last-resort result only (execFile's own buffers reach just its callback).
        const keep = (into: "out" | "err") => (chunk: string | Buffer) => {
          idleWatchdog?.touch();
          const text = String(chunk);
          if (into === "out") { if (seenOut.length < maxBuffer) seenOut += text.slice(0, maxBuffer - seenOut.length); }
          else if (seenErr.length < maxBuffer) seenErr += text.slice(0, maxBuffer - seenErr.length);
        };
        child.stdout?.on("data", keep("out"));
        child.stderr?.on("data", keep("err"));
        if (timeoutMs !== undefined && timeoutMs > 0) {
          armHardKill(timeoutMs + TERM_GRACE_MS);
        }
      }),
  );
}

/** How long a timed-out plain command has to exit after SIGTERM before it is killed outright. */
export const TERM_GRACE_MS = 2_000;
export { drainPipesAfterExit, PIPES_AFTER_EXIT_MS, PIPES_HELD_NOTE } from "./pipes-after-exit.js";

// A token may straddle any chunk boundary, including one forwarded to a binary sink.
function redactOutput(token: string): Transform {
  const secret = Buffer.from(token);
  let pending = Buffer.alloc(0);
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      let bytes = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      for (let at = bytes.indexOf(secret); at !== -1; at = bytes.indexOf(secret)) {
        this.push(bytes.subarray(0, at));
        this.push("[redacted]");
        bytes = bytes.subarray(at + secret.length);
      }
      let keep = Math.min(bytes.length, secret.length - 1);
      while (keep && !bytes.subarray(-keep).equals(secret.subarray(0, keep))) {
        const next = bytes.indexOf(secret[0]!, bytes.length - keep + 1);
        keep = next < 0 ? 0 : bytes.length - next;
      }
      this.push(bytes.subarray(0, bytes.length - keep));
      pending = Buffer.from(bytes.subarray(bytes.length - keep));
      done();
    },
    flush(done) { done(null, pending); },
  });
}

/**
 * The buffered transport for process-group providers (claude): spawn
 * detached so the harness and everything it launches share one killable
 * group, collect output up to the same maxBuffer contract as execFile,
 * and register as a live provider for the watch's hard stop.
 */
function runBufferedGroup(
  file: string,
  args: readonly string[],
  bag: ProcessTreeObserver & { cwd?: string; stdin?: string; stdinOptional?: true; pipes?: RunOptions["pipes"]; timeoutMs?: number; idleTimeoutMs?: number; signal?: AbortSignal; maxBuffer: number; childEnv?: Record<string, string | undefined>; onSpawn?: (pid: number) => void; onSpawnFailed?: () => void; owner?: string; beforeSpawn?: (names?: readonly string[]) => boolean; onContainer?: RunOptions["onContainer"]; onContainerEmpty?: RunOptions["onContainerEmpty"]; onStdout?: (chunk: string) => void; streamStdout?: boolean; onStderr?: (chunk: string) => void; fence?: readonly string[]; fenceGrants?: FenceGrants; guard?: GuardPaths; own?: OwnProgram; confinement?: "required" },
): Promise<SpawnAttempt> {
  return new Promise(resolve => {
    let child!: ReturnType<typeof spawn>;
    let container: Container | null = null;
    let attached: Promise<AttachOutcome>;
    try {
      const spawned = spawnContained(
        file,
        args,
        { cwd: bag.cwd, env: bag.childEnv, stdio: [bag.stdin === undefined && !bag.pipes?.stdin ? "ignore" : "pipe", "pipe", "pipe"], detached: process.platform !== "win32" },
        bag.owner ?? "buffered",
        { owner: bag.owner, beforeSpawn: bag.beforeSpawn, onSpawn: bag.onSpawn, onSpawnFailed: bag.onSpawnFailed, onContainer: bag.onContainer, onContainerEmpty: bag.onContainerEmpty, onUnknown: bag.onUnknown, fence: bag.fence, fenceGrants: bag.fenceGrants, guard: bag.guard, own: bag.own, confinement: bag.confinement },
      );
      child = spawned.child;
      container = spawned.container;
      attached = spawned.attached;
    } catch (error) {
      const left = rejectedChild(error, child);
      void reapRejectedSpawn(left, true).then(() => {
        resolve({
          result: refusedResult(error, bag.childEnv?.["CLAUDE_CODE_OAUTH_TOKEN"]),
          transient: left === undefined && isTransientSpawnFailure(error as ExecError),
        });
      });
      return;
    }
    trackLiveProvider(child);
    registerOwned(bag.owner, child);
    if (container === null) observeProcessTree(child, bag);

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let overflowed = false;
    let inputFailed = false;
    let notFound = false;
    let attachFailure: string | null = null;
    void attached.then(outcome => { if (!outcome.ok) attachFailure = outcome.detail; });

    const watchdog = createWatchdog(
      {
        ...(bag.timeoutMs === undefined ? {} : { hardMs: bag.timeoutMs }),
        ...(bag.idleTimeoutMs === undefined ? {} : { idleMs: bag.idleTimeoutMs }),
      },
      () => {
        timedOut = true;
        killGroup(child);
      },
    );
    // The caller's deadline, when it owns one: the same group kill as the timer.
    const aborted = (): void => {
      timedOut = true;
      killGroup(child);
    };
    if (bag.signal?.aborted === true) aborted();
    else bag.signal?.addEventListener("abort", aborted, { once: true });

    const transfers: Promise<void>[] = [];
    const failedTransfer = () => {
      inputFailed = true;
      stderr = "The command's stream closed before delivery completed.";
      killGroup(child);
    };
    const token = bag.childEnv?.["CLAUDE_CODE_OAUTH_TOKEN"];
    const output = (stream: Readable | null) => token ? stream?.pipe(redactOutput(token)) : stream;
    let inputBytes = 0;
    child.stdout?.on("data", (chunk: Buffer) => {
      watchdog.touch();
      if (token && !bag.streamStdout && !bag.pipes?.stdout && (inputBytes += chunk.length) > bag.maxBuffer) {
        overflowed = true;
        killGroup(child);
      }
    });
    child.stderr?.on("data", () => watchdog.touch());
    if (bag.pipes?.stdout && child.stdout) {
      const transfer = token ? pipeline(child.stdout, redactOutput(token), bag.pipes.stdout) : pipeline(child.stdout, bag.pipes.stdout);
      transfers.push(transfer.catch(failedTransfer));
    } else {
      output(child.stdout)?.setEncoding("utf8").on("data", (chunk: string) => {
        if (!bag.streamStdout) stdout += chunk;
        if (stdout.length > bag.maxBuffer) {
          overflowed = true;
          killGroup(child);
        }
        try { bag.onStdout?.(chunk); } catch { /* a listener never breaks the run */ }
      });
    }
    output(child.stderr)?.setEncoding("utf8").on("data", (chunk: string) => {
      if (stderr.length < bag.maxBuffer) stderr += chunk.slice(0, bag.maxBuffer - stderr.length);
      try { bag.onStderr?.(chunk); } catch { /* a listener never breaks the run */ }
    });

    let settled = false;
    let transient = false;
    let endSignal: NodeJS.Signals | null = null;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      watchdog.stop();
      bag.signal?.removeEventListener("abort", aborted);
      untrackLiveProvider(child);
      // The OS object is settled BEFORE the answer: a root that exited is
      // not an empty container until the OS says so.
      const settlement = container === null ? Promise.resolve<boolean | null>(null) : settleContainer(container, bag);
      void settlement.then(empty => {
        resolve({
          result: {
            code: notFound ? NOT_FOUND_CODE : overflowed ? OVERFLOW_CODE : timedOut ? TIMEOUT_CODE : inputFailed ? 1 : attachFailure !== null || empty === false ? CONTAINMENT_REFUSED_CODE : (code ?? 1),
            stdout,
            stderr: empty === false ? `${stderr}\nNative process containment could not prove all descendants exited.`.trim() : attachFailure !== null && stderr === "" ? attachFailure : stderr,
            // Overflow also killed the child; it is not a timeout and must not read as one.
            timedOut: timedOut && !overflowed,
            notFound,
            ...containmentOf(container, empty, attachFailure),
            ...(endSignal === null ? {} : { signal: endSignal }),
            ...(hardStopped.has(child) ? { stoppedByPlane: true } : {}),
          },
          transient,
        });
      });
    };
    child.on("error", error => {
      notFound = (error as NodeJS.ErrnoException).code === "ENOENT";
      transient = isTransientSpawnFailure(error as NodeJS.ErrnoException);
      if (stderr === "") stderr = String(error);
      finish(null);
    });
    child.on("close", (code, signal) => {
      endSignal = code === null ? signal ?? null : null;
      if (transfers.length) void Promise.all(transfers).then(() => finish(code));
      else finish(code);
    });
    drainPipesAfterExit(child, () => { stderr = `${stderr}\n${PIPES_HELD_NOTE}`.trim(); });
    if (bag.pipes?.stdin && child.stdin) {
      transfers.push(pipeline(bag.pipes.stdin, child.stdin).catch(failedTransfer));
    } else if (bag.stdin !== undefined && child.stdin !== null) {
      child.stdin.on("error", () => {
        if (bag.stdinOptional === true) return;
        inputFailed = true;
        stderr = "prompt input failed: the provider closed its input before delivery completed";
        killGroup(child);
      });
      child.stdin.end(bag.stdin, "utf8");
    }
  });
}

/**
 * Turn an execFile error into a result. The order matters: a maxBuffer overflow
 * also arrives with `killed: true`, so it has to be recognised before the
 * timeout check or a truncated `git log` reads as a hung one.
 */
function describeFailure(error: ExecError, stdout: string, stderr: string): ExecResult {
  const notFound = error.code === "ENOENT";
  const overflowed = error.code === MAX_BUFFER_ERROR;
  const timedOut = !overflowed && error.killed === true;

  return {
    code: resolveCode(error, { notFound, overflowed, timedOut }),
    stdout,
    stderr: stderr === "" ? error.message : stderr,
    timedOut,
    notFound,
  };
}

function resolveCode(
  error: ExecError,
  flags: { notFound: boolean; overflowed: boolean; timedOut: boolean },
): number {
  if (typeof error.code === "number") return error.code;
  if (flags.notFound) return NOT_FOUND_CODE;
  if (flags.overflowed) return OVERFLOW_CODE;
  if (flags.timedOut) return TIMEOUT_CODE;
  return 1;
}

/**
 * The streaming transport for JSONL-emitting providers.
 *
 * A long agent session can write far more event stream than any fixed
 * buffer should hold, and the lines that matter — the session identity,
 * the terminal usage — arrive LAST. Buffering-and-overflowing would kill
 * the process at 8 MiB and lose exactly the facts a paid run must not
 * lose (Codex provider review, high finding 2). So stdout is consumed
 * incrementally and only the load-bearing lines are retained:
 *
 *   - a bounded identity witness for `thread.started` (first usable id,
 *     first conflicting id, and last event), plus the LAST `turn.completed`
 *     and `turn.failed` line
 *   - the LAST `item.completed` line carrying an agent_message
 *
 * each capped per line; everything else is counted and dropped. The
 * result's stdout is the retained lines joined — a synthetic, bounded
 * envelope the parser reads exactly like test fixtures.
 */
const JSONL_LINE_CAP = 64 * 1024;
const JSONL_STDERR_CAP = 64 * 1024;

/** Canonical identity at the transport boundary. Never persist or expose
 * provider framing whitespace as part of a resumable session id. */
function transportSessionId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.trim();
  return id === "" ? null : id;
}

/**
 * Provider replies are nested inside their JSONL envelope. A 64 KiB reply
 * therefore needs appreciably more than 64 KiB on the wire once quotes,
 * backslashes, and control characters are escaped. 512 KiB carries that
 * worst useful case while remaining a hard, per-event memory boundary.
 */
export const JSONL_EVENT_HARD_CAP = 512 * 1024;
const JSONL_OVERFLOW_PREFIX_CAP = 4 * 1024;

type BoundedJsonlLine = {
  /** A view into the framer's reusable buffer; consume it synchronously. */
  prefix: Buffer;
  bytesOriginal: number;
  overflowed: boolean;
  discriminants?: { type: string; itemType: string | null } | null;
  /** An oversized line's last bytes (at most the framer's tail cap), when it keeps one; a view, consume it synchronously. */
  tail?: Buffer;
};

/**
 * Split a byte stream into JSONL records without ever accumulating an
 * unbounded partial line. The callback is synchronous so the same fixed
 * storage can be reused for the next record. Counting the original bytes
 * (rather than JavaScript characters) makes the overflow receipt exact.
 */
function boundedJsonlFramer(
  cap: number,
  onLine: (line: BoundedJsonlLine) => void,
  inspectDiscriminants = false,
  tailCap = 0,
): { push: (chunk: Buffer) => void; finish: () => void } {
  const retained = Buffer.allocUnsafe(cap);
  let retainedBytes = 0;
  let originalBytes = 0;
  let nonWhitespace = false;
  let discriminants = inspectDiscriminants ? jsonlDiscriminants() : null;
  // An oversized line's last tailCap bytes, kept only once the line passes the cap (Claude's result carries its cost
  // after the words that made it too large). Seeded from the retained prefix's end, so it is always the line's true end.
  const tailSize = Math.max(0, Math.min(tailCap, cap));
  const tail = tailSize === 0 ? null : Buffer.allocUnsafe(tailSize);
  let tailBytes = 0;
  let tailSeeded = false;
  const keepTail = (part: Buffer): void => {
    if (tail === null) return;
    if (!tailSeeded) {
      tailSeeded = true;
      tailBytes = retained.copy(tail, 0, retainedBytes - tailSize, retainedBytes);
    }
    if (part.length >= tailSize) {
      tailBytes = part.copy(tail, 0, part.length - tailSize);
      return;
    }
    const keepOld = Math.min(tailBytes, tailSize - part.length);
    tail.copyWithin(0, tailBytes - keepOld, tailBytes);
    tailBytes = keepOld + part.copy(tail, keepOld);
  };

  const append = (part: Buffer): void => {
    discriminants?.push(part);
    const before = originalBytes;
    originalBytes += part.length;
    if (!nonWhitespace) {
      for (const byte of part) {
        if (byte !== 0x09 && byte !== 0x0a && byte !== 0x0d && byte !== 0x20) {
          nonWhitespace = true;
          break;
        }
      }
    }
    if (retainedBytes < cap) {
      retainedBytes += part.copy(retained, retainedBytes, 0, cap - retainedBytes);
    }
    // The bytes up to the cap are in the prefix; only what runs past it moves the tail.
    if (tail !== null && originalBytes > cap) keepTail(before >= cap ? part : part.subarray(cap - before));
  };

  const emit = (): void => {
    onLine({
      prefix: retained.subarray(0, retainedBytes),
      bytesOriginal: originalBytes,
      overflowed: originalBytes > cap,
      ...(discriminants === null ? {} : { discriminants: discriminants.finish() }),
      ...(tail !== null && originalBytes > cap ? { tail: tail.subarray(0, tailBytes) } : {}),
    });
    tailBytes = 0;
    tailSeeded = false;
    retainedBytes = 0;
    originalBytes = 0;
    nonWhitespace = false;
    discriminants = inspectDiscriminants ? jsonlDiscriminants() : null;
  };

  return {
    push(chunk: Buffer): void {
      let start = 0;
      for (;;) {
        const newline = chunk.indexOf(0x0a, start);
        if (newline === -1) {
          append(chunk.subarray(start));
          return;
        }
        append(chunk.subarray(start, newline));
        emit();
        start = newline + 1;
      }
    },
    finish(): void {
      // Match the old `partial.trim() !== ""` rule: a final unterminated
      // whitespace-only record is not an event and needs no receipt.
      if (originalBytes > 0 && nonWhitespace) emit();
    },
  };
}

type StreamOverflowTransport = "codex" | "claude" | "gemini";

function overflowReceiptText(transport: StreamOverflowTransport, line: BoundedJsonlLine): string {
  const rawPrefix = line.prefix.subarray(0, Math.min(line.prefix.length, JSONL_OVERFLOW_PREFIX_CAP));
  return JSON.stringify({
    type: "standing-orders.stream-event-overflow",
    transport,
    message: `The provider emitted a JSONL event larger than the ${JSONL_EVENT_HARD_CAP}-byte safety limit.`,
    eventBytesOriginal: line.bytesOriginal,
    hardCapBytes: JSONL_EVENT_HARD_CAP,
    prefixBytes: rawPrefix.length,
    prefix: rawPrefix.toString("utf8"),
    // The readable prefix can end halfway through a UTF-8 character. This
    // companion is the exact retained byte prefix for forensic evidence.
    prefixBase64: rawPrefix.toString("base64"),
  });
}

function malformedReceiptText(transport: StreamOverflowTransport, line: BoundedJsonlLine): string {
  const rawPrefix = line.prefix.subarray(0, Math.min(line.prefix.length, JSONL_OVERFLOW_PREFIX_CAP));
  return JSON.stringify({
    type: "standing-orders.stream-event-malformed",
    transport,
    message: "The provider emitted malformed JSON for a load-bearing stream event after initialization.",
    eventBytesOriginal: line.bytesOriginal,
    prefixBytes: rawPrefix.length,
    prefix: rawPrefix.toString("utf8"),
    prefixBase64: rawPrefix.toString("base64"),
  });
}

function codexOverflowLine(line: BoundedJsonlLine): string {
  return JSON.stringify({
    type: "turn.failed",
    error: {
      type: "standing-orders.stream-event-overflow",
      message: overflowReceiptText("codex", line),
    },
  });
}

function codexMalformedLine(line: BoundedJsonlLine): string {
  return JSON.stringify({
    type: "turn.failed",
    error: {
      type: "standing-orders.stream-event-malformed",
      message: malformedReceiptText("codex", line),
    },
  });
}

function claudeOverflowLine(line: BoundedJsonlLine): string {
  return JSON.stringify({
    type: "result",
    subtype: "standing-orders-stream-event-overflow",
    is_error: true,
    result: overflowReceiptText("claude", line),
  });
}

/** The status of the line that stands for an event too large to read (invoke.ts refuses the turn on any exit). */
export const STREAM_OVERFLOW_CODE = "standing-orders-stream-event-overflow";
function geminiOverflowLine(line: BoundedJsonlLine): string {
  return JSON.stringify({
    type: "result",
    status: STREAM_OVERFLOW_CODE,
    error: { message: overflowReceiptText("gemini", line) },
  });
}

function geminiMalformedLine(line: BoundedJsonlLine): string {
  return JSON.stringify({
    type: "result",
    status: "standing-orders-stream-event-malformed",
    error: { message: malformedReceiptText("gemini", line) },
  });
}

/**
 * Read only the leading, top-level `type` discriminant from an incomplete
 * JSON object. Provider JSONL dialects put `type` first. Anchoring the match
 * means content later in an oversized event can never spoof classification.
 */
function leadingJsonObjectType(prefix: Buffer): string | null {
  const match = /^\s*\{\s*"type"\s*:\s*"([A-Za-z0-9._-]+)"/.exec(prefix.toString("utf8", 0, Math.min(prefix.length, 256)));
  return match?.[1] ?? null;
}

/** Codex emits `item` immediately after the outer type. Only an agent
 * message is load-bearing; completed command/tool telemetry is droppable. */
function leadingCodexCompletedItemType(prefix: Buffer): string | null {
  const match = /^\s*\{\s*"type"\s*:\s*"item\.completed"\s*,\s*"item"\s*:\s*\{\s*"type"\s*:\s*"([A-Za-z0-9._-]+)"/.exec(
    prefix.toString("utf8", 0, Math.min(prefix.length, 512)),
  );
  return match?.[1] ?? null;
}

function leadingClaudeSystemSubtype(prefix: Buffer): string | null {
  const match = /^\s*\{\s*"type"\s*:\s*"system"\s*,\s*"subtype"\s*:\s*"([A-Za-z0-9._-]+)"/.exec(
    prefix.toString("utf8", 0, Math.min(prefix.length, 512)),
  );
  return match?.[1] ?? null;
}

/** How much of an oversized Claude result's end is kept to read its cost and usage (they follow the words). */
const CLAUDE_RESULT_TAIL_CAP = 64 * 1024;

/** Marks a Claude result whose session cost could not be read: the gateway charges the run's dollar cap instead. */
export const CLAUDE_COST_UNKNOWN = "standing_orders_cost_unknown";

function malformedCodexEventIsLoadBearing(prefix: Buffer): boolean {
  const type = leadingJsonObjectType(prefix);
  if (type === "thread.started" || type === "turn.completed" || type === "turn.failed") return true;
  if (type !== "item.completed") return false;
  const itemType = leadingCodexCompletedItemType(prefix);
  return itemType === null || itemType === "agent_message";
}

function malformedGeminiEventIsLoadBearing(prefix: Buffer): boolean {
  const type = leadingJsonObjectType(prefix);
  // These two records authorize the session and the successful terminal.
  // Malformed messages remain diagnostics only; startup prose, tool traffic,
  // and warnings retain the transport's established noise tolerance.
  return type === "init" || type === "result";
}

export function runStreamJsonl(
  file: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<ExecResult> {
  const childEnv = resolveChildEnv(options);

  return new Promise(resolve => {
    const started = startStream(file, args, options, [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"], childEnv, resolve);
    if (started === null) return;
    const { child, container, attach } = started;

    let startedLine: string | null = null;
    let startedIdentityLine: string | null = null;
    let conflictingStartedLine: string | null = null;
    let startedSessionId: string | null = null;
    let completedLine: string | null = null;
    let failedLine: string | null = null;
    let overflowLine: string | null = null;
    let malformedLine: string | null = null;
    let lastMessage: string | null = null;
    let stderr = "";
    let timedOut = false;
    let notFound = false;
    let inputFailed = false;

    const keep = (framed: BoundedJsonlLine): void => {
      if (framed.overflowed) {
        // Inspect structural keys across the complete byte stream, including
        // keys AFTER discarded command output. Quoted or nested types cannot
        // spoof these discriminants, and malformed/ambiguous input stays red.
        const type = framed.discriminants?.type ?? null;
        if (type !== null && !["thread.started", "turn.completed", "turn.failed", "item.completed"].includes(type)) {
          return;
        }
        if (type === "item.completed") {
          const itemType = framed.discriminants?.itemType;
          if (itemType !== undefined && itemType !== null && ["command_execution", "mcp_tool_call", "web_search", "file_change", "todo_list"].includes(itemType)) return;
        }
        // A load-bearing or unclassifiable hard-cap breach is independently
        // retained as failure. Once those bytes were discarded, a later
        // ordinary message must never turn the run green.
        if (overflowLine === null) overflowLine = codexOverflowLine(framed);
        return;
      }
      const line = framed.prefix.toString("utf8");
      try {
        const event = JSON.parse(line) as Record<string, unknown>;
        const type = String(event["type"] ?? "");
        if (type === "thread.started") {
          // Keep the last init for the existing transport contract and a
          // bounded pair of earlier witnesses so a conflict cannot hide.
          startedLine = line;
          const id = transportSessionId(event["thread_id"]);
          if (id !== null) {
            // Retain only enough events to prove the identity contract:
            // one usable id when the first init was blank, and one conflict.
            if (startedSessionId === null) {
              startedSessionId = id;
              startedIdentityLine = line;
            } else if (id !== startedSessionId && conflictingStartedLine === null) {
              conflictingStartedLine = line;
            }
            if (options.onSessionId !== undefined) {
              try {
                options.onSessionId(id);
              } catch {
                // A registry that cannot be written must not kill the turn.
              }
            }
          }
        } else if (type === "turn.completed") {
          completedLine = line;
        } else if (type === "turn.failed") {
          // Retain failure independently from completion: seeing either at
          // any point is load-bearing, while one slot per kind stays bounded.
          failedLine = line;
        } else if (type === "item.completed") {
          const item = event["item"] as Record<string, unknown> | undefined;
          if (item !== undefined && String(item["type"] ?? "") === "agent_message") {
            lastMessage = line;
          }
        }
        if (options.onStreamEvent !== undefined) {
          try {
            options.onStreamEvent(event);
          } catch {
            // Observational only: a broken listener never touches the run.
          }
        }
      } catch {
        // Startup prose and ordinary malformed telemetry remain ignorable.
        // Once initialization is proven, however, a recognizable control or
        // answer record cannot disappear merely because its JSON was cut.
        if (
          startedLine !== null &&
          malformedLine === null &&
          malformedCodexEventIsLoadBearing(framed.prefix)
        ) {
          malformedLine = codexMalformedLine(framed);
        }
      }
    };

    const framing = boundedJsonlFramer(JSONL_EVENT_HARD_CAP, keep, true);

    const watchdog = streamWatchdog(options, () => {
      timedOut = true;
      if (options.processGroup === true) killGroup(child);
      else child.kill("SIGKILL");
    }, undefined, () => child.pid);

    child.stdout?.on("data", (chunk: Buffer) => {
      watchdog.touch();
      framing.push(chunk);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      watchdog.touch();
      if (stderr.length < JSONL_STDERR_CAP) stderr += chunk.slice(0, JSONL_STDERR_CAP - stderr.length);
    });

    let settled = false;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      watchdog.stop();
      untrackLiveProvider(child);
      framing.finish();
      const lines = [
        startedIdentityLine,
        conflictingStartedLine,
        startedLine,
        completedLine,
        failedLine,
        overflowLine,
        malformedLine,
        lastMessage,
      ]
        .filter((line): line is string => line !== null)
        .filter((line, index, all) => all.indexOf(line) === index);
      const settlement = container === null ? Promise.resolve<boolean | null>(null) : settleContainer(container, options);
      void settlement.then(empty => resolve({
        code: notFound ? NOT_FOUND_CODE : timedOut ? TIMEOUT_CODE : inputFailed ? 1 : attach.failure !== null || empty === false ? CONTAINMENT_REFUSED_CODE : (code ?? 1),
        stdout: lines.join("\n"),
        stderr: empty === false ? `${stderr}\nNative process containment could not prove all descendants exited.`.trim() : attach.failure !== null && stderr === "" ? attach.failure : stderr,
        timedOut,
        notFound,
        ...containmentOf(container, empty, attach.failure),
      }));
    };

    // A failed spawn fires 'error' and may never fire 'close' — both routes
    // settle, exactly once.
    child.on("error", error => {
      notFound = (error as NodeJS.ErrnoException).code === "ENOENT";
      if (stderr === "") stderr = String(error);
      finish(null);
    });
    child.on("close", code => finish(code));
    drainPipesAfterExit(child, () => { stderr = `${stderr}\n${PIPES_HELD_NOTE}`.trim(); });
    if (options.stdin !== undefined && child.stdin !== null) {
      // Even an exit-0 child cannot prove a review if prompt delivery failed.
      // Handle EPIPE without crashing the supervisor, then wait for close.
      child.stdin.on("error", error => {
        inputFailed = true;
        stderr = `review prompt input failed: ${String(error)}`.slice(0, JSONL_STDERR_CAP);
        if (options.processGroup === true) killGroup(child);
        else child.kill("SIGKILL");
      });
      child.stdin.end(options.stdin, "utf8");
    }

  });
}

/**
 * The streaming transport for gemini's stream-json dialect (Phase 3 D1/A7).
 *
 * Retention: a bounded `init` identity witness (the first init signal, first
 * usable session id, and first conflicting id), the FIRST
 * `severity:"error"` error event (diagnostics),
 * the LAST `result` event (tokens + structural status), and the assistant's
 * text — which gemini emits only as many `message` delta lines — ASSEMBLED
 * into one line of a dedicated internal schema the real CLI cannot emit:
 *
 *   {"type":"synthetic_message","content":"...","truncated":true?}
 *
 * Assembly rules (round-3 f9): only `role:"assistant"` events with
 * `delta === true` concatenate; a non-delta assistant message REPLACES the
 * buffer (full-message semantics); non-string content is dropped; the cap
 * is enforced on the SERIALIZED UTF-8 BYTES of the complete synthetic line
 * (marker included), so it can never violate the runner's own line
 * discipline. A tool_result the CLI's policy refused is kept as one
 * `toolroll.denied` line naming the tools. Everything else — user echoes,
 * tool_use, tool_result,
 * warnings — is dropped. Timeout, process-group, kill, and spawn
 * semantics match `runStreamJsonl`.
 */
/** The kept line naming the tools Gemini's own policy refused; geminiParse (provider.ts) reads it. */
export const GEMINI_DENIED_TYPE = "toolroll.denied";
const GEMINI_DENIED_CAP = 8;
const GEMINI_TOOL_NAMES_CAP = 512;
/** Gemini CLI's refusal as a whole stderr line and nothing else: its exact words (packages/core policy.ts), with at most
 * an "Error:" lead. The same words quoted or explained inside other text never count; its tool_result is the main
 * signal. The tool's name is read whole; how much of it shows is the message's business. */
const GEMINI_STDERR_DENIAL = /^(?:Error:\s*)?Tool execution (?:for "([^"\n]+)" )?denied by policy\.$/;
const STDERR_LINE_CAP = 64 * 1024;
export function geminiStderrDenial(line: string): string | null {
  const match = GEMINI_STDERR_DENIAL.exec(line.trim());
  return match === null ? null : match[1] ?? "a tool";
}

export function runGeminiStreamJsonl(
  file: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<ExecResult> {
  const childEnv = resolveChildEnv(options);

  return new Promise(resolve => {
    const started = startStream(file, args, options, ["ignore", "pipe", "pipe"], childEnv, resolve);
    if (started === null) return;
    const { child, container, attach } = started;

    let initLine: string | null = null;
    let initIdentityLine: string | null = null;
    let conflictingInitLine: string | null = null;
    let initSessionId: string | null = null;
    let errorLine: string | null = null;
    let resultLine: string | null = null;
    let message = "";
    let messageTruncated = false;
    let stderr = "";
    let timedOut = false;
    let notFound = false;
    let overflowLine: string | null = null;
    let malformedLine: string | null = null;
    // Tools the CLI's own policy refused (tool_result error type "policy_violation"), named by their tool_use.
    const toolNames = new Map<string, string>();
    const denied: string[] = [];
    const noteDenied = (tool: string): void => { if (denied.length < GEMINI_DENIED_CAP) denied.push(tool); };
    // Its stderr refusal lines are read as they come, so the 64 KiB stderr cap can't hide one.
    let stderrCarry = "";
    const readStderrDenials = (text: string, final: boolean): void => {
      const lines = (stderrCarry + text).split("\n");
      stderrCarry = final ? "" : lines.pop() ?? "";
      // A line still open past the cap is read as it stands (so a long tool name isn't lost), then dropped.
      if (stderrCarry.length > STDERR_LINE_CAP) { lines.push(stderrCarry); stderrCarry = ""; }
      for (const one of lines) { const tool = geminiStderrDenial(one); if (tool !== null) noteDenied(tool.slice(0, 256)); }
    };

    const keep = (framed: BoundedJsonlLine): void => {
      if (framed.overflowed) {
        const type = leadingJsonObjectType(framed.prefix);
        // Tool plumbing is never a terminal or answer. All load-bearing and
        // unknown oversized events latch a terminal protocol failure so a
        // later small success cannot hide discarded provider bytes.
        // An oversized tool_result is passed over only when its prefix shows it succeeded; one that may have been a
        // refusal (an error, or status not yet seen) fails closed. Its call's name is retired either way.
        const head = framed.prefix.toString("utf8");
        const unreadResult = type === "tool_result" && !/^\{[^{}]*"status"\s*:\s*"success"/.test(head);
        if (type === "tool_result") { const id = /"tool_id"\s*:\s*"([^"\\]{1,256})"/.exec(head)?.[1]; if (id !== undefined) toolNames.delete(id); }
        if ((type !== "tool_use" && type !== "tool_result") || unreadResult) {
          if (overflowLine === null) overflowLine = geminiOverflowLine(framed);
        }
        return;
      }
      const line = framed.prefix.toString("utf8");
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(line) as Record<string, unknown>;
      } catch {
        if (
          initLine !== null &&
          malformedLine === null &&
          malformedGeminiEventIsLoadBearing(framed.prefix)
        ) {
          malformedLine = geminiMalformedLine(framed);
        }
        return; // startup prose and non-load-bearing malformed noise are dropped
      }
      if (event === null || typeof event !== "object") return;
      const type = String(event["type"] ?? "");
      if (type === "init") {
        if (initLine === null) initLine = line;
        const id = transportSessionId(event["session_id"]);
        let identityWitness = false;
        if (id !== null) {
          if (initSessionId === null) {
            initSessionId = id;
            initIdentityLine = line;
            identityWitness = true;
          } else if (id !== initSessionId && conflictingInitLine === null) {
            conflictingInitLine = line;
            identityWitness = true;
          }
          if (identityWitness && options.onSessionId !== undefined) {
            try {
              options.onSessionId(id);
            } catch {
              // A registry that cannot be written must not kill the turn.
            }
          }
        }
      } else if (type === "result") {
        resultLine = line; // last one wins
      } else if (type === "tool_use") {
        const id = event["tool_id"], name = event["tool_name"];
        if (typeof id === "string" && id.length <= 256 && typeof name === "string" && toolNames.size < GEMINI_TOOL_NAMES_CAP) toolNames.set(id, name.slice(0, 256));
      } else if (type === "tool_result") {
        const error = event["error"];
        const id = event["tool_id"];
        const name = typeof id === "string" ? toolNames.get(id) : undefined;
        if (typeof id === "string") toolNames.delete(id);
        if (error !== null && typeof error === "object" && (error as Record<string, unknown>)["type"] === "policy_violation") noteDenied(name ?? "a tool");
      } else if (type === "error") {
        if (errorLine === null && String(event["severity"] ?? "") === "error") errorLine = line;
      } else if (type === "message" && String(event["role"] ?? "") === "assistant") {
        const content = event["content"];
        if (typeof content !== "string") return; // non-string content: dropped
        if (event["delta"] === true) {
          if (!messageTruncated) {
            message += content;
            if (Buffer.byteLength(message, "utf8") > JSONL_LINE_CAP) messageTruncated = true;
          }
        } else {
          // A full (non-delta) assistant message replaces the buffer.
          message = content;
          messageTruncated = Buffer.byteLength(message, "utf8") > JSONL_LINE_CAP;
        }
      }
      if (options.onStreamEvent !== undefined) {
        try {
          options.onStreamEvent(event);
        } catch {
          // Observational only: a broken listener never touches the run.
        }
      }
    };

    const framing = boundedJsonlFramer(JSONL_EVENT_HARD_CAP, keep);

    const watchdog = streamWatchdog(options, () => {
      timedOut = true;
      if (options.processGroup === true) killGroup(child);
      else child.kill("SIGKILL");
    }, undefined, () => child.pid);

    child.stdout?.on("data", (chunk: Buffer) => {
      watchdog.touch();
      framing.push(chunk);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      watchdog.touch();
      readStderrDenials(chunk, false);
      if (stderr.length < JSONL_STDERR_CAP) stderr += chunk.slice(0, JSONL_STDERR_CAP - stderr.length);
    });

    let settled = false;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      watchdog.stop();
      untrackLiveProvider(child);
      framing.finish();
      readStderrDenials("", true);
      const lines: string[] = [initLine, initIdentityLine, conflictingInitLine]
        .filter((line): line is string => line !== null)
        .filter((line, index, all) => all.indexOf(line) === index);
      if (errorLine !== null) lines.push(errorLine);
      if (message !== "") lines.push(syntheticMessageLine(message, messageTruncated));
      if (denied.length > 0) lines.push(JSON.stringify({ type: GEMINI_DENIED_TYPE, tools: denied }));
      if (resultLine !== null) lines.push(resultLine);
      // Keep the overflow last: gemini's contract is last-result-wins, and
      // no later small event may erase evidence that a record was discarded.
      if (overflowLine !== null) lines.push(overflowLine);
      // A recognizable, malformed terminal is just as conclusive as an
      // oversized one. Keep it last so last-result-wins cannot erase it.
      if (malformedLine !== null) lines.push(malformedLine);
      const settlement = container === null ? Promise.resolve<boolean | null>(null) : settleContainer(container, options);
      void settlement.then(empty => resolve({
        code: notFound ? NOT_FOUND_CODE : timedOut ? TIMEOUT_CODE : attach.failure !== null || empty === false ? CONTAINMENT_REFUSED_CODE : (code ?? 1),
        stdout: lines.join("\n"),
        stderr: empty === false ? `${stderr}\nNative process containment could not prove all descendants exited.`.trim() : attach.failure !== null && stderr === "" ? attach.failure : stderr,
        timedOut,
        notFound,
        ...containmentOf(container, empty, attach.failure),
      }));
    };

    child.on("error", error => {
      notFound = (error as NodeJS.ErrnoException).code === "ENOENT";
      if (stderr === "") stderr = String(error);
      finish(null);
    });
    child.on("close", code => finish(code));
    drainPipesAfterExit(child, () => { stderr = `${stderr}\n${PIPES_HELD_NOTE}`.trim(); });
  });
}

/** What runAcpSession needs beyond a process: the conversation's terms (acp-client.ts). */
export type AcpRun = {
  /** Hold the agent behind a stdin gate until onSpawn records its process identity. */
  startGate?: boolean;
  prompt: string;
  model: string;
  /** Optional sealed native reasoning/thinking effort. */
  effort?: EffortLevel | null;
  /** Optional organisation policy model allowlist enforced on the exact resolved wire model id. */
  allowedModels?: readonly string[] | null;
  /** The agent's name and version as its attestation recorded them; the handshake must say the same. */
  expect: { name: string; version: string } | null;
  /** Optional ACP `authenticate` methodId to run after `initialize` (e.g. `"oauth-personal"` for Antigravity). */
  authMethod?: string | null;
  /** Handed the conversation's controls once it starts (the conformance probe cancels with it). */
  onControl?: (control: AcpControl) => void;
  /** Each handshake step's deadline (ACP_HANDSHAKE_MS unless a test shortens it). */
  handshakeMs?: number;
  /** Each shutdown step's wait (ACP_SHUTDOWN_MS unless a test shortens it). */
  shutdownMs?: { close: number; eof: number; term: number };
  /** How long the agent's pipes may stay open after it exits (ACP_PIPES_AFTER_EXIT_MS unless a test shortens it). */
  pipesAfterExitMs?: number;
  /** The launch's project tools, offered at session/new or session/load (project-tools.ts acpToolArgs). */
  mcpOffer?: AcpMcpOffer;
  /** When non-null, continue this prior session through `session/load` (only when `initialize` advertises `loadSession`). */
  resumeSession?: string | null;
  /** Optional run clock & limits (rm-158): appends a live `[Run status: ...]` block to each new `session/prompt`. */
  budget?: AgentBudgetClock;
};

/** What a caller (the conformance check) may do with a running ACP conversation. */
export type AcpControl = {
  /** Ask the agent to stop the prompt in flight; unanswered within `deadlineMs`, the agent is stopped and the
   * conversation fails (a check's cancel must be answered in time). */
  cancel: (deadlineMs?: number) => void;
  /** End the conversation now, for a person's stop (a Direct Chat turn, acp-turn.ts): a prompt in flight is cancelled and
   * the agent gets `graceMs` to answer it and leave before it is killed; anything earlier (the handshake) is killed at
   * once, so no prompt is sent after a stop. Its process group is settled as at every other ending. */
  stop: (graceMs: number) => void;
  /** A fresh, plane-side reading, now, of what the agent itself started and is still running: the live (never zombie)
   * processes beneath the agent's own process — below any wrapper the fence put around it — with their process
   * groups. Null when it can't be read here (Windows). */
  liveDescendants: () => { pid: number; group: number }[] | null;
};

type ProcessRow = { pid: number; parent: number; group: number; state: string; name: string };

/** One process listing: ids, group, state and command name only (never arguments — they can carry a brief). */
function processRows(): ProcessRow[] | null {
  try {
    return execFileSync("/bin/ps", ["-axo", "pid=,ppid=,pgid=,stat=,comm="], { encoding: "utf8", timeout: 2_000, maxBuffer: 8 * 1024 * 1024, env: withoutLeadTokenEnv(process.env) })
      .split("\n").flatMap(line => {
        const parts = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
        return parts === null ? [] : [{ pid: Number(parts[1]), parent: Number(parts[2]), group: Number(parts[3]), state: parts[4]!, name: parts[5]!.trim() }];
      });
  } catch {
    return null;
  }
}

/**
 * What the agent started and is still running: from `root` (the spawned process — the agent itself, or a fence
 * wrapper around it), down to the agent's own process (the first whose command is the agent's launch, `names`), then
 * every live, non-zombie process beneath it, with its group. The agent itself and any wrapper are never counted.
 */
function liveUnderAgent(root: number, names: readonly string[], rootIsWrapper = false): { pid: number; group: number }[] | null {
  const rows = processRows();
  if (rows === null) return null;
  const children = new Map<number, ProcessRow[]>();
  for (const row of rows) children.set(row.parent, [...(children.get(row.parent) ?? []), row]);
  const self = rows.find(row => row.pid === root);
  const named = (row: ProcessRow) => agentNamed(row, names);
  // The agent: the root when it is the agent (macOS sandbox-exec execs in place), else the first named descendant.
  // On Linux the root is the sandbox launch helper (sandbox-launch.ts, itself node): never taken for the agent.
  let agent: number | null = !rootIsWrapper && self !== undefined && named(self) ? root : null;
  const pending = [...(children.get(root) ?? [])];
  while (agent === null && pending.length > 0) {
    const row = pending.shift()!;
    if (named(row)) agent = row.pid;
    else pending.push(...(children.get(row.pid) ?? []));
  }
  if (agent === null) return [];
  const found: { pid: number; group: number }[] = [];
  const below = [...(children.get(agent) ?? [])];
  while (below.length > 0) {
    const row = below.pop()!;
    if (!row.state.startsWith("Z")) found.push({ pid: row.pid, group: row.group });
    below.push(...(children.get(row.pid) ?? []));
  }
  return found;
}

/** The program a Linux process runs (its /proc exe), or null: elsewhere, or unreadable. */
function linuxProgramOf(pid: number): string | null {
  if (process.platform !== "linux") return null;
  try { return readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, "").split("/").pop() || null; } catch { return null; }
}

/**
 * Whether a listed process is the agent's launch (`names`): by its listed name, or on Linux by the program it runs,
 * since a listing there shows the main thread's name, which Node 24 sets to "MainThread".
 */
/** A shell interpreter line: `#!/bin/sh`, `#!/bin/bash`, `#!/usr/bin/env zsh`, … */
const SHELL_SHEBANG = /^#!\s*(?:\/usr\/bin\/env\s+)?(?:\/(?:usr\/)?(?:local\/)?bin\/)?(?:sh|bash|zsh|dash|ksh)(?:\s|$)/;
/** A line whose command is `exec <absolute path>`, after optional `NAME=value` assignments. */
const EXEC_LINE = /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"\n$`\\]*"|'[^'\n]*'|[^\s"'$`\\;&|]*)\s+)*exec\s+(?:"(\/[^"\n$`\\]+)"|'(\/[^'\n]+)'|(\/[^\s"'$`\\;&|<>()]+))(?=\s|$)/;

/**
 * The program a small shell wrapper hands its process to: a regular file (never followed through a symlink, never a
 * FIFO) of at most 4 KiB, starting with a shell `#!`, whose one command line is `exec <complete absolute path>` —
 * Homebrew's cask wrappers: `exec "/opt/homebrew/Caskroom/…/antigravity" "$@"`. Null for anything else.
 */
export function execTargetOf(path: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 4096) return null;
    const buffer = Buffer.alloc(4097);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    if (read > 4096) return null;
    const lines = buffer.subarray(0, read).toString("utf8").split("\n");
    if (!SHELL_SHEBANG.test(lines[0] ?? "")) return null;
    // Exactly one command line, and it is the exec: anything more (a heredoc, a multi-line string, a second
    // command) is shell structure this reader doesn't parse, so it names nothing.
    const commands = lines.slice(1).filter(line => line.trim() !== "" && !/^\s*#/.test(line));
    if (commands.length !== 1) return null;
    const match = EXEC_LINE.exec(commands[0]!);
    return match === null ? null : (match[1] ?? match[2] ?? match[3] ?? null);
  } catch { return null; } finally { if (fd !== null) try { closeSync(fd); } catch { /* closed */ } }
}

export function agentNamed(row: { pid: number; name: string }, names: readonly string[], programOf: (pid: number) => string | null = linuxProgramOf): boolean {
  if (names.some(name => row.name === name || row.name.endsWith(`/${name}`))) return true;
  const program = programOf(row.pid);
  return program !== null && names.includes(program);
}

/** How long each shutdown step waits: session/close's answer, then exit after stdin closes, then exit after SIGTERM. */
export const ACP_SHUTDOWN_MS = { close: 2_000, eof: 5_000, term: 5_000 } as const;
/** How long each handshake step (initialize, session/new, choosing the model) may take before the agent is stopped. */
export const ACP_HANDSHAKE_MS = 30_000;
/** After the agent itself has exited, how long its pipes may stay open (a descendant holding them) before they are closed. */
export const ACP_PIPES_AFTER_EXIT_MS = 5_000;

/** SIGTERM the child's process group (POSIX) or the child alone; a container's own stop is the forced one, later. */
function termGroup(child: import("node:child_process").ChildProcess): void {
  const pid = child.pid;
  try {
    if (pid !== undefined && process.platform !== "win32") process.kill(-pid, "SIGTERM");
    else child.kill("SIGTERM");
  } catch {
    // Already gone.
  }
}

/**
 * One ACP build conversation over the agent's stdio (docs/plans/acp-adapter.md § Gateway, runner, custody). The
 * conversation itself is acp-client.ts; this owns the process: the same contained spawn, ownership, descendant
 * observation, container settlement and watchdog every other runner uses, with both clocks at once.
 *
 * After the prompt is answered it shuts the agent down in bounded steps — session/close (when offered), stdin EOF,
 * SIGTERM to the group, then the forced kill — and returns only when the process has settled, so the gateway's
 * witness records the real exit. A protocol failure kills at once. A stop, from the gateway's stop watch, kills at
 * any step. The result's stdout is the conversation's retained record, never the agent's stream; its code is 0 only
 * when the prompt was answered end_turn and the agent then exited cleanly or on our own signal.
 */
export function runAcpSession(
  file: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<ExecResult> {
  const acp = options.acp;
  if (acp === undefined) return Promise.resolve({ code: CONTAINMENT_REFUSED_CODE, stdout: "", stderr: "an ACP run needs its conversation terms", timedOut: false, notFound: false });
  const childEnv = resolveChildEnv(options);

  return new Promise(resolve => {
    const started = acp.startGate === true
      ? startStream("/bin/sh", ["-c", 'IFS= read -r turn_gate || exit 125; [ "$turn_gate" = start ] || exit 125; exec "$@"', "toolroll-chat-gate", file, ...args], options, ["pipe", "pipe", "pipe"], childEnv, resolve)
      : startStream(file, args, options, ["pipe", "pipe", "pipe"], childEnv, resolve);
    if (started === null) return;
    const { child, container, attach } = started;
    if (acp.startGate === true) child.stdin?.write("start\n");

    const acpBudget = acp.budget;
    const liveStatus = acpBudget === undefined
      ? undefined
      : () => {
          const elapsedMs = Math.max(0, Date.now() - acpBudget.startedAtMs);
          return formatLiveBudgetStatus({
            elapsedMs,
            ...(acpBudget.timeoutMs !== undefined ? { remainingMs: Math.max(0, acpBudget.timeoutMs - elapsedMs) } : {}),
            ...(acpBudget.idleTimeoutMs !== undefined ? { idleTimeoutMs: acpBudget.idleTimeoutMs } : {}),
            ...(acpBudget.maxTurns !== undefined ? { maxSteps: acpBudget.maxTurns, stepLabel: "Turn" as const } : {}),
            ...(acpBudget.startingRemainingBudgetUsd !== undefined
              ? { remainingBudgetUsd: acpBudget.startingRemainingBudgetUsd }
              : acpBudget.maxBudgetUsd !== undefined ? { maxBudgetUsd: acpBudget.maxBudgetUsd } : {}),
          });
        };
    const conversation = createAcpConversation({ cwd: options.cwd ?? process.cwd(), prompt: acp.prompt, model: acp.model, ...(acp.effort == null ? {} : { effort: acp.effort }), ...(acp.allowedModels == null ? {} : { allowedModels: acp.allowedModels }), expect: acp.expect, authMethod: acp.authMethod ?? null, ...(acp.mcpOffer === undefined ? {} : { mcpOffer: acp.mcpOffer }), ...(acp.resumeSession == null ? {} : { resumeSession: acp.resumeSession }), ...(liveStatus === undefined ? {} : { liveStatus }) });
    // The agent's own process, as a listing names it: the launched file, or the script a pinned interpreter runs.
    const launched = [file, ...args.slice(0, 2)].filter(one => one.startsWith("/"));
    // A wrapper script that execs the real program (Homebrew's cask wrappers: agy execs `antigravity`) shows in a
    // listing under that program's name, so the program it hands off to counts as the agent too.
    const agentNames = [...new Set([...launched, ...launched.flatMap(one => { const target = execTargetOf(one); return target === null ? [] : [target]; })]
      .map(one => one.split("/").pop()!).filter(one => one !== ""))];
    let stderr = "";
    let timedOut = false;
    let notFound = false;
    let settled = false;
    let shuttingDown = false;
    /** The signals the plane itself sent after the prompt was answered, by its own shutdown ladder: an exit by one of
     * those is clean. A stop or a timeout kills through other roads and never sets these. */
    let termAfterTerminal = false;
    let killAfterTerminal = false;
    /** How the process came to end, for the record: on its own (before or after stdin closed), or by our signal. */
    let endedBy: "self" | "eof" | "term" | "kill" | "error" = "self";
    let announced: string | null = null;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const later = (ms: number, fn: () => void) => { const timer = setTimeout(fn, ms); timer.unref?.(); timers.push(timer); };

    const write = (lines: readonly string[]): void => {
      for (const one of lines) {
        if (child.stdin === null || child.stdin.destroyed || child.stdin.writableEnded) return;
        try { child.stdin.write(`${one}\n`); } catch { /* the agent closed its stdin: its exit decides */ }
      }
    };
    const forceKill = (): void => {
      endedBy = "kill";
      if (options.processGroup === true) killGroup(child);
      else child.kill("SIGKILL");
    };
    /** Each handshake step has its own deadline, beside the run's hard clock. The quiet limit starts with the prompt:
     * until then it would count how long this computer took to start the agent. */
    let handshakePhase: string | null = null;
    const shakingHands = (): boolean => ["initialize", "authenticate", "session", "model", "effort"].includes(conversation.phase());
    const armHandshake = (): void => {
      const phase = conversation.phase();
      if (phase === handshakePhase || !shakingHands()) return;
      handshakePhase = phase;
      const limit = acp.handshakeMs ?? ACP_HANDSHAKE_MS;
      later(limit, () => {
        if (settled || conversation.phase() !== phase) return;
        const stepName = phase === "initialize" ? "initialize" : phase === "authenticate" ? "authenticate" : phase === "session" ? (acp.resumeSession ? "session/load" : "session/new") : phase === "effort" ? "the effort choice" : "the model choice";
        conversation.refuse(`the agent took more than ${limit / 1000} s to answer ${stepName}`);
        forceKill();
      });
    };
    const exited = (): boolean => child.exitCode !== null || child.signalCode !== null;
    const shutdownMs = acp.shutdownMs ?? ACP_SHUTDOWN_MS;
    const shutdown = (): void => {
      if (shuttingDown) return;
      shuttingDown = true;
      if (conversation.phase() === "failed") { forceKill(); return; }
      const endInput = () => {
        if (exited()) return;
        try { child.stdin?.end(); } catch { /* gone */ }
        endedBy = "eof";
        later(shutdownMs.eof, () => {
          if (exited()) return;
          termAfterTerminal = conversation.phase() === "ended";
          endedBy = "term";
          termGroup(child);
          later(shutdownMs.term, () => {
            if (exited()) return;
            killAfterTerminal = conversation.phase() === "ended";
            forceKill();
          });
        });
      };
      const close = conversation.close();
      if (close.length === 0) { endInput(); return; }
      write(close);
      const started = Date.now();
      const waitClose = () => {
        if (conversation.closeAnswered() || Date.now() - started >= shutdownMs.close || exited()) endInput();
        else later(50, waitClose);
      };
      waitClose();
    };

    const onLine = (framed: BoundedJsonlLine): void => {
      if (settled) return;
      // The agent has exited and answered: this is another writer on its output.
      if (framed.overflowed && exited() && conversation.phase() === "ended") return;
      armHandshake();
      const reaction = framed.overflowed
        ? (conversation.refuse("the agent wrote a line too long to read"), { send: [], live: [] })
        : conversation.receive(framed.prefix.toString("utf8"), exited());
      write(reaction.send);
      const id = conversation.sessionId();
      if (id !== null && announced === null) {
        announced = id;
        try { options.onSessionId?.(id); } catch { /* a registry that cannot be written must not kill the turn */ }
      }
      for (const update of reaction.live) {
        try { options.onStreamEvent?.({ acp: update }); } catch { /* observational only */ }
      }
      const phase = conversation.phase();
      if (phase === "failed" || phase === "ended") shutdown();
      else armHandshake();
    };
    const framing = boundedJsonlFramer(ACP_LINE_CAP, onLine);

    const watchdog = streamWatchdog(options, () => {
      timedOut = true;
      forceKill();
    }, undefined, () => child.pid, true);
    const heard = (): void => { if (!shakingHands()) watchdog.touch(); };

    child.stdout?.on("data", (chunk: Buffer) => {
      // Read first: the answer that ends the handshake starts the quiet limit.
      framing.push(chunk);
      heard();
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      heard();
      if (stderr.length < JSONL_STDERR_CAP) stderr += chunk.slice(0, JSONL_STDERR_CAP - stderr.length);
    });
    child.stdin?.on("error", () => { /* EPIPE: the agent's exit decides */ });

    write(conversation.start());
    armHandshake();
    try {
      acp.onControl?.({
        cancel: (deadlineMs?: number) => {
          write(conversation.cancel());
          if (deadlineMs !== undefined) later(deadlineMs, () => {
            if (settled || conversation.terminal() !== null) return;
            conversation.refuse(`the agent didn't answer the cancel within ${Math.round(deadlineMs / 1000)} s`);
            forceKill();
          });
        },
        stop: (graceMs: number) => {
          if (settled || exited()) return;
          if (conversation.phase() !== "prompt") { forceKill(); return; }
          write(conversation.cancel());
          later(graceMs, () => { if (!settled && !exited()) forceKill(); });
        },
        liveDescendants: () => process.platform === "win32" ? null : exited() || child.pid === undefined ? [] : liveUnderAgent(child.pid, agentNames, child.spawnargs.some(arg => arg.endsWith("sandbox-launch.js"))),
      });
    } catch { /* the caller's own failure */ }

    // The moment the agent itself exits, what it left in its own group ends with it — not at "close", which a
    // descendant holding the agent's pipes can postpone forever; and if those pipes are still open shortly after, they
    // are closed, so settlement never waits on a stray. Escaped groups are the custody observer's, as for every runner.
    let leftover = false;
    child.on("exit", () => {
      if (options.processGroup === true && container === null && child.pid !== undefined && process.platform !== "win32") {
        try { process.kill(-child.pid, 0); leftover = true; } catch { leftover = false; }
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* none left */ }
      }
      later(acp.pipesAfterExitMs ?? ACP_PIPES_AFTER_EXIT_MS, () => {
        if (settled) return;
        for (const pipe of child.stdio) { try { pipe?.destroy(); } catch { /* gone */ } }
      });
    });

    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      // The last record, even one with no newline after it, is read before anything is decided.
      framing.finish();
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      watchdog.stop();
      untrackLiveProvider(child);
      // Whatever the agent started in its own group and left running ends with it (a group id can't be reused while any
      // member lives, so this reaches only what it left). Escaped groups are the custody observer's, as for every runner.
      const terminal = conversation.terminal();
      const answered = terminal !== null && "stopReason" in terminal && terminal.stopReason === "end_turn" && conversation.failure() === null;
      // A clean exit after the answer, or an exit by the plane's own post-answer signal (its shutdown ladder's SIGTERM,
      // then SIGKILL), is success; anything else — a stop, a timeout, another signal — is its code.
      const ownSignal = (termAfterTerminal && (signal === "SIGTERM" || code === 143)) || (killAfterTerminal && (signal === "SIGKILL" || code === 137));
      const exitCode = answered && !timedOut && (code === 0 || ownSignal) ? 0 : (code ?? 1);
      const settlement = container === null ? Promise.resolve<boolean | null>(null) : settleContainer(container, options);
      void settlement.then(empty => resolve({
        code: notFound ? NOT_FOUND_CODE : timedOut ? TIMEOUT_CODE : attach.failure !== null || empty === false ? CONTAINMENT_REFUSED_CODE : exitCode,
        // The runner's own account of the ending rides last: a type no agent can emit.
        stdout: `${conversation.retained()}${JSON.stringify({ type: "acp.exit", how: endedBy, leftover: leftover || empty === false, timedOut })}\n`,
        stderr: empty === false ? `${stderr}\nNative process containment could not prove all descendants exited.`.trim() : attach.failure !== null && stderr === "" ? attach.failure : stderr,
        timedOut,
        notFound,
        ...containmentOf(container, empty, attach.failure),
      }));
    };

    child.on("error", error => {
      endedBy = "error";
      notFound = (error as NodeJS.ErrnoException).code === "ENOENT";
      if (stderr === "") stderr = String(error);
      finish(null, null);
    });
    child.on("close", (code, signal) => finish(code, signal));
  });
}

const TRUNCATION_MARKER = "…[truncated]";

/**
 * One serialized synthetic line, guaranteed ≤ JSONL_LINE_CAP in UTF-8
 * bytes — the trim loop measures the COMPLETE serialized line (escaping
 * and marker included), so pathological escaping cannot smuggle it past
 * the cap (round-3 f9).
 */
function syntheticMessageLine(content: string, truncated: boolean): string {
  let body = content;
  let marked = truncated;
  for (;;) {
    const line = JSON.stringify(
      marked
        ? { type: "synthetic_message", content: body + TRUNCATION_MARKER, truncated: true }
        : { type: "synthetic_message", content: body },
    );
    const over = Buffer.byteLength(line, "utf8") - JSONL_LINE_CAP;
    if (over <= 0) return line;
    marked = true;
    // Cut at least the overage in UTF-16 units; the loop re-measures.
    const cut = Math.max(1, over);
    body = body.slice(0, Math.max(0, body.length - cut));
  }
}

/**
 * The streaming transport for claude's stream-json dialect (arc 1).
 *
 * Same rationale as `runStreamJsonl`: a long agent session writes far more
 * event stream than any fixed buffer should hold, and the line that matters
 * — the terminal result carrying session, usage, and dollars — arrives
 * LAST. The 8 MiB buffered kill would destroy exactly that accounting
 * envelope, so stdout is consumed incrementally and only the load-bearing
 * lines are retained:
 *
 *   - a bounded identity witness for `system`/`init`: the first init signal,
 *     the first usable session id, and one conflicting id
 *   - the FIRST primary `result` event, selected STRUCTURALLY (finding 10;
 *     stream-scope.ts `primaryResultEvent`): top-level, and origin absent or
 *     `origin.kind === "human"` — an allowlist, so a subagent's or background
 *     task's result (or any future origin kind) can never be mistaken for the
 *     main query's accounting. Later results are dropped. A subagent's init
 *     never enters the identity witness.
 *
 * The result's stdout is the retained lines joined — a synthetic, bounded
 * envelope `claudeParse` reads exactly like test fixtures. Timeout,
 * process-group, kill, and spawn semantics match `runStreamJsonl`.
 */

/** The usage fields Claude reports per message (not per session): a live session's account adds them up. */
const LIVE_SUMMED_USAGE = ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"] as const;

/**
 * A live session's account so far (one main result per turn, checked on Claude Code 2.1.290): the latest result's
 * session, ending, words and cost — `total_cost_usd` is already the session's running total — with the usage token
 * fields and `num_turns`, which count only their own message, added up across every main result. A field that is not
 * a non-negative number adds nothing.
 */
export function cumulativeLiveResult(previous: Record<string, unknown>, latest: Record<string, unknown>): Record<string, unknown> {
  const count = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  const usageOf = (event: Record<string, unknown>): Record<string, unknown> | null =>
    event["usage"] !== null && typeof event["usage"] === "object" && !Array.isArray(event["usage"]) ? event["usage"] as Record<string, unknown> : null;
  const before = usageOf(previous), now = usageOf(latest);
  const usage: Record<string, unknown> = { ...now };
  for (const key of LIVE_SUMMED_USAGE) {
    const a = before === null ? null : count(before[key]), b = now === null ? null : count(now[key]);
    if (a !== null || b !== null) usage[key] = (a ?? 0) + (b ?? 0);
  }
  const turnsBefore = count(previous["num_turns"]), turnsNow = count(latest["num_turns"]);
  return {
    ...latest,
    ...(before === null && now === null ? {} : { usage }),
    ...(turnsBefore === null && turnsNow === null ? {} : { num_turns: (turnsBefore ?? 0) + (turnsNow ?? 0) }),
  };
}

/** This transport can keep stdin open for a live session (RunOptions.liveInput). */
export const STREAM_INPUT = Symbol.for("toolroll.streamInput");
/** Whether a runner declares it keeps stdin open for a live session; an injected runner opts in by carrying the mark. */
export const streamsInput = (runner: unknown): boolean =>
  typeof runner === "function" && (runner as unknown as Record<symbol, unknown>)[STREAM_INPUT] === true;

export function runClaudeStreamJsonl(
  file: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<ExecResult> {
  const childEnv = resolveChildEnv(options);
  const live = options.liveInput ?? null;
  // Both the detached host and the worker persist events. Remove even an echoed token before either sees them.
  const token = childEnv?.["CLAUDE_CODE_OAUTH_TOKEN"];
  const clean = (text: string) => token ? text.replaceAll(token, "[redacted]") : text;
  const overflow = (line: BoundedJsonlLine) => claudeOverflowLine(token ? { ...line, prefix: Buffer.alloc(0) } : line);

  return new Promise(resolve => {
    const started = startStream(file, args, options, [live === null ? "ignore" : "pipe", "pipe", "pipe"], childEnv, resolve);
    if (started === null) return;
    const { child, container, attach } = started;

    let initLine: string | null = null;
    let initIdentityLine: string | null = null;
    let conflictingInitLine: string | null = null;
    /** v140: the first init's model, and the first top-level init naming another (the parser reads them as a conflict:
     * unknown, never one of them). Kept even within one session id. */
    let initModel: string | null = null;
    let initModelLine: string | null = null;
    let modelConflictLine: string | null = null;
    let initSessionId: string | null = null;
    let resultLine: string | null = null;
    let resultOverflowed = false;
    // The run's account: the first main result, or for a live session every main result added up (each oversized
    // one's scanned cost and usage too). Its cost is the highest running total seen; costUnknown when the latest main
    // result's cost could not be read (an oversized one), which only a later readable result can clear.
    let account: Record<string, unknown> | null = null;
    let costUnknown = false;
    let overflowLine: string | null = null;
    let receiptFired = false;
    let stderr = "";
    let timedOut = false;
    let notFound = false;

    // Latch BEFORE invoking (finding 13): a throwing listener has already
    // consumed its one firing, and the stream goes on unharmed.
    const fireReceipt = (): void => {
      if (receiptFired || options.onReceipt === undefined) {
        receiptFired = true;
        return;
      }
      receiptFired = true;
      try {
        options.onReceipt();
      } catch {
        // A receipt that cannot be recorded must not alter the run; the
        // note stays honestly unreceipted and re-attaches later.
      }
    };

    const tally = (event: Record<string, unknown>, line: string | null): void => {
      const before = account;
      account = account === null || live === null ? event : { ...(line === null ? account : {}), ...cumulativeLiveResult(account, event) };
      const cost = event["total_cost_usd"];
      const readable = typeof cost === "number" && Number.isFinite(cost) && cost >= 0;
      // The running total only grows: an earlier, higher total stands (a session's cost is never given back).
      const prior = before?.["total_cost_usd"];
      if (readable && typeof prior === "number" && prior > cost) account = { ...account, total_cost_usd: prior };
      if (line === null) costUnknown = !readable;
      else if (readable) costUnknown = false;
      if (resultOverflowed) return;
      if (line !== null && account === event) resultLine = line;
      else if (line !== null || resultLine !== null) resultLine = JSON.stringify(account);
    };

    const keep = (framed: BoundedJsonlLine): void => {
      if (framed.overflowed) {
        // An oversized result is the first primary candidate and therefore
        // closes the slot fail-closed; an oversized non-result is merely a
        // fallback that a later parseable primary result can supersede.
        // Claude's parser trusts the first primary result. When a line is
        // too large to classify, reserve that first slot fail-closed rather
        // than let a later small result hide emitted bytes we discarded.
        const type = leadingJsonObjectType(framed.prefix);
        if (type !== null && type !== "result") {
          if (type !== "system") return;
          const subtype = leadingClaudeSystemSubtype(framed.prefix);
          if (subtype !== null && subtype !== "init") return;
          // An init too large to inspect may conceal a conflicting session
          // identity. Latch it independently from the primary result so the
          // same event set fails regardless of whether it arrived before or
          // after the terminal, while a normal terminal can still account
          // for the turn's usage.
          if (overflowLine === null) overflowLine = overflow(framed);
          return;
        }
        // Nothing inside an oversized result is trusted: the agent shapes its bytes (tool inputs in permission_denials
        // are real JSON objects), so a planted total_cost_usd or origin could read as genuine. It counts as the main
        // result with an unknown cost, charged at the run's cap, and a live session's input closes.
        const scanned = { primary: true, account: {} as Record<string, unknown> };
        if (live !== null || resultLine === null) tally(scanned.account, null);
        if (resultLine === null) {
          resultLine = overflow(framed);
          resultOverflowed = true;
        } else if (overflowLine === null) overflowLine = overflow(framed);
        // A live session whose main result was too large to read cannot be steered safely: close its input, so the
        // process ends instead of running further turns nobody can account for.
        if (live !== null && scanned.primary) live.close("settled");
        return;
      }
      const line = clean(framed.prefix.toString("utf8"));
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return; // not JSON: not an event; dropped
      }
      if (event === null || typeof event !== "object") return;
      const type = String(event["type"] ?? "");
      // A subagent's init, words and result are not the session's (stream-scope.ts): they never witness its identity,
      // name its session, fire its receipt or stand as its result. They still reach the observers below, which filter
      // for themselves.
      if (type === "system" && String(event["subtype"] ?? "") === "init" && topLevelEvent(event)) {
        if (initLine === null) initLine = line;
        const model = typeof event["model"] === "string" ? event["model"] : null;
        if (model !== null) {
          if (initModel === null) { initModel = model; initModelLine = line; }
          else if (model !== initModel && modelConflictLine === null) modelConflictLine = line;
        }
        const id = transportSessionId(event["session_id"]);
        let identityWitness = false;
        if (id !== null) {
          if (initSessionId === null) {
            initSessionId = id;
            initIdentityLine = line;
            identityWitness = true;
          } else if (id !== initSessionId && conflictingInitLine === null) {
            conflictingInitLine = line;
            identityWitness = true;
          }
          if (identityWitness && options.onSessionId !== undefined) {
            try {
              options.onSessionId(id);
            } catch {
              // A registry that cannot be written must not kill the turn.
            }
          }
        }
      } else if (type === "assistant") {
        // Top-level only (finding 11): assistant events carry no origin;
        // parent_tool_use_id is the correlation field, and a subagent's
        // words prove nothing about the main prompt.
        if (topLevelEvent(event)) fireReceipt();
      } else if (type === "rate_limit_event") {
        // v105: the plan's usage windows, as Claude says them each turn (the Tasks page's limits).
        noteLimits(claudeLimitsOf(event));
      } else if (type === "result" && (resultLine === null || live !== null) && primaryResultEvent(event)) {
        // A live session ends a turn with a result each time: the run's account is the last one, with every main
        // result's usage and turns added up (account). After an oversized main result the retained result stays the
        // fail-closed overflow, but later results still count toward its cost.
        tally(event, line);
        // Fallback receipt (finding 11): a SUCCESSFUL main-query completion
        // entails the prompt ran even if the stream elided assistant
        // events. Error results never fire — startup death is not delivery.
        if (event["is_error"] !== true && String(event["subtype"] ?? "") === "success") fireReceipt();
      }
      if (options.onStreamEvent !== undefined) {
        try {
          options.onStreamEvent(event);
        } catch {
          // Observational only: a broken listener never touches the run.
        }
      }
      // After the run's own bookkeeping: the session may close stdin on this event.
      if (live !== null) live.observe(event);
    };

    // The retained main result as the run's account: an oversized one stays the fail-closed overflow but carries the
    // cost and usage read from it and from later results; a cost that could not be read says so (CLAUDE_COST_UNKNOWN).
    const accountedResultLine = (): string | null => {
      if (resultLine === null || (!resultOverflowed && !costUnknown)) return resultLine;
      const kept = JSON.parse(resultLine) as Record<string, unknown>;
      const counted: Record<string, unknown> = {};
      if (resultOverflowed && account !== null) {
        for (const key of ["total_cost_usd", "usage", "num_turns"] as const) if (account[key] !== undefined) counted[key] = account[key];
      }
      return JSON.stringify({ ...kept, ...counted, ...(costUnknown ? { [CLAUDE_COST_UNKNOWN]: true } : {}) });
    };

    const framing = boundedJsonlFramer(JSONL_EVENT_HARD_CAP, keep, false, CLAUDE_RESULT_TAIL_CAP);

    const watchdog = streamWatchdog(options, () => {
      timedOut = true;
      if (options.processGroup === true) killGroup(child);
      else child.kill("SIGKILL");
    }, live === null ? undefined : () => live.idleLimit(), () => child.pid);

    child.stdout?.on("data", (chunk: Buffer) => {
      watchdog.touch();
      framing.push(chunk);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      watchdog.touch();
      if (stderr.length < JSONL_STDERR_CAP) stderr += chunk.slice(0, JSONL_STDERR_CAP - stderr.length);
    });

    let settled = false;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      watchdog.stop();
      untrackLiveProvider(child);
      framing.finish();
      stderr = clean(stderr);
      live?.detach();
      const lines = [initLine, initIdentityLine, conflictingInitLine, initModelLine, modelConflictLine, accountedResultLine(), overflowLine]
        .filter((one): one is string => one !== null)
        .filter((line, index, all) => all.indexOf(line) === index);
      const settlement = container === null ? Promise.resolve<boolean | null>(null) : settleContainer(container, options);
      void settlement.then(empty => resolve({
        code: notFound ? NOT_FOUND_CODE : timedOut ? TIMEOUT_CODE : attach.failure !== null || empty === false ? CONTAINMENT_REFUSED_CODE : (code ?? 1),
        stdout: lines.join("\n"),
        stderr: empty === false ? `${stderr}\nNative process containment could not prove all descendants exited.`.trim() : attach.failure !== null && stderr === "" ? attach.failure : stderr,
        timedOut,
        notFound,
        ...containmentOf(container, empty, attach.failure),
      }));
    };

    child.on("error", error => {
      notFound = (error as NodeJS.ErrnoException).code === "ENOENT";
      if (stderr === "") stderr = String(error);
      finish(null);
    });
    child.on("close", code => finish(code));
    drainPipesAfterExit(child, () => { stderr = `${stderr}\n${PIPES_HELD_NOTE}`.trim(); });
    if (live !== null && child.stdin !== null) {
      const input = child.stdin;
      // A pipe the child closed (it exited) ends live input; the run settles on the process, as always.
      input.on("error", () => live.detach("input-failed"));
      live.attach({ write: line => { input.write(line, "utf8"); }, end: () => { input.end(); } });
    }
  });
}

(runClaudeStreamJsonl as unknown as Record<symbol, unknown>)[STREAM_INPUT] = true;
