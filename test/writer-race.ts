import { DatabaseSync } from "node:sqlite";
import { vi } from "vitest";
import { shortWriterWait, type Store } from "../src/store.js";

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
