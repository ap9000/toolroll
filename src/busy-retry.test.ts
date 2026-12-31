/**
 * retryWriteOnBusy: a stop that arrives while it awaits the lock check wins over the write, and past its budget a stale
 * busy mark never skips the one zero-wait try (a shutdown lease release must not be left to expire).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test } from "vitest";
import { SaveChanged } from "./asked-first.js";
import { saveGaveUp, AttemptLost, attemptOpened, attemptOpenedWithin, nameBusyWrite, retryWriteOnBusy, saveAttempt, writeOrWait } from "./busy-retry.js";
import { markWriterBusy, WRITER_WAIT_MS, writerRecentlyBusy } from "./loop-yield.js";
import { CONCURRENT_WRITER_WAIT_MS, isDatabaseBusy, openStore, shortWriterWait, type Store } from "./store.js";
import { playsAnotherProcess } from "../test/no-programs-in-saves.js";
import { onRetry } from "../test/sqlite-lock.js";
import { insertRepair } from "../test/child-host.js";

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
  const other = playsAnotherProcess(new DatabaseSync(join(dir, "orders.db")));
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

const NOW = new Date("2026-12-29T12:00:00.000Z");
const MINE = { runner: "local", incarnation: "me" };
/** An attempt under its claim, opened by this worker unless `opened` is false. */
function attempt(opened = true): number {
  store.createTask({ id: "saving", title: "Saving" }, NOW);
  const taskRef = store.refFor("built-in", "saving").id;
  store.handle.prepare("INSERT INTO claim (lease_id, task_ref, lease_generation, runner, incarnation, acquired_at, expires_at, heartbeat_at) VALUES ('lease-1', ?, 1, 'local', 'me', ?, ?, ?)")
    .run(taskRef, ...[0, 60_000, 0].map(ms => new Date(NOW.getTime() + ms).toISOString()));
  const run = store.startRun({ taskRef, leaseId: "lease-1", runner: "local", branch: "task", worktree: dir, now: NOW,
    route: { routeDigest: "legacy", phase: "build", provider: "claude", model: "claude-sonnet-4-6", chosen: "legacy" } });
  if (opened) attemptOpened(store, run, MINE);
  return run;
}
/** Another process with SQLite's real write lock, which runs `change` under it. */
function locked(change = ""): { other: DatabaseSync; free: () => void } {
  const other = new DatabaseSync(join(dir, "orders.db"));
  other.exec(`BEGIN IMMEDIATE; ${change}`);
  return { other, free: () => other.exec("COMMIT") };
}
const saving = (run: number, write: () => void, clock = () => NOW) => saveAttempt(store, run, "a test", clock, write);

async function duringWait(run: number, write: () => void, change: () => void, refusals = 1): Promise<void> {
  let changed = false;
  const restore = onRetry(store.raw(), () => { change(); changed = true; }, refusals);
  try { await saving(run, write); } finally {
    restore();
    expect(changed, "the save retried after SQLite refused it").toBe(true);
  }
}

const TAKEN = {
  "another worker of this computer": "UPDATE claim SET incarnation = 'next'",
  "another computer": "UPDATE claim SET runner = 'other'",
};
const STOP = "INSERT INTO run_stop (run, task_ref, requested_by, requested_via, requested_at) SELECT id, task_ref, 'alex', 'cli', started_at FROM run WHERE parent_run IS NULL";
const OVER = {
  "a person presses Stop": STOP,
  "the attempt is ended": "UPDATE run SET outcome = 'failed'",
  "its claim is released": "UPDATE claim SET released_at = '2026-12-29T12:00:00.000Z'",
  "a newer claim has the task": "INSERT INTO claim (lease_id, task_ref, lease_generation, runner, acquired_at, expires_at, heartbeat_at) SELECT 'lease-2', task_ref, 2, 'other', acquired_at, expires_at, heartbeat_at FROM claim",
  "its claim is gone": "DELETE FROM claim",
  "its claim expires": "UPDATE claim SET expires_at = '2026-12-29T12:00:00.000Z'",
};

test("a changed save of an attempt stays retryable and keeps its reason", async () => {
  const run = attempt(), changed = new SaveChanged();
  await expect(saveAttempt(store, run, "a result", () => NOW, () => { throw changed; })).rejects.toBe(changed);
  expect(saveGaveUp(changed)).toBe(true);
});

test("a save of an attempt survives three lock refusals and is made once", async () => {
  shortWriterWait(store, 1);
  const run = attempt(), { other, free } = locked();
  let writes = 0;
  try {
    await duringWait(run, () => { writes++; }, free, 3);
    expect(writes).toBe(1);
  } finally { other.close(); }
});

test("an attempt nobody registered doesn't wait: its save meets the lock as any write does", async () => {
  shortWriterWait(store, 1);
  const run = attempt(false), { other } = locked();
  let writes = 0;
  try {
    await expect(saving(run, () => { writes++; })).rejects.toSatisfy(isDatabaseBusy);
    expect(writes).toBe(0);
  } finally { other.close(); }
});

