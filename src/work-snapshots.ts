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
 * Exact list visits use only completed, unchanged results (beginList). They never join a flight, run ahead,
 * or take a lagged snapshot. The following rules are for speculative chrome and pages only:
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
 * - a key asked for in the last ACTIVE_MS is read again when Work may have changed (and before it ages
 *   out), so the next visit finds one ready instead of waiting.
 * A request that finds none it may take reads as before (the page computes what it lacks).
 */
import { AsyncResource } from "node:async_hooks";
import type { BrowserProjectState } from './browser-workspace.js';
import { projectSummaryOf, type SidebarProject } from './console-chrome.js';
import { readWork, type WorkRead, type WorkResult } from './server/work-read.js';
import type { Store } from './store.js';
import { workCountsByProject, workIndexPage, workStateRows, type WorkIndexOptions, type WorkIndexPage, type WorkProjectCounts, type WorkStateRow } from './work-index.js';
import { LEAD_IDLE_MS } from './lead-voice.js';
import { limitWorkReuse, pageKey, withWorkReads, workReuseUntil, WORK_READ_REUSE_MS } from './work-reads.js';
import type { WorkSummaryAccess } from './work-summary.js';
import { workspaceRevisionOf, type WorkspaceRevision } from './workspace-revision.js';

/** How long after the instant it was read for a snapshot may still be taken (with its revision still current). */
export const SNAPSHOT_MAX_AGE_MS = WORK_READ_REUSE_MS;
/** A snapshot one revision behind is taken only this soon after it was read. */
export const LAGGED_MS = 2_000;
/** A key asked for this recently is read again on a worker when the revision moves. */
const ACTIVE_MS = 10_000;
/** Keys kept (each its latest snapshot), oldest dropped first. */
export const MAX_KEYS = 64;
/** A kept snapshot is read again this long before it would age out, while its reader is active. */
const AGE_AHEAD_MS = 1_500;
/** How often the revision cursor is read while any key is active. */
const WATCH_MS = 100;

