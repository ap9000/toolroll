import { openStoreReadOnly, type Store } from './store.js';

/** A read worker's connection (read-executor-worker.ts): read-only at the current schema, query-only on top, and the
 * same settings profile every Store connection gets (db-tuning.ts). */
export function openReadWorkerStore(file: string): Store {
  const opened = openStoreReadOnly(file);
  if (opened === null) throw new Error('The read worker could not open the database read-only at the current schema.');
  opened.handle.exec('PRAGMA query_only=1;');
  return opened;
}
