import { Worker } from "node:worker_threads";
import { withoutLeadTokenEnv } from "./names.js";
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
export type WriterReply = "ready" | "saved" | "clear" | { checkpoint: WalCheckpointInfo } | { pressure: WalCheckpointPressureInfo };

// Enough for a full 1,024-token flush plus a burst of requests, including the batch in flight.
const QUEUE_LIMIT = 2048;
type Pending = { job: RequestWrite; saved?: Promise<void>; done?: () => void; failed?: (error: unknown) => void };

export class RequestWriter {
  private worker: Worker | null = null;
  private stopped = false;
  private disabled = false;
  private pressure: WalBackpressureError | null = null;
  private readonly queue: Pending[] = [];
  private sent = 0;
  private readonly touches = new Set<string>();
  private readonly saves = new Map<string, UsageSave>();
  // Stop flag, first ledger id of the one outstanding transaction, checkpoint handover, commit notification.
  private readonly state = new BigInt64Array(new SharedArrayBuffer(32));
  private closing?: Promise<void>;

  constructor(private db: Database, private file: string, private identity: string | null, private local: WalCheckpointer,
    private options: WalCheckpointOptions, private timeout: number, private bump: string) {}

  get running(): boolean { return this.worker !== null; }

  start(): Worker | null {
    if (this.worker || this.stopped) return this.worker;
    const { clock: _clock, onCheckpoint: _checkpoint, onPressure: _pressure, ...options } = this.options;
    this.disabled = !this.local.isEnabled();
    Atomics.store(this.state, 2, BigInt(this.disabled));
    const workerData: WriterData = { file: this.file, identity: this.identity, state: this.state, timeout: this.timeout, options, bump: this.bump };
    const config = { workerData, env: withoutLeadTokenEnv(process.env) };
    try {
      const worker = import.meta.url.endsWith(".ts")
        ? new Worker(`import('tsx/esm/api').then(tsx => { tsx.register(); return import(${JSON.stringify(new URL("./request-writer-thread.ts", import.meta.url).href)}); });`, { ...config, eval: true })
        : new Worker(new URL("./request-writer-thread.js", import.meta.url), config);
      this.worker = worker;
      this.local.setDisabled(true);
      worker.on("message", (reply: WriterReply) => {
        if (!this.running || reply === "ready") return;
        if (reply === "saved") {
          this.acknowledge(this.sent);
          this.send();
        } else if (reply === "clear") this.pressure = null;
        else if ("checkpoint" in reply) this.options.onCheckpoint?.(reply.checkpoint);
        else {
          const info = reply.pressure;
          if (!this.disabled && info.action === "backpressure") this.pressure = new WalBackpressureError(info.log, info.walBytes);
          this.options.onPressure?.(info);
        }
      });
      worker.on("error", error => console.error("Request writer failed", error));
      worker.once("exit", () => {
        if (!this.running) return;
        this.worker = null;
        this.local.setDisabled(this.disabled);
        if (!this.closing || this.queue.length) this.local.markInitialDirty();
        try { this.stop(); } catch (error) { console.error("Request writes still pending", error); }
      });
      worker.unref();
    } catch (error) {
      console.error("Cannot start request writer", error);
      this.stop();
    }
    return this.worker;
  }

  setDisabled(disabled: boolean): void {
    this.disabled = disabled;
    this.pressure = null;
    Atomics.store(this.state, 2, BigInt(disabled));
    this.worker?.postMessage("toggle");
  }

  assertWriteAllowed(): void { if (this.pressure) throw this.pressure; }

  committed(): void {
    if (!this.disabled && !Atomics.exchange(this.state, 3, 1n)) this.worker?.postMessage("commit");
  }

  pendingUsage(id: string): UsageSave | undefined { return this.saves.get(id); }

  enqueue(job: RequestWrite): void {
    if (job.kind === "touch" && this.touches.has(job.id)) return;
    if (this.queue.length >= QUEUE_LIMIT) this.stop();
    if (job.kind === "touch") this.touches.add(job.id);
    if (job.kind === "usage") this.saves.set(job.id, job);
    this.queue.push({ job });
    if (this.stopped) return this.stop();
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
    for (const { job, done } of this.queue.splice(0, count)) {
      if (job.kind === "touch") this.touches.delete(job.id);
      if (job.kind === "usage" && this.saves.get(job.id) === job) this.saves.delete(job.id);
      done?.();
    }
  }

  // A reader waits only for work already submitted, even under continuous traffic.
  async drain(): Promise<void> {
    if (this.stopped) this.stop();
    const last = this.queue.at(-1);
    if (!last) return;
    return last.saved ??= new Promise<void>((resolve, reject) => { last.done = resolve; last.failed = reject; });
  }

  // After a crash even identical refusals can follow one another. Check the exact ids
  // reserved under the writer lock, never search for a matching action or timestamp.
  private committedBatch(): boolean {
    let id = Number(Atomics.load(this.state, 1));
    if (!this.sent || !id) return false;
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
      this.local.markInitialDirty();
    }
    if (!this.queue.length) return;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        // The worker checks the stop flag under this same lock. Usage snapshots and conditional touches are idempotent.
        const remaining = this.queue.slice(this.committedBatch() ? this.sent : 0);
        writeBatch(this.db, remaining.map(item => item.job), this.bump);
        this.db.exec("COMMIT");
      } catch (error) { this.db.exec("ROLLBACK"); throw error; }
      this.acknowledge(this.queue.length);
    } catch (error) {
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
        new Promise<void>(resolve => { timer = setTimeout(resolve, 5000); }), // guard: bound shutdown before synchronous recovery
      ]);
    } finally {
      clearTimeout(timer);
      this.stop();
    }
  }
}
