/**
 * An attempt whose saves give up once its agent has ended, by another process's real write lock on the store's file.
 * Used by the tests of what a launch leaves behind (provider-home.test.ts, pi-gateway.slow.test.ts).
 */
import { DatabaseSync } from "node:sqlite";
import { attemptOpened } from "../src/busy-retry.js";
import { shortWriterWait, type Store } from "../src/store.js";
import { onRetry } from "./sqlite-lock.js";

const STOP = "INSERT INTO run_stop (run, task_ref, requested_by, requested_via, requested_at) SELECT id, task_ref, 'alex', 'cli', started_at FROM run";
/** What ends the wait, with words of the error the save then throws. */
export const GIVES_UP = [
  ["the worker is stopping and the database is still locked", "another process held it", null],
  ["a person pressed Stop meanwhile", "the attempt was stopped", STOP],
  ["another worker took the attempt over", "another worker took this attempt over", "UPDATE claim SET incarnation = 'another worker'"],
] as const;

/** Registers the attempt as this worker's. `agentEnded` locks the database from there on; `free` lets it go. */
export function savesGiveUp(store: Store, runId: number, runner: string, change: string | null): { agentEnded: () => void; free: () => void } {
  const other = new DatabaseSync(store.databaseFile()!);
  shortWriterWait(store, 1);
  attemptOpened(store, runId, { runner, incarnation: null });
  return {
    agentEnded: () => {
      if (change === null) store.workerShutdown = { handoff: false };
      else if (change !== STOP) other.exec(change);
      other.exec("BEGIN IMMEDIATE");
      // A Stop that stood before the save is what the save settles. Only one pressed while it waits ends the wait.
      if (change === STOP) onRetry(store.raw(), () => other.exec(`${change}; COMMIT; BEGIN IMMEDIATE`));
    },
    free: () => { if (other.isTransaction) other.exec("ROLLBACK"); other.close(); },
  };
}
