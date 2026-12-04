/**
 * Whether a project's captures are out of date, without git on the console's thread (Codex review of 2de983fd, F2).
 *
 * The content key (canvas-state-key.ts) runs on one worker thread, one job at a time. Each project and set of paths is
 * worked out at most once at a time (callers asking meanwhile share it), the answer is kept for TTL_MS, and at most
 * MAX_QUEUED keys wait: past that a caller gets what is known, or "unknown". A listing waits a short while for a key
 * being worked out, then answers with the last one known (kept KEEP_MS) or unknown, and the phone shows a neutral state.
 */

import { Worker } from "node:worker_threads";
import { withoutLeadTokenEnv } from "./names.js";

export type StateKeyCompute = (repo: string, pathspecs: readonly string[]) => Promise<string | null>;

export interface CanvasFreshnessOptions {
  compute?: StateKeyCompute;
  ttlMs?: number;
  keepMs?: number;
  maxQueued?: number;
  nowMs?: () => number;
}

export interface Freshness {
  /** The key, when known. */
  key: string | null;
  /** false: not worked out yet (or git couldn't say): the caller says neither fresh nor out of date. */
  known: boolean;
}

const TTL_MS = 60_000;
const KEEP_MS = 10 * 60_000;
const MAX_QUEUED = 16;
const MAX_KEPT = 128;

export class CanvasFreshness {
  private readonly compute: StateKeyCompute;
  private readonly ttlMs: number;
  private readonly keepMs: number;
  private readonly maxQueued: number;
  private readonly nowMs: () => number;
  private readonly kept = new Map<string, { key: string | null; at: number }>();
  private readonly working = new Map<string, Promise<string | null>>();
  private readonly waiting: (() => void)[] = [];
  private running = false;

  constructor(options: CanvasFreshnessOptions = {}) {
    this.compute = options.compute ?? workerStateKey;
    this.ttlMs = options.ttlMs ?? TTL_MS;
    this.keepMs = options.keepMs ?? KEEP_MS;
    this.maxQueued = options.maxQueued ?? MAX_QUEUED;
    this.nowMs = options.nowMs ?? Date.now;
  }

  /** Keys being worked out or waiting (what a phone can make it hold). */
  get pending(): number { return this.working.size; }

  /** The key for these paths: at once when kept and young; else after at most `waitMs` of the work, else what's known. */
  async get(repo: string, pathspecs: readonly string[], waitMs: number): Promise<Freshness> {
    const id = `${repo}\0${pathspecs.join("\0")}`;
    const kept = this.kept.get(id);
    const now = this.nowMs();
    if (kept !== undefined && now - kept.at < this.ttlMs) return { key: kept.key, known: kept.key !== null };
    const work = this.start(id, repo, pathspecs);
    if (work !== null && waitMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), waitMs); timer.unref?.(); }); // guard: bound the listing waits this long at most for a key still being worked out
      const key = await Promise.race([work, late]);
      clearTimeout(timer);
      if (key !== undefined) return { key, known: key !== null };
    }
    const last = this.kept.get(id);
    return last !== undefined && this.nowMs() - last.at < this.keepMs && last.key !== null ? { key: last.key, known: true } : { key: null, known: false };
  }

  private start(id: string, repo: string, pathspecs: readonly string[]): Promise<string | null> | null {
    const already = this.working.get(id);
    if (already !== undefined) return already;
    if (this.working.size >= this.maxQueued) return null;
    const work = new Promise<string | null>(resolve => {
      this.waiting.push(() => {
        Promise.resolve().then(() => this.compute(repo, pathspecs)).catch(() => null).then(key => {
          this.kept.delete(id);
          this.kept.set(id, { key, at: this.nowMs() });
          while (this.kept.size > MAX_KEPT) this.kept.delete(this.kept.keys().next().value!);
          this.working.delete(id);
          this.running = false;
          resolve(key);
          this.next();
        });
      });
    });
    this.working.set(id, work);
    this.next();
    return work;
  }

  private next(): void {
    if (this.running) return;
    const job = this.waiting.shift();
    if (job === undefined) return;
    this.running = true;
    job();
  }
}

// ------------------------------------------------------------ the worker

/** A worker job that hasn't answered in this long is given up (the worker is ended and made again next time). */
const JOB_MS = 30_000;

let worker: Worker | null = null;
let nextJob = 1;
const answers = new Map<number, (key: string | null) => void>();

function startWorker(): Worker {
  // The installed server runs the built sibling; tests run the TypeScript source through tsx (read-executor.ts does the same).
  const made = import.meta.url.endsWith(".ts")
    ? new Worker(`import('tsx/esm/api').then(tsx => { tsx.register(); return import(${JSON.stringify(new URL("./canvas-state-worker.ts", import.meta.url).href)}); });`, { eval: true, env: withoutLeadTokenEnv(process.env) })
    : new Worker(new URL("./canvas-state-worker.js", import.meta.url), { env: withoutLeadTokenEnv(process.env) });
  made.on("message", ({ id, key }: { id: number; key: string | null }) => {
    answers.get(id)?.(typeof key === "string" && /^s-[0-9a-f]{12}$/.test(key) ? key : null);
    answers.delete(id);
    if (answers.size === 0) made.unref();
  });
  const fail = () => {
    if (worker === made) worker = null;
    for (const answer of answers.values()) answer(null);
    answers.clear();
  };
  made.on("error", fail);
  made.on("exit", fail);
  return made;
}

/** The content key, worked out on the Canvas's worker thread. */
export function workerStateKey(repo: string, pathspecs: readonly string[]): Promise<string | null> {
  if (worker === null) worker = startWorker();
  const running = worker;
  running.ref();
  const id = nextJob++;
  return new Promise<string | null>(resolve => {
    const timer = setTimeout(() => { if (answers.delete(id)) { resolve(null); void running.terminate(); } }, JOB_MS); // guard: bound a stuck git read ends the worker
    timer.unref?.();
    answers.set(id, key => { clearTimeout(timer); resolve(key); });
    running.postMessage({ id, repo, pathspecs: [...pathspecs] });
  });
}

/** Ends the worker (tests, shutdown). */
export async function stopCanvasStateWorker(): Promise<void> {
  const running = worker;
  worker = null;
  if (running !== null) await running.terminate();
}
