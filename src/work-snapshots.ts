/**
 * One read of the work projection per page visit, on a read worker (docs/server-performance.md): the sidebar's states,
 * the Tasks count and every work index page the visit reads, computed together in ONE worker job, over one read
 * transaction and one materialized projection (work-reads.ts), instead of each read computing the projection again —
 * on a worker, or, when a worker's answer came back after the revision moved, on the request thread.
 *
 * Cache metadata only: nothing here decides who may see what. A snapshot is read for one reader's exact, already
 * admitted access (the request that asked computed it), and kept under a key spelling every input it read (the
 * reader's name, their admitted access, their sidebar's projects, the evidence root, the page list), so a snapshot read
 * for one account or scope is never handed to another. The request that receives one still proves its cookie and route
 * again after the wait (serve.ts) before anything renders.
 *
 * Freshness, honestly bounded:
 * - a snapshot names the workspace revision and clock boundary it read, inside its own read transaction, so it never
 *   stands for anything newer than it read (the revision is read before the rows);
 * - a request takes one at the revision current when it is handed over, or one revision behind (the revision moves
 *   several times a second while agents work, and a projection read takes longer than that) — that only within
 *   LAGGED_MS of its read and only while the placement revision stands (no task moved between projects since);
 * - never past its clock boundary (a lease, hold, liveness window or mode ending: workspace-revision.ts), nor
 *   SNAPSHOT_MAX_AGE_MS after the instant it was read for (relative words stay within one request's reuse window,
 *   work-reads.ts WORK_READ_REUSE_MS);
 * - concurrent requests for the same key share one job; a request whose revision moved past the running job waits for
 *   a newer job (started at once, never a pile-up), at most twice in all: at most two jobs per key run at a time, and
 *   a key with jobs running is never dropped from the cache;
 * - a key asked for in the last ACTIVE_MS is read again on a worker as soon as the revision moves (and before it ages
 *   out), so the next visit finds one ready instead of waiting.
 * A request that finds none it may take reads as before (the page computes what it lacks).
 */
import type { BrowserProjectState } from './browser-workspace.js';
import { projectSummaryOf, type SidebarProject } from './console-chrome.js';
import { readWork, type WorkRead, type WorkResult } from './server/work-read.js';
import type { Store } from './store.js';
import { workCountsByProject, workIndexPage, workStateRows, type WorkIndexOptions, type WorkIndexPage, type WorkProjectCounts, type WorkStateRow } from './work-index.js';
import { pageKey, withWorkReads } from './work-reads.js';
import type { WorkSummaryAccess } from './work-summary.js';
import { workspaceRevisionOf, type WorkspaceRevision } from './workspace-revision.js';

/** How long after the instant it was read for a snapshot may still be taken (with its revision still current). */
export const SNAPSHOT_MAX_AGE_MS = 5_000;
/** A snapshot one revision behind is taken only this soon after it was read. */
export const LAGGED_MS = 2_000;
/** A key asked for this recently is read again on a worker when the revision moves. */
const ACTIVE_MS = 10_000;
/** Keys kept (each its latest snapshot), oldest dropped first. */
export const MAX_KEYS = 64;
/** A kept snapshot is read again this long before it would age out, while its reader is active. */
const AGE_AHEAD_MS = 1_500;
/** How often the revision is looked at while any key is active (one PRAGMA data_version when nothing moved). */
const WATCH_MS = 100;

/** A work index page (workIndexPage), or with `kind: 'states'` every family's state row (workStateRows; no options). */
export type SnapshotPage = { kind?: 'states'; access: WorkSummaryAccess; options: WorkIndexOptions };
/** What one visit reads: its chrome (for its reader) and its work index pages. */
export type SnapshotJob = {
  now: string;
  chrome: { access: WorkSummaryAccess; actor: string; projects: SidebarProject[]; evidenceRoot: string | null } | null;
  pages: SnapshotPage[];
  /** Exact visits go straight to the executor, never through the speculative cache. */
  work?: WorkRead;
};
export type WorkSnapshot = {
  revision: string; expiresAt: number; now: string;
  /** The placement revision it read (workspace-revision.ts WORKSPACE_PLACEMENT_KEY). */
  placement: string;
  /** The pageKey of each page, in order (set where the job was started). */
  keys: string[];
  counts: WorkProjectCounts[] | null; summary: BrowserProjectState[] | null;
  work?: WorkResult;
  /** A legacy installation's first result, to record only on an accepted read. */
  firstBuiltAt?: string;
  /** In job order. A refused cursor or failed read rejects the entire job. */
  pages: (WorkIndexPage | WorkStateRow[])[];
};

