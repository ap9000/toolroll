/**
 * Off-loop runner for Lead code reading (list_files, search_code, read_code),
 * following checkout-plan-off-loop.ts:
 * - runs all Git and SQLite reads in dedicated worker threads (own no-migrate DB
 *   connection, sanitized environment via withoutLeadTokenEnv) so the console's
 *   event loop never stalls.
 * - caps concurrency at 2 worker threads per server; extra reads wait in FIFO order
 *   and count their time limits from when each read starts, not when queued.
 * - reuses up to 2 idle threads (unref'd so they never hold process exit), replacing
 *   them if PATH/HOME/TMPDIR changes.
 * - cancelling via AbortSignal (e.g. turn stopped) kills the git child process group
 *   and terminates that read's worker thread.
 */
import { Worker } from "node:worker_threads";
import { readPinnedRecordHint, type LeadCodeCall } from "./lead-code.js";
import type { LeadCodeParentMessage, LeadCodeWorkerJob, LeadCodeWorkerMessage } from "./lead-code-thread.js";
import type { LeadToolResult } from "./lead-tools.js";
import { withoutLeadTokenEnv } from "./names.js";
import type { VerifiedApprover } from "./principal.js";
import type { Store } from "./store.js";

export const MAX_LEAD_CODE_THREADS = 2;
const IDLE_WORKER_TTL_MS = 60_000;
const CANCEL_GRACE_MS = 150;
/** How long a cancelled read's worker has to collect its killed git. Only that worker can: ended first, it leaves a
 * dead process behind for as long as the console runs. Past this (git stuck in the kernel), it is ended anyway. */
const CANCEL_REAP_MS = 5_000;
const CANCELLED_RESULT: LeadToolResult = { ok: false, message: "That read was cancelled." };

export type LeadCodeOffLoopInput = {
  store: Store;
  who: VerifiedApprover;
  repo: string;
  call: LeadCodeCall;
};

export type LeadCodeOffLoopOptions = {
  timeoutMs?: number | undefined;
  regexTimeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  /** How long a cancelled read may take to end itself before its git is killed (tests: 0, as on a busy computer). */
  cancelGraceMs?: number | undefined;
};

type PooledWorker = {
  worker: Worker;
  envKey: string;
  idleTimer: ReturnType<typeof setTimeout> | null;
};

type QueuedJob = {
  id: number;
  job: LeadCodeWorkerJob;
  signal?: AbortSignal | undefined;
  cancelGraceMs: number;
  resolve: (result: LeadToolResult) => void;
  removeAbort?: (() => void) | undefined;
  cancelled: boolean;
};

const idleWorkers: PooledWorker[] = [];
const liveWorkers = new Set<Worker>();
const waitQueue: QueuedJob[] = [];
let activeJobs = 0;
let nextJobId = 1;

function killProcessGroup(pid: number, signal: NodeJS.Signals): void {
  if (pid <= 0) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    }
  }
  try {
    process.kill(pid, signal);
  } catch { /* already gone */ }
}

/** Whether `said` came within `ms`. */
async function within(said: Promise<true>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>(done => { timer = setTimeout(() => done(false), ms); timer.unref?.(); });
  try { return await Promise.race([said, late]); } finally { clearTimeout(timer); }
}

function currentWorkerEnv(): { env: NodeJS.ProcessEnv; envKey: string } {
  const env = withoutLeadTokenEnv(process.env);
  const envKey = `${env["PATH"] ?? ""}\0${env["HOME"] ?? ""}\0${env["TMPDIR"] ?? ""}`;
  return { env, envKey };
}

function spawnCodeWorker(env: NodeJS.ProcessEnv, envKey: string): PooledWorker {
  const worker = import.meta.url.endsWith(".ts")
    ? new Worker(`import('tsx/esm/api').then(tsx => { tsx.register(); return import(${JSON.stringify(new URL("./lead-code-thread.ts", import.meta.url).href)}); });`, { eval: true, env })
    : new Worker(new URL("./lead-code-thread.js", import.meta.url), { env });
  liveWorkers.add(worker);
  const entry: PooledWorker = { worker, envKey, idleTimer: null };
  worker.on("error", () => {
    const idx = idleWorkers.indexOf(entry);
    if (idx >= 0) retireIdleWorker(entry);
  });
  worker.once("exit", () => {
    liveWorkers.delete(worker);
    const idx = idleWorkers.indexOf(entry);
    if (idx >= 0) idleWorkers.splice(idx, 1);
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  });
  return entry;
}

