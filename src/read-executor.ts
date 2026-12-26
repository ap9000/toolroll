import type { DashboardRead, dashboardRows } from "./page-dashboard.js";
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { availableParallelism } from 'node:os';
import { withoutLeadTokenEnv } from './names.js';
import type { LedgerChainReport } from './ledger-chain.js';
import type { Database, Store } from './store.js';
import { WorkIndexCursorError, type WorkIndexOptions, type WorkIndexPage, type WorkProjectCounts } from './work-index.js';
import type { BrowserProjectState } from './browser-workspace.js';
import type { SidebarProject } from './console-chrome.js';
import type { WorkSummaryAccess } from './work-summary.js';
import type { SnapshotJob, WorkSnapshot } from './work-snapshots.js';
import type { LeadObservation, LeadObservationJob } from './lead-follow.js';

/**
 * Heavy, read-only database work for the server, run on worker threads (docs/server-performance.md).
 * Each worker owns one read-only, query-only connection to the server's own database file, so the
 * measured hot read (the work index behind `task list`) never holds the HTTP event loop. Callers
 * authorize first and send only the already-admitted access; a worker never widens it, writes, or
 * retries. Without a file-backed database (tests, the demo) nothing is attached and callers keep
 * running the same builder in-process.
 */
export type ReadJob =
  | ({ kind: 'page-dashboard' } & DashboardRead)
  | { kind: 'page-task-status'; now: string; ids: string[]; repo: string; viewer: string | null; root: string }
  | { kind: 'work-index-page'; now: string; access: WorkSummaryAccess; options: WorkIndexOptions }
  | { kind: 'work-counts'; now: string; access: WorkSummaryAccess }
  | { kind: 'project-summary'; now: string; access: WorkSummaryAccess; actor: string; projects: SidebarProject[]; evidenceRoot: string | null }
  | { kind: 'snapshot'; now: string; job: SnapshotJob }
  | { kind: 'lead-observations'; now: string; job: LeadObservationJob }
  | { kind: 'ledger-chain'; now: string; fileIdentity: string }
  | { kind: 'warm'; now: string };
export type ReadLane = 'interactive' | 'background';
export type ReadReply = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: { name: string; message: string } };

/** More queued reads per lane than this fail at once instead of growing without bound. */
const READ_QUEUE_MAX = 1_000;
/** Max consecutive interactive reads dispatched ahead of queued background work on a 1-worker pool. */
const SINGLE_WORKER_INTERACTIVE_BURST_MAX = 4;
/** Exact-version completed read cache cap and TTL (short enough that relative-time words stay fresh). */
const READ_CACHE_MAX = 64;
const READ_CACHE_TTL_MS = 1_000;
/** Max age for coalescing concurrent identical reads onto an already-running worker job. */
const INFLIGHT_COALESCE_MS = 250;
/** Count callers, including those sharing a job. Leave the interactive queue room for Work. */
const PAGE_WAITERS_MAX = 32;

type Pending = {
  id: number;
  job: ReadJob;
  lane: ReadLane;
  state: 'queued' | 'running' | 'resolved' | 'rejected';
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};
/** `dedicated`: reserved exclusively for interactive reads (page/thread opens) and startup warmup. Shared slots run
 * background scans and also serve overflow interactive bursts when dedicated slots are busy. */
type Slot = { worker: Worker; dedicated: boolean; busy: Pending | null };
type CacheEntry = { value: unknown; dataVersion: number; at: number };
type InflightEntry = { promise: Promise<unknown>; startedAt: number };
type PageRead = {
  startedAt: number;
  controller: AbortController;
  waiters: Set<(answer: Map<string, string> | Error) => void>;
};

function canonicalAccess(access: WorkSummaryAccess): Record<string, unknown> {
  return {
    ...access,
    repos: access.repos === null ? null : [...access.repos].sort(),
    ...(access.dependencyRepos === undefined ? {} : { dependencyRepos: access.dependencyRepos === null ? null : [...access.dependencyRepos].sort() }),
  };
}

function readCacheKey(job: ReadJob): string {
  const secondBucket = Math.floor(Date.parse(job.now) / 1_000);
  if (job.kind === 'work-index-page') {
    const o = job.options;
    return JSON.stringify([
      'wip',
      secondBucket,
      canonicalAccess(job.access),
      { ...o, ...(o.roots === undefined ? {} : { roots: [...o.roots].sort() }) },
    ]);
  }
  if (job.kind === 'work-counts') {
    return JSON.stringify(['wc', secondBucket, canonicalAccess(job.access)]);
  }
  if (job.kind !== 'project-summary') throw new Error('This job is never cached by data version.');
  return JSON.stringify(['ps', secondBucket, canonicalAccess(job.access), job.actor, job.projects, job.evidenceRoot]);
}