const STOPS = [
  ["the worker is stopping", "worker"],
  ["only its project is stopping", "project"],
  ...Object.entries(OVER),
] as const;
test.each(STOPS)("the wait for a lock ends soon when %s", async (_, change) => {
  shortWriterWait(store, 1);
  const run = attempt(), { other } = locked();
  let writes = 0, stopping = false;
  attemptOpened(store, run, { ...MINE, shouldStop: () => stopping });
  const began = performance.now();
  try {
    const ended = await duringWait(run, () => { writes++; }, () => {
      if (change === "worker") store.workerShutdown = { handoff: false };
      else if (change === "project") stopping = true;
      else other.exec(`${change}; COMMIT; BEGIN IMMEDIATE`);
    }).catch((error: unknown) => error);
    // Only a stop of the worker's own leaves the database as the reason: the attempt itself goes on.
    const local = change === "worker" || change === "project";
    expect(ended).toMatchObject({ name: local ? "WriterBusy" : "AttemptOver" });
    expect(isDatabaseBusy(ended)).toBe(local);
    expect(other.isTransaction).toBe(true);
    expect(writes).toBe(0);
    expect(performance.now() - began).toBeLessThan(WRITER_WAIT_MS / 2);
  } finally { other.close(); }
});

test("a lock that clears just after the worker began to stop doesn't cost the save", async () => {
  shortWriterWait(store, 1);
  const run = attempt(), { other, free } = locked();
  let writes = 0;
  try {
    await duringWait(run, () => { writes++; }, () => { store.workerShutdown = { handoff: false }; free(); });
    expect(writes).toBe(1);
  } finally { other.close(); }
});

test.each(Object.entries(OVER))("a save that waited isn't made when %s meanwhile, and the free database isn't called busy", async (_, change) => {
  shortWriterWait(store, 1);
  const run = attempt(), { other, free } = locked(change);
  let writes = 0;
  try {
    const ended = await duringWait(run, () => { writes++; }, free).catch((error: unknown) => error);
    expect(ended).toMatchObject({ name: "AttemptOver" });
    expect([isDatabaseBusy(ended), writerRecentlyBusy(store)]).toEqual([false, false]);
    expect(writes).toBe(0);
  } finally { other.close(); }
});

test.each(Object.entries(TAKEN))("an attempt that %s takes over is lost, before a save or while it waits, and that is no busy database", async (_, change) => {
  shortWriterWait(store, 1);
  const run = attempt(), { other, free } = locked(change);
  let writes = 0;
  try {
    const write = () => { writes++; };
    for (const save of [() => duringWait(run, write, free), () => saving(run, write)]) {
      const lost = await save().catch((error: unknown) => error);
      expect(lost).toBeInstanceOf(AttemptLost);
      expect(isDatabaseBusy(lost)).toBe(false);
    }
    expect(writes).toBe(0);
  } finally { other.close(); }
});

test.each([
  ["waits for the lock", ""],
  ["is lost with it", TAKEN["another worker of this computer"]],
  ["stops when only its parent was stopped", STOP],
] as const)("a run opened inside an attempt %s", async (_, change) => {
  shortWriterWait(store, 1);
  const run = attempt(), child = insertRepair(store, run);
  attemptOpenedWithin(store, run, child);
  const { other, free } = locked(change);
  let writes = 0;
  try {
    const ended = await duringWait(child, () => { writes++; }, free).catch((error: unknown) => error);
    if (change === STOP) {
      expect(store.applicableStopFor(child)?.run).toBe(run);
      expect(store.handle.prepare("SELECT run FROM run_stop").all()).toEqual([{ run }]);
      expect(ended).toMatchObject({ name: "AttemptOver", message: expect.stringContaining("stopped") });
      expect(writes).toBe(0);
    } else if (change === "") expect([ended, writes]).toEqual([undefined, 1]);
    else { expect(ended).toBeInstanceOf(AttemptLost); expect(writes).toBe(0); }
  } finally { other.close(); }
});

test("the worker that takes an attempt over saves it from then on", async () => {
  shortWriterWait(store, 1);
  const run = attempt();
  store.handle.exec("UPDATE claim SET incarnation = 'next'");
  await expect(saving(run, () => {})).rejects.toBeInstanceOf(AttemptLost);
  attemptOpened(store, run, { runner: "local", incarnation: "next" });
  let writes = 0;
  await saving(run, () => { writes++; });
  expect(writes).toBe(1);
});

test.each([["the control loop's", 1], ["a build's own thread's", CONCURRENT_WRITER_WAIT_MS]])("on %s connection a save gives up after the same round, and its error says what was being saved and for how long the database was locked", async (_, waitMs) => {
  shortWriterWait(store, waitMs);
  const run = attempt(), { other } = locked();
  let writes = 0;
  try {
    const error = await saving(run, () => { writes++; }).catch((given: unknown) => given) as Error;
    expect(isDatabaseBusy(error)).toBe(true);
    expect(error.message).toMatch(/^database is locked: another process held it for [56] s while Toolroll saved a test$/);
    nameBusyWrite(store, run, error);
    expect(error.message).toMatch(/a test$/);
    expect(writes).toBe(0);
  } finally { other.close(); }
}, 20_000);

test("any other write that meets the lock says how far its attempt was", () => {
  shortWriterWait(store, 1);
  const run = attempt();
  store.setRunPhase(run, "verifying-proof");
  const { other } = locked();
  try {
    let met: unknown;
    try { store.transact(() => {}); } catch (error) { met = error; }
    nameBusyWrite(store, run, met);
    expect(met).toMatchObject({ message: "database is locked (the attempt was at: verifying proof)" });
  } finally { other.close(); }
});
