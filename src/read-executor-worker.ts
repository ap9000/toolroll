import { parentPort, workerData } from 'node:worker_threads';
import { openStoreReadOnly, type Store } from './store.js';
import { workCountsByProject, workIndexPage } from './work-index.js';
import { projectSummaryOf } from './console-chrome.js';
import { readSnapshot } from './work-snapshots.js';
import { proveReadOnly, type ReadJob, type ReadReply } from './read-executor.js';
import { cacheStatements } from './worker-statement-cache.js';

/** One read-only, query-only connection per worker (read-executor.ts). Jobs arrive one at a time. */
let store: Store | null = null;
function connection(): Store {
  if (store !== null) return store;
  const opened = openStoreReadOnly(String((workerData as { file: string }).file));
  if (opened === null) throw new Error('The read worker could not open the database read-only at the current schema.');
  // The connection is opened read-only (SQLITE_OPEN_READONLY): the database file and anything attached refuse every
  // write, proved below. query_only is not set because it also refuses the in-memory temp tables a snapshot keeps its
  // one materialized projection in (work-reads.ts, work-snapshots.ts).
  opened.handle.exec('PRAGMA temp_store=MEMORY; PRAGMA cache_size=-16000;');
  proveReadOnly(opened.handle);
  // Its plain reads are compiled once and kept for the worker's life (worker-statement-cache.ts), as work-reads.ts's saving
  // store reads through its own handle.
  return store = Object.create(opened, { db: { value: cacheStatements(opened.handle) } }) as Store;
}

parentPort!.on('message', ({ id, job }: { id: number; job: ReadJob }) => {
  let reply: ReadReply;
  try {
    const now = new Date(job.now);
    const value = job.kind === 'work-index-page' ? workIndexPage(connection(), now, job.access, job.options)
      : job.kind === 'work-counts' ? workCountsByProject(connection(), now, job.access)
      : job.kind === 'project-summary' ? projectSummaryOf(connection(), now, job.access, job.actor, job.projects, job.evidenceRoot ?? undefined)
      : job.kind === 'snapshot' ? readSnapshot(connection(), job.job)
      : (() => { throw new Error('Unknown read.'); })();
    reply = { id, ok: true, value };
  } catch (error) {
    reply = { id, ok: false, error: { name: error instanceof Error ? error.name : 'Error', message: error instanceof Error ? error.message : String(error) } };
  }
  parentPort!.postMessage(reply);
});
