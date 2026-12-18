/** The storage child's bounded IPC protocol. No paths or process arguments are written to logs. */
import { execFileSync, fork, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { setPriority } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { withoutLeadTokenEnv } from "./names.js";
import type { SweepRecord } from "./storage-sweep.js";

export type SweepRequest = { version: 1; databaseFile: string; poolRoot: string | null; tempRoots: string[]; actor: string; at: string; disableCheckpointer?: boolean };
export type SweepExecutor = (request: SweepRequest) => Promise<SweepRecord>;
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const date = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(one => typeof one === "string");

export function sweepRequest(value: unknown): value is SweepRequest {
  return object(value) && value.version === 1 && typeof value.databaseFile === "string" && value.databaseFile !== ":memory:" &&
    (value.poolRoot === null || typeof value.poolRoot === "string") && strings(value.tempRoots) && typeof value.actor === "string" && date(value.at) &&
    (value.disableCheckpointer === undefined || typeof value.disableCheckpointer === "boolean");
}

export function sweepResponse(value: unknown, request: SweepRequest): value is { version: 1; record: SweepRecord } {
  if (!object(value) || value.version !== 1 || !object(value.record)) return false;
  const record = value.record;
  // The one-time clean-up of finished checkouts adds its part, before "checkouts", on the one sweep it runs (checkout-cleanup.ts).
  const once = request.poolRoot !== null && Array.isArray(record.parts) && object(record.parts[2]) && record.parts[2].kind === "finished checkouts";
  const kinds = ["test temp", "orphans", ...(request.poolRoot === null ? [] : [...(once ? ["finished checkouts"] : []), "checkouts"]), "runtimes", "dependencies", "check history"];
  if (!date(record.at) || record.source !== "automatic" || record.actor !== request.actor || !Array.isArray(record.parts) || record.parts.length !== kinds.length) return false;
  return record.parts.every((part: unknown, index: number) => object(part) && part.kind === kinds[index] &&
    [part.count, part.bytes, part.failed].every(n => typeof n === "number" && Number.isSafeInteger(n) && n >= 0) &&
    strings(part.items) && part.items.length <= 20 && part.items.every(item => item.length <= 16_384) &&
    (part.more === undefined || typeof part.more === "boolean") && (part.problem === undefined || (typeof part.problem === "string" && part.problem.length <= 65_536)));
}

export type SweepCompletion = { ok: true; record: SweepRecord } | { ok: false; reason: "failed" | "timeout" | "stopped" };
export type SweepSupervisor = {
  readonly running: boolean;
  start: (request: SweepRequest, complete: (result: SweepCompletion) => void, owner?: object) => boolean;
  stop: (owner?: object) => void;
};
export const SWEEP_TIMEOUT_MS = 20 * 60_000;
export const SWEEP_KILL_GRACE_MS = 5_000;

/** The sweep runs behind everything else: a positive nice and, on macOS, the background CPU and I/O policy. */
export const SWEEP_NICE = 10;
const TASKPOLICY = "/usr/sbin/taskpolicy";

/**
 * How the child enters the background policy on macOS, or null elsewhere (or without taskpolicy): the child runs it on
 * its own pid once Node has started and loaded the sweep, before any sweep work. Everything it starts after that (rm,
 * du, git) inherits the policy. Starting Node itself under it let a busy machine hold the child's start for as long
 * as anything else wanted the CPU, before it had done any of the work the policy is for.
 */
function sweepBackground(pid: number, platform: NodeJS.Platform = process.platform, exists: (path: string) => boolean = existsSync): { file: string; args: string[] } | null {
  return platform === "darwin" && exists(TASKPOLICY) ? { file: TASKPOLICY, args: ["-b", "-p", String(pid)] } : null;
}

/** In the child: the background policy from now on. Without it the sweep still runs, at the nice its parent set. */
export function enterSweepBackground(run: (file: string, args: string[]) => void = (file, args) => { execFileSync(file, args, { stdio: "ignore", timeout: 5_000, env: withoutLeadTokenEnv(process.env) }); }): boolean {
  const command = sweepBackground(process.pid);
  if (command === null) return false;
  try { run(command.file, command.args); return true; } catch { return false; }
}

/**
 * In the child: each write transaction runs out of the background policy (taskpolicy -B on its own pid) and the policy
 * returns after it. Under PRIO_DARWIN_BG the child's commits and their fsyncs are throttled, and a throttled commit
 * holds SQLite's write lock for every other process meanwhile (measured: 0.7 s holds for a few rows). Its scans and the
 * rm/du it starts, outside any transaction, stay in the background. Without taskpolicy (or off macOS) it changes nothing.
 */
export function foregroundWrites(store: { transact: <T>(body: () => T) => T }, run: (file: string, args: string[]) => void = (file, args) => { execFileSync(file, args, { stdio: "ignore", timeout: 5_000, env: withoutLeadTokenEnv(process.env) }); }): void {
  const command = sweepBackground(process.pid);
  if (command === null) return;
  const plain = store.transact.bind(store);
  let depth = 0;
  store.transact = <T>(body: () => T): T => {
    if (depth > 0) return plain(body);
    depth++;
    try { run(command.file, ["-B", "-p", String(process.pid)]); } catch { /* stays in the background: only slower */ }
    try { return plain(body); }
    finally {
      depth--;
      try { run(command.file, command.args); } catch { /* the nice still holds it back */ }
    }
  };
}

/** Only source checkouts need tsx; installed builds use the sibling child and the same Node. */
export function forkSweep(modulePath?: string): ChildProcess {
  const source = import.meta.url.endsWith(".ts");
  const entry = modulePath ?? fileURLToPath(new URL(source ? "./storage-sweep-child.ts" : "./storage-sweep-child.js", import.meta.url));
  const useTsx = modulePath === undefined ? source : modulePath.endsWith(".ts");
  const child = fork(entry, [], {
    execArgv: useTsx ? ["--import", "tsx"] : [], stdio: ["ignore", "ignore", "ignore", "ipc"], detached: true,
    env: withoutLeadTokenEnv(process.env),
  });
  // Before the request is sent, so every rm/du the child starts inherits it.
  if (child.pid !== undefined) { try { setPriority(child.pid, SWEEP_NICE); } catch { /* the default priority still works */ } }
  // The service never waits on the child to exit; stop() and the child's parent-loss guard end it.
  child.unref();
  child.channel?.unref();
  return child;
}

/** The fork is a group leader: rm/du and any other descendants must receive the same signal. */
function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  if (process.platform !== "win32") {
    try { process.kill(-child.pid, signal); return; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return; }
  }
  try { child.kill(signal); } catch { /* already gone */ }
}

