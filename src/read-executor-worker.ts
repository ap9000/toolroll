import { dashboardRows } from "./page-dashboard.js";
import { parentPort, workerData } from 'node:worker_threads';
import { ownedRunsSql, type Store } from './store.js';
import { withPageSnapshot, workReadsOf } from "./work-reads.js";
import { openReadWorkerStore } from './read-worker-connection.js';
import { workCountsByProject, workIndexPage, workIndexHeadlines } from './work-index.js';
import { projectSummaryOf } from './console-chrome.js';
import { verifyLedgerChain } from './ledger-chain.js';
import { readSnapshot } from './work-snapshots.js';
import { leadObservations, type LeadObservationJob } from './lead-follow.js';
import { proveReadOnly, type ReadJob, type ReadReply } from './read-executor.js';
import { cacheStatements } from './worker-statement-cache.js';

/** One read-only connection per worker (read-executor.ts). Jobs arrive one at a time. */
let store: Store | null = null;
function connection(): Store {
  if (store !== null) return store;
  // Opened read-only (SQLITE_OPEN_READONLY) with the shared connection profile (db-tuning.ts: 32 MiB cache, temp in
  // memory): the database file and anything attached refuse every write, proved below. query_only is not set because it
  // also refuses the in-memory temp tables a snapshot keeps its one materialized projection in (work-reads.ts,
  // work-snapshots.ts).
  const opened = openReadWorkerStore(String((workerData as { file: string }).file));
  proveReadOnly(opened.handle);
  // Its plain reads are compiled once and kept for the worker's life (worker-statement-cache.ts), as work-reads.ts's saving
  // store reads through its own handle.
  return store = Object.create(opened, { db: { value: cacheStatements(opened.handle) } }) as Store;
}

function ledgerWalk(store: Store, job: Extract<ReadJob, { kind: 'ledger-chain' }>) {
  if (store.openedFileIdentity !== job.fileIdentity || !store.databaseFileCurrent()) throw new Error('The ledger database changed.');
  const db = store.handle;
  db.exec('BEGIN');
  try { return verifyLedgerChain(db, undefined, job.now); }
  finally { db.exec('ROLLBACK'); }
}

/** Resolve same-lease descendants once for the observation page. The individual stop checks still read
 * witnesses and process state. A missed run (including any revision) takes its normal single-run path. */
function observePage(store: Store, job: LeadObservationJob) {
  return withPageSnapshot(store, () => {
    const ids = store.handle.prepare(`SELECT r.id FROM task_ref t JOIN run r ON r.id = (
        SELECT MAX(x.id) FROM run x WHERE x.task_ref=t.id AND x.role IN ('builder','scout') AND x.finished_at IS NOT NULL)
      WHERE t.backend='built-in' AND t.external_id IN (SELECT value FROM json_each(?))
        AND t.repo IN (SELECT value FROM json_each(?))`).all(JSON.stringify(job.ids), JSON.stringify(job.grant.repos));
    if (ids.length) {
      const groups = new Map<number, Record<string, unknown>[]>();
      for (const row of store.handle.prepare(ownedRunsSql(true)).all(JSON.stringify(ids.map(row => row["id"])))) {
        const root = Number(row["root"]);
        const group = groups.get(root) ?? [];
        group.push(row);
        groups.set(root, group);
      }
      workReadsOf(store)?.seed(ownedRunsSql(false), "all", [...groups].map(([id, rows]) => [[id], rows] as const));
    }
    return leadObservations(store, job);
  });
}

parentPort!.on('message', ({ id, job }: { id: number; job: ReadJob }) => {
  let reply: ReadReply;
  try {
    const now = new Date(job.now);
    const value = job.kind === 'work-index-page' ? workIndexPage(connection(), now, job.access, job.options)
      : job.kind === 'page-dashboard' ? dashboardRows(connection(), job)
      : job.kind === 'page-task-status' ? workIndexHeadlines(connection(), now, job.ids, job.repo, job.viewer, job.root)
      : job.kind === 'work-counts' ? workCountsByProject(connection(), now, job.access)
      : job.kind === 'project-summary' ? projectSummaryOf(connection(), now, job.access, job.actor, job.projects, job.evidenceRoot ?? undefined)
      : job.kind === 'ledger-chain' ? ledgerWalk(connection(), job)
      : job.kind === 'snapshot' ? readSnapshot(connection(), job.job)
      : job.kind === 'lead-observations' ? observePage(connection(), job.job)
      // Warm-up (read-executor.ts warm): open the connection and run one Work count that is thrown away.
      : job.kind === 'warm' ? (workCountsByProject(connection(), now, { principal: 'operator', repos: null, includeUnplaced: true }), null)
      : (() => { throw new Error('Unknown read.'); })();
    reply = { id, ok: true, value };
  } catch (error) {
    reply = { id, ok: false, error: { name: error instanceof Error ? error.name : 'Error', message: error instanceof Error ? error.message : String(error) } };
  }
  parentPort!.postMessage(reply);
});