function retireIdleWorker(entry: PooledWorker): void {
  const idx = idleWorkers.indexOf(entry);
  if (idx >= 0) idleWorkers.splice(idx, 1);
  if (entry.idleTimer !== null) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
  liveWorkers.delete(entry.worker);
  void entry.worker.terminate().catch(() => {});
}

function acquireWorker(): PooledWorker {
  const { env, envKey } = currentWorkerEnv();
  for (let i = idleWorkers.length - 1; i >= 0; i--) {
    const candidate = idleWorkers[i]!;
    if (candidate.envKey === envKey) {
      idleWorkers.splice(i, 1);
      if (candidate.idleTimer !== null) {
        clearTimeout(candidate.idleTimer);
        candidate.idleTimer = null;
      }
      candidate.worker.ref();
      return candidate;
    }
  }
  // Drop stale-env idle workers before spawning so total threads stay within MAX_LEAD_CODE_THREADS.
  while (idleWorkers.length + activeJobs >= MAX_LEAD_CODE_THREADS && idleWorkers.length > 0) {
    retireIdleWorker(idleWorkers[0]!);
  }
  return spawnCodeWorker(env, envKey);
}

function releaseIdleWorker(entry: PooledWorker): void {
  if (!liveWorkers.has(entry.worker)) return;
  if (idleWorkers.length + activeJobs >= MAX_LEAD_CODE_THREADS) {
    retireIdleWorker(entry);
    return;
  }
  entry.worker.unref();
  entry.idleTimer = setTimeout(() => {
    retireIdleWorker(entry);
  }, IDLE_WORKER_TTL_MS);
  entry.idleTimer.unref?.();
  idleWorkers.push(entry);
}

function pumpQueue(): void {
  while (activeJobs < MAX_LEAD_CODE_THREADS && waitQueue.length > 0) {
    const next = waitQueue.shift()!;
    next.removeAbort?.();
    next.removeAbort = undefined;
    if (next.cancelled || next.signal?.aborted) {
      if (!next.cancelled) {
        next.cancelled = true;
        next.resolve(CANCELLED_RESULT);
      }
      continue;
    }
    activeJobs++;
    void executeQueuedJob(next);
  }
}