export class ReadExecutorError extends Error {
  constructor(message: string) { super(message); this.name = 'ReadExecutorError'; }
}

/** Only queue saturation is safe to retry. A failed read or a closed pool stays final. */
export class ReadQueueFull extends ReadExecutorError {}

export class ReadExecutor {
  readonly #file: string;
  readonly #size: number;
  readonly #interactiveReserved: number;
  readonly #backgroundMax: number;
  readonly #slots: Slot[] = [];
  readonly #interactiveQueue: Pending[] = [];
  readonly #backgroundQueue: Pending[] = [];
  readonly #cache = new Map<string, CacheEntry>();
  readonly #inflight = new Map<string, InflightEntry>();
  readonly #pageReads = new Map<string, PageRead>();
  #pageWaiters = 0;
  #probeDb: Database | null | undefined = undefined;
  #probeStmt: ReturnType<Database['prepare']> | null = null;
  #next = 1;
  #singleWorkerInteractiveStreak = 0;
  #closed = false;

  constructor(file: string, size = defaultReadWorkers()) {
    this.#file = file;
    this.#size = Math.max(1, Math.floor(size));
    // Reserve 1 dedicated interactive worker on 2-worker pools and 2 on >=3-worker pools so page/thread opens
    // never wait behind background scans (ledger-chain, lead-observations, sweeps). A 1-worker pool shares its
    // single worker while still prioritizing the interactive queue ahead of queued background jobs.
    this.#interactiveReserved = this.#size <= 1 ? 0 : this.#size === 2 ? 1 : 2;
    this.#backgroundMax = Math.max(1, this.#size - this.#interactiveReserved);
  }