/** A work index page (workIndexPage), or with `kind: 'states'` every family's state row (workStateRows; no options). */
export type SnapshotPage = { kind?: 'states'; access: WorkSummaryAccess; options: WorkIndexOptions };
/** What one visit reads: its chrome (for its reader) and its work index pages. */
export type SnapshotJob = {
  now: string;
  chrome: { access: WorkSummaryAccess; actor: string; projects: SidebarProject[]; evidenceRoot: string | null } | null;
  pages: SnapshotPage[];
  /** Exact visits bypass speculative sharing. Only eligible completed lists can be reused. */
  work?: WorkRead;
};
export type WorkSnapshot = {
  revision: string; expiresAt: number; now: string;
  /** The worker's exclusive deadline for another list visit. Absent when reuse cannot be proved. */
  reuseUntil?: number;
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

/** Additional list boundaries, evaluated only in the worker transaction. The workspace deadline includes
 * both runner windows. Lead activity and recently done
 * counts can lapse without a write. A flow or harness ask can depend on folder access outside SQLite. */
function listDeadline(store: Store, now: Date, job: Extract<WorkRead, { kind: 'list' }>, expiresAt: number): number {
  const iso = now.toISOString();
  const bounds = store.handle.prepare(`SELECT
    (SELECT MIN(at) FROM action_ledger WHERE actor = ? AND at > ?) AS lead,
    (SELECT MIN(updated_at) FROM task WHERE state = 'done' AND updated_at >= ?) AS done,
    (SELECT MIN(fast_start_until) FROM task_ref WHERE fast_start_until > ?) AS fast,
    (SELECT MIN(absolute_expiry) FROM flow_unattended_grant WHERE revoked_at IS NULL AND absolute_expiry > ?) AS grantEnd,
    (SELECT MIN(expires_at) FROM release_authority WHERE state = 'open' AND expires_at > ?) AS releaseEnd,
    (SELECT MIN(resets_at) FROM provider_limit WHERE resets_at > ?) AS reset,
    EXISTS(SELECT 1 FROM flow WHERE state = 'active') OR
      EXISTS(SELECT 1 FROM notification WHERE kind = 'harness-problem' AND resolved_at IS NULL) AS externalAsks`)
    .get(`lead for ${job.access.viewer}`,
      new Date(now.getTime() - LEAD_IDLE_MS).toISOString(), new Date(now.getTime() - 86_400_000).toISOString(),
      iso, iso, iso, iso);
  if (!bounds) throw new Error('List boundaries are unavailable');
  if (job.asks && bounds['externalAsks']) limitWorkReuse();
  const at = (field: string) => bounds[field] == null ? Infinity : Date.parse(String(bounds[field]));
  const tomorrow = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  // doneRecently includes the millisecond exactly one day ago.
  return Math.min(expiresAt, tomorrow,
    at('lead') + LEAD_IDLE_MS, at('done') + 86_400_000 + 1, at('fast'), at('grantEnd'), at('releaseEnd'), at('reset'));
}

/** A snapshot read on `store` (a worker's read-only connection): the revision and its boundary, then every read, in one
 * read transaction and one request's work reads, so all of it is one state of the database. */
export function readSnapshot(store: Store, job: SnapshotJob): WorkSnapshot {
  const db = store.handle, now = new Date(job.now);
  db.exec('BEGIN');
  try {
    // Chrome uses strict runner cutoffs. A full Work read also renders
    // inclusive heartbeat facts, valid only at that exact endpoint.
    const revision = workspaceRevisionOf(db, job.work === undefined ? "chrome" : "validator");
    const current = revision.current(), boundary = revision.expiresAt(now), placement = revision.placement();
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
      const expiresAt = input?.kind === 'list' ? listDeadline(store, now, input, boundary) : boundary;
      const reuseUntil = Math.min(expiresAt, now.getTime() + SNAPSHOT_MAX_AGE_MS, workReuseUntil());
      return { revision: current, expiresAt, now: job.now, placement, keys: [], counts, summary, pages,
        ...(input?.kind === 'list' && reuseUntil > now.getTime() ? { reuseUntil } : {}),
        ...(work === undefined ? {} : { work }), ...(firstBuiltAt === null ? {} : { firstBuiltAt }) };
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

export type BackgroundSnapshotFlight = {
  promise: Promise<WorkSnapshot>;
  /** Promote a queued background read into the interactive lane when a foreground request needs it. Return true if
   * promoted or already executing on a worker; return false if promotion could not happen so WorkSnapshots starts a
   * bounded interactive flight instead. */
  promote?: () => boolean;
};

export type WorkSnapshotsOptions = {
  watchMs?: number;
  /** Suppress speculative reads only. A real visit still checks the original revision and expiry. */
  onlyReceipts?: (from: number, to: number) => boolean;
  /** Optional background-lane reader for proactive refreshes. Foreground take() never waits behind a background
   * flight: it promotes a queued refresh or cancels it and starts a bounded interactive flight. */
  readBackground?: (job: SnapshotJob, signal: AbortSignal) => BackgroundSnapshotFlight;
};

type Flight = {
  started: number;
  background: boolean;
  promote: (() => boolean) | null;
  abort: (() => void) | null;
  promise: Promise<WorkSnapshot | null>;
};
type Kept = { job: SnapshotJob; latest: WorkSnapshot | null; flights: Flight[]; askedAt: number; version?: number; identity?: object };

/**
 * The server's snapshots, one per reader, scope and address (snapshotKey): each job reads the chrome and the pages that
 * address asked for last time, over one projection. `read` runs one job on a worker (it rejects when it can't).
 */
export class WorkSnapshots {
  readonly #kept = new Map<string, Kept>();
  readonly #revision: WorkspaceRevision;
  readonly #clock: () => Date;
  readonly #read: (job: SnapshotJob) => Promise<WorkSnapshot>;
  readonly #readBackground: ((job: SnapshotJob, signal: AbortSignal) => BackgroundSnapshotFlight) | undefined;
  readonly #watchMs: number;
  readonly #onlyReceipts: WorkSnapshotsOptions["onlyReceipts"];
  /** The watch outlives the request that armed it, so its own check runs as the server's work, never as that request's. */
  readonly #outside = new AsyncResource("work-snapshots");
  #watch: ReturnType<typeof setInterval> | null = null;
  #seen: string | null = null;
  #closed = false;

  /** `watchMs`: how often an active reader's revision is looked at (0: never read ahead; tests). */
  constructor(revision: WorkspaceRevision, clock: () => Date, read: (job: SnapshotJob) => Promise<WorkSnapshot>, options: WorkSnapshotsOptions = {}) {
    this.#revision = revision;
    this.#clock = clock;
    this.#read = read;
    this.#readBackground = options.readBackground;
    this.#watchMs = options.watchMs ?? WATCH_MS;
    this.#onlyReceipts = options.onlyReceipts;
  }

  /** Capture the probe connection's version BEFORE dispatch. A completed hit is a copy for one request.
   * The caller still runs the same admission and delivery checks as for a worker answer. Never stamp a
   * late answer with the version or time at completion. A failed probe simply disables sharing. */
  beginList(job: SnapshotJob, audience: readonly unknown[], dataVersion: () => number | null) {
    if (this.#closed || job.work?.kind !== 'list') return null;
    const key = 'list:' + JSON.stringify([audience, job.work, job.chrome, job.pages]);
    const version = dataVersion();
    if (version === null) return null;
    const current = () => !this.#closed && dataVersion() === version;
    const stands = (value: WorkSnapshot) => {
      const at = this.#clock().getTime(), read = Date.parse(value.now);
      return value.reuseUntil !== undefined && at >= read && at < value.reuseUntil && at < value.expiresAt
        && at - read < SNAPSHOT_MAX_AGE_MS && this.#revision.current() === value.revision
        && this.#revision.placement?.() === value.placement;
    };
    const entry = this.#kept.get(key);
    if (entry !== undefined) {
      this.#kept.delete(key);
      const value = entry.latest;
      if (entry.version === version && value && stands(value)) {
        this.#kept.set(key, entry);
        return { identity: entry.identity, hit: structuredClone(value), current: () => current() && stands(value) };
      }
    }
    const identity = {};
    return {
      identity, current,
      keep: (value: WorkSnapshot) => {
        if (value.work?.kind !== 'list' || value.now !== job.now || !stands(value) || !current()) return;
        this.#kept.delete(key);
        if (this.#room()) this.#kept.set(key, { identity, job, latest: structuredClone(value), version, flights: [], askedAt: 0 });
      },
    };
  }

  /** Both kinds share one bound. Never evict a running job, which must stay counted until it ends. */
  #room(): boolean {
    if (this.#kept.size < MAX_KEYS) return true;
    const idle = [...this.#kept].find(([, one]) => one.flights.length === 0)?.[0];
    return idle !== undefined && this.#kept.delete(idle);
  }

  /** A snapshot this request may take for `job` (its `now` is the request's): a kept one, the running job's, or a new
   * job's; null when none can be taken (the request reads what it needs itself). */
  async take(job: SnapshotJob, exact = false): Promise<WorkSnapshot | null> {
    if (this.#closed || job.work !== undefined) return null;
    // One job per reader and address (the address's pages): jobs for several open pages run side by side on the
    // workers, each over its own one projection, rather than one longer job holding every page's visit back.
    const key = snapshotKey(job);
    let kept = this.#kept.get(key);
    if (kept === undefined) {
      if (!this.#room()) return null;
      kept = { job, latest: null, flights: [], askedAt: 0 };
    } else this.#kept.delete(key);
    this.#kept.set(key, kept);
    kept.askedAt = Date.now();
    kept.job = job;
    this.#arm();
    const wanted = this.#current();
    if (wanted === null) return null;
    if (this.#takes(kept.latest, wanted, exact)) {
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
      const minStarted = at - (exact ? 0 : 1);
      // Prefer a matching interactive flight; never wait on a background flight as-is.
      let flight: Flight | null = [...kept.flights].reverse().find(one => !one.background && one.started >= minStarted) ?? null;
      if (flight === null) {
        const bg = [...kept.flights].reverse().find(one => one.background && one.started >= minStarted);
        if (bg !== undefined) {
          if (bg.promote !== null && bg.promote()) {
            bg.background = false;
            flight = bg;
          } else {
            bg.abort?.();
            flight = this.#start(kept, at, false);
          }
        } else {
          flight = this.#start(kept, at, false);
        }
      }
      if (flight === null) return null;
      const snapshot = await flight.promise;
      if (snapshot === null) return null; // the worker could not read it: the page reads for itself
      const now = this.#current();
      if (now !== null && this.#takes(snapshot, now, exact)) return snapshot;
    }
    return null;
  }

  /** Whether a request at revision `wanted` (and now) may take `snapshot`. */
  #takes(snapshot: WorkSnapshot | null, wanted: number, exact: boolean): boolean {
    if (snapshot === null) return false;
    const now = this.#clock().getTime(), read = Date.parse(snapshot.now), behind = wanted - revisionNumber(snapshot.revision);
    if (!(behind >= 0 && behind <= (exact ? 0 : 1)) || now >= snapshot.expiresAt || now < read || now - read > SNAPSHOT_MAX_AGE_MS) return false;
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
  #start(kept: Kept, started: number, background = false): Flight | null {
    if (kept.flights.length >= 2 || this.#closed) return null;
    const job: SnapshotJob = { ...kept.job, now: this.#clock().toISOString() };
    const keys = job.pages.map(one => pageKey(one.access, one.options, one.kind));
    const useBackground = background && this.#readBackground !== undefined;
    let rawPromise: Promise<WorkSnapshot>;
    let promote: (() => boolean) | null = null;
    let abort: (() => void) | null = null;
    if (useBackground) {
      const controller = new AbortController();
      const handle = this.#readBackground!(job, controller.signal);
      rawPromise = handle.promise;
      promote = handle.promote ?? null;
      abort = () => controller.abort();
    } else {
      rawPromise = this.#read(job);
    }
    const flight: Flight = { started, background: useBackground, promote, abort, promise: Promise.resolve(null) };
    flight.promise = rawPromise.then(read => {
      const snapshot: WorkSnapshot = { ...read, keys };
      const latest = kept.latest;
      if (latest === null || revisionNumber(snapshot.revision) >= revisionNumber(latest.revision)) kept.latest = snapshot;
      return snapshot;
    }, () => null).finally(() => { kept.flights = kept.flights.filter(one => one !== flight); });
    kept.flights.push(flight);
    return flight;
  }

  /** Read this key again at `wanted`, unless a job started there already runs (or a background-lane key already has a flight). */
  #refresh(kept: Kept, wanted: number): void {
    if (kept.flights.some(flight => flight.started >= wanted)) return;
    // Keep at most one proactive background flight in-flight so interactive take() always has a free flight slot
    // (within the 2-flight bound) if a background flight cannot be promoted.
    if (this.#readBackground !== undefined && kept.flights.length > 0) return;
    this.#start(kept, wanted, true);
  }

  /** While any reader is active, read it again when the revision moves (never more than two jobs at once per reader). */
  #arm(): void {
    if (this.#watch !== null || this.#closed || this.#watchMs <= 0) return;
    this.#watch = setInterval(() => {
      let revision: string;
      try { revision = this.#outside.runInAsyncScope(() => this.#revision.current()); } catch { return; }
      const active = [...this.#kept.values()].filter(kept => kept.job.work === undefined && Date.now() - kept.askedAt <= ACTIVE_MS);
      if (active.length === 0) { clearInterval(this.#watch!); this.#watch = null; return; }
      const wanted = revisionNumber(revision), moved = revision !== this.#seen, now = this.#clock().getTime();
      this.#seen = revision;
      // Read again when the revision moved, or before the kept one ages out (relative words, a quiet database).
      for (const kept of active) {
        const latest = kept.latest;
        if (latest === null || now - Date.parse(latest.now) >= SNAPSHOT_MAX_AGE_MS - AGE_AHEAD_MS
          || (moved && revisionNumber(latest.revision) < wanted
            && (now >= latest.expiresAt || !this.#onlyReceipts?.(revisionNumber(latest.revision), wanted)))) this.#refresh(kept, wanted);
      }
    }, this.#watchMs);
    this.#watch.unref();
  }

  close(): void {
    this.#closed = true;
    if (this.#watch !== null) clearInterval(this.#watch);
    this.#watch = null;
    for (const kept of this.#kept.values()) {
      for (const flight of kept.flights) if (flight.background) flight.abort?.();
    }
    this.#kept.clear();
  }
}
