/**
 * retryWriteOnBusy: a stop that arrives while it awaits the lock check wins over the write, and past its budget a stale
 * busy mark never skips the one zero-wait try (a shutdown lease release must not be left to expire).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test } from "vitest";
import { retryWriteOnBusy, writeOrWait } from "./busy-retry.js";
import { markWriterBusy } from "./loop-yield.js";
import { openStore, shortWriterWait, type Store } from "./store.js";

let dir: string;
let store: Store;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "so-busy-retry-"));
  store = openStore(join(dir, "orders.db"));
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a stop that arrives while the lock check is awaited wins: the write never runs", async () => {
  let stopped = false;
  let writes = 0;
  const pending = retryWriteOnBusy(store, () => { writes++; return true; }, { shouldStop: () => stopped });
  stopped = true; // lands after the call starts, before its first await resumes
  const result = await pending;
  expect(result.ok).toBe(false);
  expect(writes).toBe(0);
});

test("past the budget, a stale busy mark still gets one zero-wait try once the lock has cleared", async () => {
  markWriterBusy(store);
  let writes = 0;
  const result = await retryWriteOnBusy(store, () => { writes++; return "released"; }, { budgetMs: 0 });
  expect(result).toEqual({ ok: true, value: "released" });
  expect(writes).toBe(1);
});

test("a write that meets the lock after other work of its own is made again until the lock is free", async () => {
  shortWriterWait(store, 1);
  const other = new DatabaseSync(join(dir, "orders.db"));
  let tries = 0;
  try {
    expect(await writeOrWait(store, async () => {
      if (++tries <= 3) other.exec("BEGIN IMMEDIATE");
      await Promise.resolve();
      try { return store.transact(() => "handed back"); } finally { if (other.isTransaction) other.exec("ROLLBACK"); }
    })).toBe("handed back");
    expect(tries).toBe(4);
  } finally { other.close(); }
});

test("a store closed while a write waits for the lock ends the wait: the write never runs", async () => {
  const other = new DatabaseSync(join(dir, "orders.db"));
  let writes = 0, met = 0;
  other.exec("BEGIN IMMEDIATE");
  try {
    const result = await retryWriteOnBusy(store, () => { writes++; }, { budgetMs: 2_000, onBusy: () => { met++; setImmediate(() => store.close()); } });
    expect(result.ok).toBe(false);
    expect([writes, met]).toEqual([0, 1]);
  } finally { other.close(); }
});