/** A snapshot read on `store` (a worker's read-only connection): the revision and its boundary, then every read, in one
 * read transaction and one request's work reads, so all of it is one state of the database. */
export function readSnapshot(store: Store, job: SnapshotJob): WorkSnapshot {
  const db = store.handle, now = new Date(job.now);
  db.exec('BEGIN');
  try {
    const revision = workspaceRevisionOf(db);
    const current = revision.current(), expiresAt = revision.expiresAt(now), placement = revision.placement();
    return withWorkReads(() => {
      const chrome = job.chrome;
      let input = job.work;
      // Until the first success is stamped, deciding whether to show setup may scan the entire run history.
      const checkSetup = input?.asks?.steps != null || (input?.kind === 'list' && input.welcome);
      const firstBuiltAt = checkSetup ? store.installationFact('first-success-at') ?? store.firstBuiltAt() : null;
      if (firstBuiltAt !== null && input) {
        const asks = input.asks && { ...input.asks, steps: null };
        input = input.kind === 'list' ? { ...input, asks, welcome: false } : { ...input, asks };
      }
      const work = input === undefined ? undefined : readWork(store, now, input);
      const counts = chrome === null ? null : work?.kind === 'list' && work.counts !== null ? work.counts : workCountsByProject(store, now, chrome.access);
      const summary = chrome === null ? null : projectSummaryOf(store, now, chrome.access, chrome.actor, chrome.projects, chrome.evidenceRoot ?? undefined);
      const pages = job.pages.map(one => one.kind === 'states' ? workStateRows(store, now, one.access) : workIndexPage(store, now, one.access, one.options));
      return { revision: current, expiresAt, now: job.now, placement, keys: [], counts, summary, pages, ...(work === undefined ? {} : { work }), ...(firstBuiltAt === null ? {} : { firstBuiltAt }) };
    });
  } finally {
    try { db.exec('COMMIT'); } catch { /* a read transaction: nothing to keep */ }
  }
}

/** The key one snapshot is kept under: every input it reads. */
export function snapshotKey(job: SnapshotJob): string {
  const chrome = job.chrome === null ? null
    : [job.chrome.actor, pageKey(job.chrome.access, {}), job.chrome.projects.map(one => [one.path, one.name]), job.chrome.evidenceRoot];
  return JSON.stringify([chrome, job.pages.map(one => pageKey(one.access, one.options, one.kind))]);
}

const revisionNumber = (revision: string): number => Number(/^v1:(\d+)$/.exec(revision)?.[1] ?? NaN);

type Flight = { started: number; promise: Promise<WorkSnapshot | null> };
type Kept = { job: SnapshotJob; latest: WorkSnapshot | null; flights: Flight[]; askedAt: number };

/**
 * The server's snapshots, one per reader, scope and address (snapshotKey): each job reads the chrome and the pages that
 * address asked for last time, over one projection. `read` runs one job on a worker (it rejects when it can't).
 */
export class WorkSnapshots {
  readonly #kept = new Map<string, Kept>();
  readonly #revision: WorkspaceRevision;
  readonly #clock: () => Date;
  readonly #read: (job: SnapshotJob) => Promise<WorkSnapshot>;
  readonly #watchMs: number;
  #watch: ReturnType<typeof setInterval> | null = null;
  #seen: string | null = null;
  #closed = false;

  /** `watchMs`: how often an active reader's revision is looked at (0: never read ahead; tests). */
  constructor(revision: WorkspaceRevision, clock: () => Date, read: (job: SnapshotJob) => Promise<WorkSnapshot>, options: { watchMs?: number } = {}) {
    this.#revision = revision;
    this.#clock = clock;
    this.#read = read;
    this.#watchMs = options.watchMs ?? WATCH_MS;
  }