  get size(): number { return this.#size; }
  get interactiveWorkers(): number { return this.#interactiveReserved; }
  get backgroundWorkers(): number { return this.#backgroundMax; }

  /** Cheap read-only SQLite `PRAGMA data_version` probe (~3 µs) to detect any committed write across all connections. */
  dataVersion(): number | null {
    if (this.#probeDb === null) return null;
    try {
      if (this.#probeDb === undefined) {
        const require = createRequire(import.meta.url);
        const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (path: string, options: { readOnly: boolean }) => Database };
        this.#probeDb = new DatabaseSync(this.#file, { readOnly: true });
        this.#probeStmt = this.#probeDb.prepare('PRAGMA data_version');
      }
      const row = this.#probeStmt?.get() as { data_version?: number } | undefined;
      return typeof row?.data_version === 'number' ? row.data_version : null;
    } catch {
      this.#probeDb = null;
      this.#probeStmt = null;
      return null;
    }
  }

  /** workIndexPage(store, now, access, options) on a worker's read-only connection: same rows, same errors. */
  async workIndexPage(now: Date, access: WorkSummaryAccess, options: WorkIndexOptions): Promise<WorkIndexPage> {
    try {
      return await this.#run({ kind: 'work-index-page', now: now.toISOString(), access, options }, 'interactive') as WorkIndexPage;
    } catch (error) {
      if (error instanceof Error && error.name === 'WorkIndexCursorError') throw new WorkIndexCursorError();
      throw error;
    }
  }

  async pageDashboard(input: DashboardRead, signal?: AbortSignal) {
    return await this.#run({ kind: 'page-dashboard', ...input }, 'interactive', signal) as ReturnType<typeof dashboardRows>;
  }

  /** Share only in flight. Receipts can disappear without a change to data_version. */
  async pageTaskStatus(now: Date, ids: string[], repo: string, viewer: string | null, root: string,
    signal?: AbortSignal, revision?: string): Promise<Map<string, string>> {
    if (signal?.aborted) throw new ReadExecutorError('The request ended.');
    if (this.#closed) throw new ReadExecutorError('The server is closing.');
    if (this.#pageWaiters >= PAGE_WAITERS_MAX) throw new ReadQueueFull('The server is too busy to read this now; try again shortly.');
    const version = this.dataVersion();
    const key = version === null ? null : JSON.stringify([version, revision, repo, viewer, root, ids, Math.floor(now.getTime() / 1_000)]);
    const startedAt = performance.now();
    const existing = key === null ? undefined : this.#pageReads.get(key);
    const read: PageRead = existing && startedAt - existing.startedAt <= INFLIGHT_COALESCE_MS
      ? existing : { startedAt, controller: new AbortController(), waiters: new Set() };
    const forget = () => {
      if (key !== null && this.#pageReads.get(key) === read) this.#pageReads.delete(key);
    };
    if (read !== existing) {
      const job: ReadJob = { kind: 'page-task-status', now: now.toISOString(), ids: [...ids], repo, viewer, root };
      const finish = (answer: Map<string, string> | Error) => {
        forget();
        for (const done of read.waiters) done(answer);
      };
      if (key !== null) this.#pageReads.set(key, read);
      void this.#run(job, 'interactive', read.controller.signal).then(value => finish(value as Map<string, string>), finish);
    }
    // One handler on the job, so a cancelled caller can detach even while SQLite is busy.
    this.#pageWaiters++;
    return new Promise((resolve, reject) => {
      const done = (answer: Map<string, string> | Error) => {
        signal?.removeEventListener('abort', abort);
        read.waiters.delete(done);
        this.#pageWaiters--;
        if (answer instanceof Error) reject(answer);
        else resolve(new Map(answer));
      };
      const abort = () => {
        done(new ReadExecutorError('The request ended.'));
        if (read.waiters.size === 0) {
          forget();
          read.controller.abort();
        }
      };
      read.waiters.add(done);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  /** workCountsByProject(store, now, access) on a worker: the console's Tasks count and live beat. */
  async workCounts(now: Date, access: WorkSummaryAccess): Promise<WorkProjectCounts[]> {
    return await this.#run({ kind: 'work-counts', now: now.toISOString(), access }, 'interactive') as WorkProjectCounts[];
  }

  /** projectSummaryOf (console-chrome.ts) on a worker: the sidebar's project states for one already-admitted reader. */
  async projectSummary(now: Date, access: WorkSummaryAccess, actor: string, projects: readonly SidebarProject[], evidenceRoot: string | undefined): Promise<BrowserProjectState[]> {
    return await this.#run({ kind: 'project-summary', now: now.toISOString(), access, actor, projects: projects.map(one => ({ path: one.path, name: one.name })), evidenceRoot: evidenceRoot ?? null }, 'interactive') as BrowserProjectState[];
  }

  /** One visit's chrome and work index pages, read together on a worker (work-snapshots.ts readSnapshot). Never cached
   * or coalesced here: work-snapshots.ts keeps them by revision. Proactive background sweeps pass `lane = 'background'`. */
  async snapshot(job: SnapshotJob, signal?: AbortSignal, lane: ReadLane = 'interactive'): Promise<WorkSnapshot> {
    try {
      return await this.#run({ kind: 'snapshot', now: job.now, job }, lane, signal) as WorkSnapshot;
    } catch (error) {
      if (error instanceof Error && error.name === 'WorkIndexCursorError') throw new WorkIndexCursorError();
      throw error;
    }
  }

  /** A background snapshot read that WorkSnapshots can promote into the interactive lane if a foreground request arrives
   * while the read is still waiting behind background scans. */
  snapshotBackground(job: SnapshotJob, signal?: AbortSignal): { promise: Promise<WorkSnapshot>; promote: () => boolean } {
    const handle = this.#runHandle({ kind: 'snapshot', now: job.now, job }, 'background', signal);
    const promise = handle.promise.then(
      value => value as WorkSnapshot,
      error => {
        if (error instanceof Error && error.name === 'WorkIndexCursorError') throw new WorkIndexCursorError();
        throw error;
      },
    );
    return { promise, promote: handle.promote };
  }

  /** lead-follow.ts leadObservations on a worker: the lead follow scan's projections, off the console's event loop. Never
   * cached or coalesced: each root carries the workspace revision it was read at, and the write is decided on that. */
  async leadObservations(job: LeadObservationJob): Promise<LeadObservation[]> {
    return await this.#run({ kind: 'lead-observations', now: job.now, job }, 'background') as LeadObservation[];
  }

  /** A full walk on one read snapshot. Only the server Store remembers a verified head or a break. */
  async verifyLedger(fileIdentity: string, checkedAt: string): Promise<LedgerChainReport> {
    return await this.#run({ kind: 'ledger-chain', now: checkedAt, fileIdentity }, 'background') as LedgerChainReport;
  }

  /** Start every reader now and run one discarded, read-only Work count on each, so the first person to open Work
   * after a start or an update doesn't pay for the thread, the connection and cold caches (0.9.172 measured ~1 s).
   * Warm the dedicated interactive workers first so background scans cannot steal them.
   * Best effort and fire-and-forget: a failure only means the first real read warms that reader instead. */
  warm(now: Date): void {
    if (this.#closed) return;
    // Two readers cover a normal visit's list and chrome; more start on demand, as before.
    const target = Math.min(this.#size, 2);
    while (this.#slots.length < target) {
      const dedicated = this.#slotCount(true) < this.#interactiveReserved;
      let slot: Slot;
      try { slot = this.#spawn(dedicated); } catch { return; }
      const id = this.#next++;
      const done = () => {};
      slot.busy = { id, job: { kind: 'warm', now: now.toISOString() }, lane: dedicated ? 'interactive' : 'background', state: 'running', resolve: done, reject: done };
      try { slot.worker.postMessage({ id, job: slot.busy.job }); } catch { slot.busy = null; }
    }
  }

  #queueFor(lane: ReadLane): Pending[] {
    return lane === 'interactive' ? this.#interactiveQueue : this.#backgroundQueue;
  }

  #slotCount(dedicated: boolean): number {
    let count = 0;
    for (const slot of this.#slots) if (slot.dedicated === dedicated) count++;
    return count;
  }

  #run(job: ReadJob, lane: ReadLane, signal?: AbortSignal): Promise<unknown> {
    return this.#runHandle(job, lane, signal).promise;
  }

  #runHandle(job: ReadJob, lane: ReadLane, signal?: AbortSignal): { promise: Promise<unknown>; promote: () => boolean } {
    if (signal?.aborted) return { promise: Promise.reject(new ReadExecutorError('The request ended.')), promote: () => false };
    if (this.#closed) return { promise: Promise.reject(new ReadExecutorError('The server is closing.')), promote: () => false };
    const version = job.kind === 'work-index-page' || job.kind === 'work-counts' || job.kind === 'project-summary' ? this.dataVersion() : null;
    const key = version === null ? null : readCacheKey(job);
    const nowMs = Date.now();
    if (key !== null && version !== null) {
      const hit = this.#cache.get(key);
      if (hit !== undefined) {
        if (hit.dataVersion === version && nowMs - hit.at <= READ_CACHE_TTL_MS) {
          return { promise: Promise.resolve(structuredClone(hit.value)), promote: () => true };
        }
        this.#cache.delete(key);
      }
      const running = this.#inflight.get(key);
      if (running !== undefined && nowMs - running.startedAt <= INFLIGHT_COALESCE_MS) {
        return { promise: running.promise.then(value => structuredClone(value)), promote: () => true };
      }
    }
    const queue = this.#queueFor(lane);
    if (queue.length >= READ_QUEUE_MAX) {
      return { promise: Promise.reject(new ReadQueueFull('The server is too busy to read this now; try again shortly.')), promote: () => false };
    }
    let pending!: Pending;
    const promise = new Promise<unknown>((resolve, reject) => {
      pending = { id: this.#next++, job, lane, state: 'queued', resolve, reject };
      if (signal !== undefined) {
        // Unshared jobs only. Remove queued work immediately (from whichever lane currently holds it). A running
        // SQLite call owns its slot until it replies, but no longer holds the request or settles it again.
        const abort = () => {
          const currentQueue = this.#queueFor(pending.lane);
          const at = currentQueue.indexOf(pending);
          if (at >= 0) currentQueue.splice(at, 1);
          pending.state = 'rejected';
          pending.resolve = pending.reject = () => {};
          reject(new ReadExecutorError('The request ended.'));
        };
        signal.addEventListener('abort', abort, { once: true });
        pending.resolve = value => { signal.removeEventListener('abort', abort); resolve(value); };
        pending.reject = error => { signal.removeEventListener('abort', abort); reject(error); };
      }
      queue.push(pending);
      this.#pump();
    });
    const promote = (): boolean => {
      if (pending.state === 'running' || pending.state === 'resolved') return true;
      if (pending.state === 'rejected' || this.#closed) return false;
      if (pending.lane === 'interactive') return true;
      const at = this.#backgroundQueue.indexOf(pending);
      if (at < 0) return false;
      if (this.#interactiveQueue.length >= READ_QUEUE_MAX) return false;
      this.#backgroundQueue.splice(at, 1);
      pending.lane = 'interactive';
      this.#interactiveQueue.push(pending);
      this.#pump();
      return true;
    };
    if (key !== null && version !== null) {
      const entry: InflightEntry = { promise, startedAt: nowMs };
      this.#inflight.set(key, entry);
      void promise.then(
        value => {
          if (this.#inflight.get(key) === entry) this.#inflight.delete(key);
          // Only cache completed results when no commit landed while the read ran (strict linearizability).
          if (!this.#closed && this.dataVersion() === version) {
            if (this.#cache.size >= READ_CACHE_MAX) {
              const oldest = this.#cache.keys().next().value;
              if (oldest !== undefined) this.#cache.delete(oldest);
            }
            this.#cache.set(key, { value: structuredClone(value), dataVersion: version, at: Date.now() });
          }
        },
        () => {
          if (this.#inflight.get(key) === entry) this.#inflight.delete(key);
        },
      );
    }
    return { promise, promote };
  }

  #takeDedicatedSlot(): Slot | null | 'spawn-failed' {
    const dedicatedIdle = this.#slots.find(one => one.dedicated && one.busy === null);
    if (dedicatedIdle !== undefined) return dedicatedIdle;
    if (this.#slotCount(true) < this.#interactiveReserved) {
      try { return this.#spawn(true); }
      catch { return 'spawn-failed'; }
    }
    return null;
  }

  #takeSharedSlot(): Slot | null | 'spawn-failed' {
    const sharedIdle = this.#slots.find(one => !one.dedicated && one.busy === null);
    if (sharedIdle !== undefined) return sharedIdle;
    if (this.#slotCount(false) < this.#backgroundMax) {
      try { return this.#spawn(false); }
      catch { return 'spawn-failed'; }
    }
    return null;
  }

  #dispatch(slot: Slot, pending: Pending): void {
    pending.state = 'running';
    slot.busy = pending;
    try { slot.worker.postMessage({ id: pending.id, job: pending.job }); }
    catch {
      slot.busy = null;
      pending.state = 'rejected';
      pending.reject(new ReadExecutorError('Could not send the read.'));
    }
  }

  #pump(): void {
    if (this.#interactiveReserved === 0) {
      // Single-worker pool: interactive reads jump ahead of queued background scans, bounded by
      // SINGLE_WORKER_INTERACTIVE_BURST_MAX so sustained interactive traffic never starves background work.
      while (this.#interactiveQueue.length > 0 || this.#backgroundQueue.length > 0) {
        const slot = this.#takeSharedSlot();
        if (slot === null) break;
        const pickBackground = this.#interactiveQueue.length === 0
          || (this.#backgroundQueue.length > 0 && this.#singleWorkerInteractiveStreak >= SINGLE_WORKER_INTERACTIVE_BURST_MAX);
        const queue = pickBackground ? this.#backgroundQueue : this.#interactiveQueue;
        const next = queue.shift()!;
        if (slot === 'spawn-failed') {
          next.state = 'rejected';
          next.reject(new ReadExecutorError('Could not start a reader.'));
          continue;
        }
        if (pickBackground) this.#singleWorkerInteractiveStreak = 0;
        else this.#singleWorkerInteractiveStreak = this.#backgroundQueue.length > 0 ? this.#singleWorkerInteractiveStreak + 1 : 0;
        this.#dispatch(slot, next);
      }
      return;
    }

    // Multi-worker pool (size >= 2):
    // 1. Dedicated interactive slots always serve interactive reads and never run background scans.
    while (this.#interactiveQueue.length > 0) {
      const slot = this.#takeDedicatedSlot();
      if (slot === null) break;
      const next = this.#interactiveQueue.shift()!;
      if (slot === 'spawn-failed') {
        next.state = 'rejected';
        next.reject(new ReadExecutorError('Could not start a reader.'));
        continue;
      }
      this.#dispatch(slot, next);
    }
    // 2. Shared slots give queued background work guaranteed service before accepting interactive overflow.
    while (this.#backgroundQueue.length > 0) {
      const slot = this.#takeSharedSlot();
      if (slot === null) break;
      const next = this.#backgroundQueue.shift()!;
      if (slot === 'spawn-failed') {
        next.state = 'rejected';
        next.reject(new ReadExecutorError('Could not start a reader.'));
        continue;
      }
      this.#dispatch(slot, next);
    }
    // 3. Any still-idle shared slots serve overflow interactive bursts.
    while (this.#interactiveQueue.length > 0) {
      const slot = this.#takeSharedSlot();
      if (slot === null) break;
      const next = this.#interactiveQueue.shift()!;
      if (slot === 'spawn-failed') {
        next.state = 'rejected';
        next.reject(new ReadExecutorError('Could not start a reader.'));
        continue;
      }
      this.#dispatch(slot, next);
    }
  }

  #spawn(dedicated: boolean): Slot {
    // The installed server runs the built sibling; tests run the TypeScript source through tsx.
    const worker = import.meta.url.endsWith('.ts')
      ? new Worker(`import('tsx/esm/api').then(tsx => { tsx.register(); return import(${JSON.stringify(new URL('./read-executor-worker.ts', import.meta.url).href)}); });`, { eval: true, workerData: { file: this.#file }, env: withoutLeadTokenEnv(process.env) })
      : new Worker(new URL('./read-executor-worker.js', import.meta.url), { workerData: { file: this.#file }, env: withoutLeadTokenEnv(process.env) });
    const slot: Slot = { worker, dedicated, busy: null };
    this.#slots.push(slot);
    worker.on('message', (reply: ReadReply) => {
      const pending = slot.busy;
      if (pending === null || pending.id !== reply.id) return;
      slot.busy = null;
      pending.state = reply.ok ? 'resolved' : 'rejected';
      if (reply.ok) pending.resolve(reply.value);
      else pending.reject(Object.assign(new Error(reply.error.message), { name: reply.error.name }));
      this.#pump();
    });
    // A crashed worker fails only the read it held; the next read starts a fresh one.
    const lost = (error: Error) => {
      const at = this.#slots.indexOf(slot);
      if (at < 0) return;
      this.#slots.splice(at, 1);
      const pending = slot.busy;
      slot.busy = null;
      if (pending !== null) {
        pending.state = 'rejected';
        pending.reject(error);
      }
      if (!this.#closed) this.#pump();
    };
    worker.on('error', error => lost(error instanceof Error ? error : new ReadExecutorError(String(error))));
    worker.on('exit', code => lost(new ReadExecutorError(`The read worker stopped (exit ${code}).`)));
    worker.unref();
    return slot;
  }

  /** Fails every queued and running read once, then stops the workers. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#cache.clear();
    this.#inflight.clear();
    try { this.#probeDb?.close(); } catch { /* closing */ }
    this.#probeDb = null;
    this.#probeStmt = null;
    const stopped = new ReadExecutorError('The server is closing.');
    for (const pending of this.#interactiveQueue.splice(0)) { pending.state = 'rejected'; pending.reject(stopped); }
    for (const pending of this.#backgroundQueue.splice(0)) { pending.state = 'rejected'; pending.reject(stopped); }
    const slots = this.#slots.splice(0);
    for (const slot of slots) {
      if (slot.busy !== null) { slot.busy.state = 'rejected'; slot.busy.reject(stopped); slot.busy = null; }
    }
    await Promise.all(slots.map(slot => slot.worker.terminate().catch(() => 0)));
  }
}

/** Half the cores, at least two (one dedicated interactive worker plus one background worker) and at most eight: the
 * measured 20-engineer load needs over four (docs/server-performance.md), and the rest stay with the event loop and
 * local agents. Workers start only when reads arrive. */
export function defaultReadWorkers(): number {
  return Math.max(2, Math.min(8, Math.floor(availableParallelism() / 2)));
}

/** Fail closed unless `db` refuses writes to its database: a write statement that matches no row (it changes nothing
 * even where it runs) must be refused as read-only (SQLITE_READONLY, any extended code). Any other answer — success,
 * or another error such as a missing table — is no proof, and the connection is refused. */
export function proveReadOnly(db: Database): void {
  try { db.exec('UPDATE main.service_cursor SET key = key WHERE 0'); }
  catch (error) {
    const code = (error as { errcode?: unknown }).errcode;
    if (typeof code === 'number' && (code & 0xff) === SQLITE_READONLY) return;
  }
  throw new ReadExecutorError('The read worker\'s connection is not proved read-only; it must be.');
}
/** SQLite's primary result code for a write to a read-only database. */
const SQLITE_READONLY = 8;

const attached = new WeakMap<Store, ReadExecutor>();
/** The server attaches its executor to its own Store; a command run on that Store reads through it. */
export function attachReadExecutor(store: Store, executor: ReadExecutor): () => void {
  attached.set(store, executor);
  return () => { if (attached.get(store) === executor) attached.delete(store); };
}
export function readExecutorOf(store: Store): ReadExecutor | null {
  return attached.get(store) ?? null;
}