async function executeQueuedJob(queued: QueuedJob): Promise<void> {
  const entry = acquireWorker();
  const { worker } = entry;
  const childPids = new Set<number>();
  let settled = false;
  let cancelling = false;
  let ackCancel: (() => void) | null = null;

  const cleanupListeners = (): void => {
    worker.off("message", onMessage);
    worker.off("error", onWorkerError);
    worker.off("exit", onWorkerExit);
    queued.signal?.removeEventListener("abort", onAbort);
  };

  const finish = (result: LeadToolResult, reuseWorker: boolean): void => {
    if (settled) return;
    settled = true;
    cleanupListeners();
    activeJobs--;
    if (reuseWorker) {
      releaseIdleWorker(entry);
    }
    pumpQueue();
    queued.resolve(result);
  };

  const onMessage = (msg: LeadCodeWorkerMessage): void => {
    if (msg.id !== queued.id) return;
    if (msg.type === "child") {
      childPids.add(msg.pid);
      if (cancelling) {
        killProcessGroup(msg.pid, "SIGTERM");
        killProcessGroup(msg.pid, "SIGKILL");
      }
      return;
    }
    if (msg.type === "child-exit") {
      childPids.delete(msg.pid);
      return;
    }
    if (msg.type === "cancelled") {
      ackCancel?.();
      return;
    }
    if (msg.type === "result") {
      // Finished just as it was stopped: its git is collected, so this answers the cancel too.
      if (cancelling) ackCancel?.();
      else finish(msg.result, true);
    }
  };

  const onWorkerError = (): void => {
    if (cancelling) {
      ackCancel?.();
      return;
    }
    for (const pid of childPids) killProcessGroup(pid, "SIGKILL");
    liveWorkers.delete(worker);
    finish({ ok: false, message: "That code read failed." }, false);
  };

  const onWorkerExit = (): void => {
    if (cancelling) {
      ackCancel?.();
      return;
    }
    for (const pid of childPids) killProcessGroup(pid, "SIGKILL");
    liveWorkers.delete(worker);
    finish({ ok: false, message: "That code read failed." }, false);
  };

  const onAbort = (): void => {
    if (settled || cancelling) return;
    cancelling = true;
    queued.signal?.removeEventListener("abort", onAbort);
    const cancelMsg: LeadCodeParentMessage = { type: "cancel", id: queued.id };
    try { worker.postMessage(cancelMsg); } catch { /* already exiting */ }

    void (async () => {
      const acked = new Promise<true>(done => { ackCancel = () => done(true); });
      if (!await within(acked, queued.cancelGraceMs)) {
        for (const pid of childPids) killProcessGroup(pid, "SIGKILL");
        await within(acked, CANCEL_REAP_MS);
      }
      ackCancel = null;
      liveWorkers.delete(worker);
      try { await worker.terminate(); } catch { /* already ended */ }
      for (const pid of childPids) killProcessGroup(pid, "SIGKILL");
      finish(CANCELLED_RESULT, false);
    })();
  };

  worker.on("message", onMessage);
  worker.once("error", onWorkerError);
  worker.once("exit", onWorkerExit);
  if (queued.signal?.aborted) {
    onAbort();
    return;
  }
  queued.signal?.addEventListener("abort", onAbort, { once: true });

  const runMsg: LeadCodeParentMessage = { type: "run", id: queued.id, job: queued.job };
  try {
    worker.postMessage(runMsg);
  } catch {
    for (const pid of childPids) killProcessGroup(pid, "SIGKILL");
    liveWorkers.delete(worker);
    finish({ ok: false, message: "That code read failed." }, false);
  }
}

/** Run one validated code read off the main event loop, queued under the 2-thread server cap. */
export function runLeadCodeOffLoop(
  input: LeadCodeOffLoopInput,
  options?: LeadCodeOffLoopOptions,
): Promise<LeadToolResult> {
  if (options?.signal?.aborted) {
    return Promise.resolve(CANCELLED_RESULT);
  }
  const databaseFile = input.store.databaseFile();
  const job: LeadCodeWorkerJob = {
    databaseFile,
    approver: {
      name: input.who.name,
      generation: input.who.generation,
      repos: [...input.who.repos],
    },
    repo: input.repo,
    call: input.call,
    ...(databaseFile === null ? { pinnedHint: readPinnedRecordHint(input.store, input.repo) } : {}),
    ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options?.regexTimeoutMs === undefined ? {} : { regexTimeoutMs: options.regexTimeoutMs }),
  };

  return new Promise<LeadToolResult>(resolve => {
    const queued: QueuedJob = {
      id: nextJobId++,
      job,
      signal: options?.signal,
      cancelGraceMs: options?.cancelGraceMs ?? CANCEL_GRACE_MS,
      resolve,
      cancelled: false,
    };
    if (options?.signal !== undefined) {
      const onQueuedAbort = (): void => {
        if (queued.cancelled) return;
        const idx = waitQueue.indexOf(queued);
        if (idx >= 0) {
          waitQueue.splice(idx, 1);
          queued.cancelled = true;
          queued.removeAbort = undefined;
          resolve(CANCELLED_RESULT);
        }
      };
      options.signal.addEventListener("abort", onQueuedAbort, { once: true });
      queued.removeAbort = () => options.signal?.removeEventListener("abort", onQueuedAbort);
    }
    waitQueue.push(queued);
    pumpQueue();
  });
}

/** Snapshot of active/queued reads and live worker threads (tests). */
export function leadCodePoolStatsForTest(): { active: number; queued: number; workers: number } {
  return { active: activeJobs, queued: waitQueue.length, workers: liveWorkers.size };
}

/** Terminate any idle pooled worker threads cleanly (tests). */
export async function closeIdleLeadCodeWorkersForTest(): Promise<void> {
  const closing = idleWorkers.splice(0);
  await Promise.all(closing.map(entry => {
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    liveWorkers.delete(entry.worker);
    return entry.worker.terminate().catch(() => {});
  }));
}