  /** A snapshot this request may take for `job` (its `now` is the request's): a kept one, the running job's, or a new
   * job's; null when none can be taken (the request reads what it needs itself). */
  async take(job: SnapshotJob): Promise<WorkSnapshot | null> {
    if (this.#closed || job.work !== undefined) return null;
    // One job per reader and address (the address's pages): jobs for several open pages run side by side on the
    // workers, each over its own one projection, rather than one longer job holding every page's visit back.
    const key = snapshotKey(job);
    let kept = this.#kept.get(key);
    if (kept === undefined) {
      // Full: drop the oldest key with no job running (a key's jobs stay counted against it until they end). With
      // every key busy, this request reads for itself.
      if (this.#kept.size >= MAX_KEYS) {
        const idle = [...this.#kept].find(([, one]) => one.flights.length === 0)?.[0];
        if (idle === undefined) return null;
        this.#kept.delete(idle);
      }
      kept = { job, latest: null, flights: [], askedAt: 0 };
    } else this.#kept.delete(key);
    this.#kept.set(key, kept);
    kept.askedAt = Date.now();
    kept.job = job;
    this.#arm();
    const wanted = this.#current();
    if (wanted === null) return null;
    if (this.#takes(kept.latest, wanted)) {
      // Taken one behind: read the current one now, for the next visit.
      if (revisionNumber(kept.latest!.revision) < wanted) this.#refresh(kept, wanted);
      return kept.latest;
    }
    // A running job started at a revision this request may take (its snapshot reads that revision or a newer one). When
    // the revision moved on by more than one while it ran, the request waits once more, for the newest job (an approval
    // or a lease that changed meanwhile must not be pinned into the page), then reads for itself.
    for (let wait = 0; wait < 2; wait++) {
      const at = wait === 0 ? wanted : this.#current();
      if (at === null) return null;
      const running = [...kept.flights].reverse().find(flight => flight.started >= at - 1);
      const flight = running ?? this.#start(kept, at);
      if (flight === null) return null;
      const snapshot = await flight.promise;
      if (snapshot === null) return null; // the worker could not read it: the page reads for itself
      const now = this.#current();
      if (now !== null && this.#takes(snapshot, now)) return snapshot;
    }
    return null;
  }

  /** Whether a request at revision `wanted` (and now) may take `snapshot`. */
  #takes(snapshot: WorkSnapshot | null, wanted: number): boolean {
    if (snapshot === null) return false;
    const now = this.#clock().getTime(), read = Date.parse(snapshot.now), behind = wanted - revisionNumber(snapshot.revision);
    if (!(behind >= 0 && behind <= 1) || now >= snapshot.expiresAt || now < read || now - read > SNAPSHOT_MAX_AGE_MS) return false;
    if (behind === 0) return true;
    // One behind: only briefly, and only while no task moved between projects (or a project changed) since: a reader
    // limited to some projects must never be shown a task that has left them.
    let placement: string | undefined;
    try { placement = this.#revision.placement?.(); } catch { return false; }
    return now - read <= LAGGED_MS && placement !== undefined && placement === snapshot.placement;
  }

  #current(): number | null {
    try { const value = revisionNumber(this.#revision.current()); return Number.isFinite(value) ? value : null; } catch { return null; }
  }

  /** One more job for this key, unless two run already (then null). */
  #start(kept: Kept, started: number): Flight | null {
    if (kept.flights.length >= 2 || this.#closed) return null;
    const job: SnapshotJob = { ...kept.job, now: this.#clock().toISOString() };
    const keys = job.pages.map(one => pageKey(one.access, one.options, one.kind));
    const flight: Flight = { started, promise: Promise.resolve(null) };
    flight.promise = this.#read(job).then(read => {
      const snapshot: WorkSnapshot = { ...read, keys };
      const latest = kept.latest;
      if (latest === null || revisionNumber(snapshot.revision) >= revisionNumber(latest.revision)) kept.latest = snapshot;
      return snapshot;
    }, () => null).finally(() => { kept.flights = kept.flights.filter(one => one !== flight); });
    kept.flights.push(flight);
    return flight;
  }

  /** Read this key again at `wanted`, unless a job started there already runs. */
  #refresh(kept: Kept, wanted: number): void {
    if (kept.flights.some(flight => flight.started >= wanted)) return;
    this.#start(kept, wanted);
  }

  /** While any reader is active, read it again when the revision moves (never more than two jobs at once per reader). */
  #arm(): void {
    if (this.#watch !== null || this.#closed || this.#watchMs <= 0) return;
    this.#watch = setInterval(() => {
      let revision: string;
      try { revision = this.#revision.current(); } catch { return; }
      const active = [...this.#kept.values()].filter(kept => Date.now() - kept.askedAt <= ACTIVE_MS);
      if (active.length === 0) { clearInterval(this.#watch!); this.#watch = null; return; }
      const wanted = revisionNumber(revision), moved = revision !== this.#seen, now = this.#clock().getTime();
      this.#seen = revision;
      // Read again when the revision moved, or before the kept one ages out (relative words, a quiet database).
      for (const kept of active)
        if (kept.latest === null || (moved && revisionNumber(kept.latest.revision) < wanted)
          || now - Date.parse(kept.latest.now) >= SNAPSHOT_MAX_AGE_MS - AGE_AHEAD_MS) this.#refresh(kept, wanted);
    }, this.#watchMs);
    this.#watch.unref();
  }

  close(): void {
    this.#closed = true;
    if (this.#watch !== null) clearInterval(this.#watch);
    this.#watch = null;
    this.#kept.clear();
  }
}