/** Owns one child without lending its lifetime to a reconcile pass or its database connection. */
export function createSweepSupervisor(options: {
  timeoutMs?: number;
  killGraceMs?: number;
  launch?: () => ChildProcess;
  signal?: (child: ChildProcess, signal: NodeJS.Signals) => void;
} = {}): SweepSupervisor {
  const timeoutMs = options.timeoutMs ?? SWEEP_TIMEOUT_MS;
  const killGraceMs = options.killGraceMs ?? SWEEP_KILL_GRACE_MS;
  for (const value of [timeoutMs, killGraceMs]) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) throw new Error("Invalid sweep process time limit");
  }
  const signal = options.signal ?? signalGroup;
  let active: { stop: () => void; owner: object | undefined } | null = null;
  const stoppedOwners = new WeakSet<object>();
  return {
    get running() { return active !== null; },
    stop(owner) {
      if (owner !== undefined) stoppedOwners.add(owner);
      if (owner === undefined || active?.owner === owner) active?.stop();
    },
    start(request, complete, owner) {
      if (active !== null || (owner !== undefined && stoppedOwners.has(owner))) return false;
      let child: ChildProcess;
      let settled = false, closed = false, killing = false, killed = false;
      let record: SweepRecord | null = null;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      let grace: ReturnType<typeof setTimeout> | undefined;
      const settle = (result: SweepCompletion) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        complete(result);
      };
      const release = () => {
        if (!closed || grace !== undefined) return;
        clearTimeout(deadline);
        child.removeListener("message", message);
        child.removeListener("error", error);
        child.removeListener("close", close);
        // A late IPC write error must not become an unhandled EventEmitter error.
        child.on("error", () => {});
        active = null;
      };
      const kill = () => {
        if (killed) return;
        killed = true;
        killing = true;
        clearTimeout(grace);
        grace = undefined;
        signal(child, "SIGKILL");
        release();
      };
      const terminate = (reason: "failed" | "timeout") => {
        if (settled) return;
        killing = true;
        signal(child, "SIGTERM");
        // Even if the leader exits on TERM, descendants may ignore it. Keep the group owned through KILL.
        grace = setTimeout(kill, killGraceMs);
        grace.unref?.();
        settle({ ok: false, reason });
      };
      const message = (value: unknown) => {
        if (settled) return;
        if (record !== null || !sweepResponse(value, request)) { terminate("failed"); return; }
        record = value.record;
      };
      const error = () => terminate("failed");
      const close = (code: number | null) => {
        closed = true;
        if (!settled) {
          if (code === 0 && record !== null) settle({ ok: true, record });
          else { signal(child, "SIGKILL"); settle({ ok: false, reason: "failed" }); }
        }
        if (!killing || grace === undefined) release();
      };
      try { child = (options.launch ?? forkSweep)(); }
      catch { complete({ ok: false, reason: "failed" }); return true; }
      active = { owner, stop: () => { kill(); settle({ ok: false, reason: "stopped" }); } };
      child.on("message", message);
      child.on("error", error);
      child.once("close", close);
      deadline = setTimeout(() => terminate("timeout"), timeoutMs);
      deadline.unref?.();
      try { child.send(request, error => { if (error !== null) terminate("failed"); }); }
      catch { terminate("failed"); }
      return true;
    },
  };
}

// All watch loops in this process share a flight. Other services arbitrate the claim in SQLite.
const supervisors = new Map<string, SweepSupervisor>();
export function storageSweepSupervisor(databaseFile: string): SweepSupervisor {
  const key = resolve(databaseFile);
  let supervisor = supervisors.get(key);
  if (supervisor === undefined) { supervisor = createSweepSupervisor(); supervisors.set(key, supervisor); }
  return supervisor;
}

/** Awaitable only for explicit callers/tests; automatic maintenance always uses start(). */
export const runSweepChild: SweepExecutor = request => new Promise((resolve, reject) => {
  createSweepSupervisor().start(request, result => {
    if (result.ok) resolve(result.record);
    else reject(new Error("Sweep child failed"));
  });
});
