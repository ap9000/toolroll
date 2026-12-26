import { DatabaseSync, StatementSync } from "node:sqlite";
import { vi } from "vitest";
import { isDatabaseBusy, shortWriterWait, type Store } from "../src/store.js";

/** Another writer wins just before a transaction, even if a probe just saw a free database. */
export async function raceWrite(store: Store, run: () => Promise<unknown>, ready = () => true): Promise<number> {
  const wait = Number(store.handle.prepare("PRAGMA busy_timeout").get()?.["timeout"]);
  shortWriterWait(store, 400);
  const writer = new DatabaseSync(store.databaseFile()!);
  const transact = store.transact.bind(store);
  let elapsed = 0;
  const race = vi.spyOn(store, "transact").mockImplementation(body => {
    if (elapsed || !ready()) return transact(body);
    writer.exec("BEGIN IMMEDIATE");
    const sent = performance.now();
    try { return transact(body); } finally {
      elapsed = performance.now() - sent;
      writer.exec("ROLLBACK");
    }
  });
  try { await run(); } finally {
    race.mockRestore();
    writer.close();
    shortWriterWait(store, wait);
  }
  if (!elapsed) throw new Error("No transaction raced the writer");
  return elapsed;
}

/** How long this thread's statements waited on another writer's lock, in the time SQLite was told to wait. A slow or
 * busy machine stretches elapsed time, never this. */
export function lockWaits(store: Store): { total: () => number; stop: () => void } {
  let inForce = Number(store.handle.prepare("PRAGMA busy_timeout").get()?.["timeout"]), total = 0;
  const undo = [[DatabaseSync.prototype, "exec"], ...["run", "get", "all"].map(name => [StatementSync.prototype, name])].map(([on, name]) => {
    const target = on as object, key = name as string, original = Reflect.get(target, key) as (...args: unknown[]) => unknown;
    Reflect.set(target, key, function (this: unknown, ...args: unknown[]) {
      const set = /^PRAGMA busy_timeout = (\d+)/.exec(String(args[0]))?.[1];
      if (set !== undefined) inForce = Number(set);
      try { return Reflect.apply(original, this, args); } catch (error) {
        if (isDatabaseBusy(error)) total += inForce;
        throw error;
      }
    });
    return () => { Reflect.set(target, key, original); };
  });
  return { total: () => total, stop: () => { for (const one of undo) one(); } };
}
