import { detachedWork } from "./remote-run.js";
import { Worker } from "node:worker_threads";
import type { Database } from "./store.js";
import type { LedgerEntry } from "./action-ledger.js";
import { WalBackpressureError, type WalCheckpointer, type WalCheckpointOptions, type WalCheckpointInfo, type WalCheckpointPressureInfo } from "./wal-checkpointer.js";

export const MERGE_FIRING_ADMITTED = "merge firing admitted";
type Action = Omit<LedgerEntry, "id" | "detail"> & { detail?: string | null };
export const TOKEN_DUE = "id = ? AND kind = 'person' AND (last_used_at IS NULL OR last_used_at < ?)";
export type UsageSave = { kind: "usage"; id: string; minute: string; day: string; noted: string; at: number };
export type RequestWrite =
  | { kind: "refusal"; rows: [Action, Action] }
  | { kind: "limit"; row: Action }
  | { kind: "touch"; at: string; id: string; cutoff: string }
  | UsageSave
  | { kind: "prune"; cutoff: number };

function values(entry: Action) {
  const detail = entry.detail == null ? null : entry.detail.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 300);
  return [entry.at, entry.actor, entry.repo, entry.taskId, entry.runId, entry.action, entry.outcome, entry.source, detail];
}

export function insertAction(db: Database, entry: Action): number {
  if (entry.source === "computer") throw Error("Computer events require a complete cu.v1 record");
  if (entry.action === MERGE_FIRING_ADMITTED) throw new Error("Merge firing admission is written only by the firing transaction");
  return Number(db.prepare("INSERT INTO action_ledger(at,actor,repo,task_id,run_id,action,outcome,source,detail) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(...values(entry)).lastInsertRowid);
}

export function saveUsage(db: Database, job: UsageSave): void {
  db.prepare(`INSERT INTO request_budget_usage (token_id, minute, day, noted, saved_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(token_id) DO UPDATE SET minute = excluded.minute, day = excluded.day, noted = excluded.noted, saved_at = excluded.saved_at`)
    .run(job.id, job.minute, job.day, job.noted, job.at);
}

export function writeBatch(db: Database, jobs: RequestWrite[], bump: string): number {
  let first = 0, limited = false;
  for (const job of jobs) {
    switch (job.kind) {
      case "touch":
        db.prepare(`UPDATE credential SET last_used_at = ? WHERE ${TOKEN_DUE}`).run(job.at, job.id, job.cutoff);
        break;
      case "usage": saveUsage(db, job); break;
      case "prune":
        db.prepare("DELETE FROM request_budget_usage WHERE rowid IN (SELECT rowid FROM request_budget_usage WHERE saved_at <= ? LIMIT 1024)").run(job.cutoff);
        break;
      case "limit":
      case "refusal":
        if (job.kind === "limit") limited = true;
        for (const row of job.kind === "limit" ? [job.row] : job.rows) {
          const id = insertAction(db, row);
          if (!first) first = id;
        }
    }
  }
  // The rate-limit notice remains visible. Refusal pairs and usage bookkeeping never invalidate open tabs.
  if (limited) db.exec(bump);
  return first;
}

export type WriterData = {
  file: string; identity: string | null; timeout: number; options: WalCheckpointOptions; bump: string;
  state: BigInt64Array;
};
export type WriterMessage = "commit" | "toggle" | "close" | RequestWrite[];
export type WriterReply = "ready" | "busy" | "saved" | "clear" | { checkpoint: WalCheckpointInfo } | { pressure: WalCheckpointPressureInfo };

// Enough for a full 1,024-token flush plus a burst of requests, including the batch in flight.
const QUEUE_LIMIT = 2048;
const READ_WAIT_MS = 3_000; // guard: bound how long a reader can wait for queued saves
const CLOSE_WAIT_MS = 5_000; // guard: bound shutdown before synchronous recovery
const NOTICE_WAIT_MS = 5_000; // guard: bound how long a large WAL can go unchecked
type Pending = { job: RequestWrite; readers?: Set<(saved: boolean) => void>; saved?: Promise<void>; done?: () => void; failed?: (error: unknown) => void };

export class RequestWriter {
  private worker: Worker | null = null;
  private stopped = false;
  private restart: "available" | "pending" | "used" = "available";
  private disabled = false;
  private pressure: WalBackpressureError | null = null;
  private readonly queue: Pending[] = [];
  private sent = 0;
  private readonly touches = new Set<string>();
  private readonly saves = new Map<string, UsageSave>();
  // Stop flag, first ledger id of the one outstanding transaction, checkpoint handover, commit notification.
  private state!: BigInt64Array;
  private noticeAt = 0;
  private checking = false;
  private closing?: Promise<void>;

  constructor(private db: Database, private file: string, private identity: string | null, private local: WalCheckpointer,
    private options: WalCheckpointOptions, private timeout: number, private bump: string,
    private setTimer: (run: () => void, ms: number) => NodeJS.Timeout = setTimeout) {}

  get running(): boolean { return this.worker !== null; }

  get checkpointing(): boolean { return this.running && !this.disabled; }
  get pending(): boolean { return this.queue.length !== 0; }

  start(): Worker | null {
    if (this.worker || this.stopped) return this.worker;
    const { clock: _clock, onCheckpoint: _checkpoint, onPressure: _pressure, ...options } = this.options;
    // Termination is asynchronous. Never clear a previous worker's stop flag.
    this.state = new BigInt64Array(new SharedArrayBuffer(32));
    this.disabled = !this.local.isEnabled();
    Atomics.store(this.state, 2, BigInt(this.disabled));
    const workerData: WriterData = { file: this.file, identity: this.identity, state: this.state, timeout: this.timeout, options, bump: this.bump };
    const source = import.meta.url.endsWith(".ts");
    const { PATH, HOME, TMPDIR } = process.env;
    try {
      const worker = source
        ? new Worker(`import('tsx/esm/api').then(tsx => { tsx.register(); return import(${JSON.stringify(new URL("./request-writer-thread.ts", import.meta.url).href)}); });`, { eval: true, workerData, env: { PATH, HOME, TMPDIR } })
        : new Worker(new URL("./request-writer-thread.js", import.meta.url), { workerData, env: {} });
      this.worker = worker;
      this.local.setDisabled(true);
      worker.on("message", (reply: WriterReply) => {
        if (this.worker !== worker || reply === "ready" || reply === "busy") return;
        if (reply === "saved") {
          this.acknowledge(this.sent);
          this.send();
        } else if (reply === "clear") this.pressure = null;
        else if ("checkpoint" in reply) this.options.onCheckpoint?.(reply.checkpoint);
        else {
          const info = reply.pressure;
          if (!this.disabled && info.action === "backpressure") {
            this.pressure = new WalBackpressureError(info.log, info.walBytes);
            this.failReaders();
          }
          this.options.onPressure?.(info);
        }
      });
      worker.on("error", error => console.error("Request writer failed", error));
      worker.once("exit", () => {
        if (this.worker !== worker) return;
        this.died();
      });
      worker.unref();
    } catch (error) {
      console.error("Cannot start request writer", error);
      this.stop();
    }
    return this.worker;
  }

  // Keep the old batch ids until recovery succeeds, even if the WAL is still full.
  private recover(): void {
    this.stop();
    if (this.closing || this.restart !== "pending") return;
    this.local.assertWriteAllowed();
    this.restart = "used";
    this.stopped = false;
    this.start();
  }

  setDisabled(disabled: boolean): void {
    this.disabled = disabled;
    this.pressure = null;
    Atomics.store(this.state, 2, BigInt(disabled));
    this.worker?.postMessage("toggle");
  }

  assertWriteAllowed(): void { if (this.pressure) throw this.pressure; }

  committed(): void {
    if (this.disabled || !this.worker) return;
    const now = this.options.clock?.() ?? performance.now();
    if (!Atomics.exchange(this.state, 3, 1n)) {
      this.noticeAt = now;
      this.worker.postMessage("commit");
    } else if (!this.checking && now - this.noticeAt > NOTICE_WAIT_MS) {
      // Recovery can open a write transaction. Let the commit hook unwind first.
      this.checking = true;
      const { worker, noticeAt } = this;
      detachedWork(() => setImmediate(() => {
        this.checking = false;
        if (this.worker === worker && !this.disabled && this.noticeAt === noticeAt && Atomics.load(this.state, 3)
          && this.local.exceedsWalLimit() && Atomics.load(this.state, 3)) this.died();
      }));
    }
  }

  /** The thread is gone or stuck: save what is left here, then start one replacement. */
  private died(): void {
    if (!this.closing && this.restart === "available") this.restart = "pending";
    try { this.recover(); } catch (error) { console.error("Request writer recovery failed", error); }
  }

  pendingUsage(id: string): UsageSave | undefined { return this.saves.get(id); }

  enqueue(job: RequestWrite): void {
    if (job.kind === "touch" && this.touches.has(job.id)) return;
    // At capacity a failed retry rejects the next save before changing its budget snapshot.
    if (this.queue.length === QUEUE_LIMIT) this.stop();
    if (job.kind === "touch") this.touches.add(job.id);
    if (job.kind === "usage") this.saves.set(job.id, job);
    this.queue.push({ job });
    // Keep the job that filled the queue even if synchronous recovery fails.
    if (this.stopped || this.queue.length === QUEUE_LIMIT) return this.recover();
    this.start();
    this.send();
  }

  private send(): void {
    if (!this.worker || this.sent || !this.queue.length) return;
    this.sent = this.queue.length;
    Atomics.store(this.state, 1, 0n);
    try { this.worker.postMessage(this.queue.map(item => item.job)); }
    catch { this.stop(); }
  }

  private acknowledge(count: number): void {
    this.sent = 0;
    for (const { job, done, readers } of this.queue.splice(0, count)) {
      readers?.forEach(finish => finish(true));
      if (job.kind === "touch") this.touches.delete(job.id);
      if (job.kind === "usage" && this.saves.get(job.id) === job) this.saves.delete(job.id);
      done?.();
    }
  }

  private failReaders(): void {
    for (const item of this.queue) item.readers?.forEach(finish => finish(false));
  }

  // Readers never retry a failed save on the request thread.
  waitForSave(): Promise<boolean> {
    const last = this.queue.at(-1);
    if (!last || !this.running || this.pressure) return Promise.resolve(!last);
    const readers = last.readers ??= new Set();
    return new Promise(resolve => {
      const finish = (saved: boolean) => {
        clearTimeout(timer);
        readers.delete(finish);
        resolve(saved);
      };
      const timer = this.setTimer(() => finish(false), READ_WAIT_MS);
      readers.add(finish);
    });
  }

  // Shutdown and tests wait for all jobs already submitted.
  async drain(): Promise<void> {
    if (this.stopped) this.recover();
    const last = this.queue.at(-1);
    if (!last) return;
    return last.saved ??= new Promise<void>((resolve, reject) => { last.done = resolve; last.failed = reject; });
  }

  // After a crash even identical refusals can follow one another. Check the exact ids
  // reserved under the writer lock, never search for a matching action or timestamp.
  private committedBatch(): boolean {
    if (!this.sent) return false;
    let id = Number(Atomics.load(this.state, 1));
    if (!id) return false;
    if (id === -1) return true;
    const query = this.db.prepare(`SELECT 1 FROM action_ledger WHERE id=? AND at IS ? AND actor IS ? AND repo IS ?
      AND task_id IS ? AND run_id IS ? AND action IS ? AND outcome IS ? AND source IS ? AND detail IS ?`);
    for (const { job } of this.queue.slice(0, this.sent)) {
      if (job.kind !== "refusal" && job.kind !== "limit") continue;
      for (const row of job.kind === "limit" ? [job.row] : job.rows) if (!query.get(id++, ...values(row))) return false;
    }
    return true;
  }

  stop(): void {
    this.stopped = true;
    if (this.worker) {
      Atomics.store(this.state, 0, 1n);
      void this.worker.terminate();
      this.worker = null;
      this.local.setDisabled(this.disabled);
      this.pressure = null;
      if (!this.closing || this.pending) this.local.checkWal();
    }
    if (!this.queue.length) return;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        // The worker checks the stop flag under this same lock. Usage snapshots and conditional touches are idempotent.
        const remaining = this.queue.slice(this.committedBatch() ? this.sent : 0);
        writeBatch(this.db, remaining.map(item => item.job), this.bump);
        this.db.exec("COMMIT");
      } catch (error) {
        if ((this.db as Database & { isTransaction?: boolean }).isTransaction) this.db.exec("ROLLBACK");
        throw error;
      }
      this.acknowledge(this.queue.length);
    } catch (error) {
      this.failReaders();
      for (const item of this.queue) item.failed?.(error);
      throw error;
    }
  }

  close(): Promise<void> {
    return this.closing ??= this.finish();
  }

  private async finish(): Promise<void> {
    const worker = this.worker;
    if (!worker) return this.stop();
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.drain().then(() => new Promise<void>(resolve => {
          if (!this.worker) return resolve();
          worker.once("exit", () => resolve());
          worker.postMessage("close");
        })),
        new Promise<void>(resolve => { timer = this.setTimer(resolve, CLOSE_WAIT_MS); }),
      ]);
    } finally {
      clearTimeout(timer);
      // Don't follow a bounded drain with the main connection's full lock wait.
      const wait = this.pending ? Number(this.db.prepare("PRAGMA busy_timeout").get()?.["timeout"]) : 0;
      if (wait > this.timeout) this.db.exec(`PRAGMA busy_timeout = ${this.timeout}`);
      try { this.stop(); }
      finally { if (wait > this.timeout) this.db.exec(`PRAGMA busy_timeout = ${wait}`); }
    }
  }
}
