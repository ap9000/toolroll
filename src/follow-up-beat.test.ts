/**
 * The follow-up beat (follow-up-beat.ts): the store-wide parts run once per process and database however many project
 * loops beat (0.9.152 ran the whole-store pass in every loop every 5 s, and the worker's loop blocked for a second at a
 * time), each part under its own claim, while each loop checks its own project's results without any claim, so one
 * project's long check or one slow part never holds the others.
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { joinFollowUps, SLOW_EVERY_MS } from "./follow-up-beat.js";
import { startLoopLag } from "./loop-lag.js";
import { hasCheckRecoveryHeld, warmCheckRequests } from "./result-follow-ups.js";
import { CHECK_RECOVERY_HELD } from "./check-recovery-hold.js";
import { refreshTrustedMains } from "./nightly-check.js";
import { openStore, shortWriterWait } from "./store.js";
import { followBridge } from "./telegram.js";

test("eleven project loops run each store-wide part once per beat, and one part that waits never holds another", () => {
  let now = 1_000_000;
  const clock = () => now;
  const db = `/tmp/follow-up-beat-${Math.random()}/orders.db`;
  const loops = Array.from({ length: 11 }, (_, i) => joinFollowUps(db, [`/p/${i}`], clock));
  const core = loops.map(one => one.claimPart("core", 5_000));
  expect(core.filter(one => one !== null)).toHaveLength(1);
  // A loop holds "lands" (a long local land): another loop still runs "core" on the next beat, and "slow" on its own.
  const lands = loops[3]!.claimPart("lands", 5_000);
  expect(lands).not.toBeNull();
  core[0]!();
  now += 5_000;
  expect(loops[5]!.claimPart("lands", 5_000)).toBeNull();
  const next = loops[5]!.claimPart("core", 5_000);
  expect(next).not.toBeNull();
  next!();
  const slow = loops[7]!.claimPart("slow", SLOW_EVERY_MS);
  expect(slow).not.toBeNull();
  slow!();
  now += 5_000;
  expect(loops[8]!.claimPart("slow", SLOW_EVERY_MS)).toBeNull();
  // A part released after a failure is run again on the next beat.
  lands!();
  expect(loops[8]!.claimPart("lands", 5_000)).not.toBeNull();
});

test("each loop checks only its own project; a project no loop watches is checked by the orphans part", () => {
  const db = `/tmp/follow-up-beat-${Math.random()}/orders.db`;
  const a = joinFollowUps(db, ["/p/a", "/real/a"]), b = joinFollowUps(db, ["/p/b"]);
  expect([a.mine("/p/a"), a.mine("/real/a"), a.mine("/p/b"), a.mine(null)]).toEqual([true, true, false, false]);
  expect([a.orphan("/p/a"), a.orphan("/p/b"), a.orphan("/p/gone"), a.orphan(null)]).toEqual([false, false, true, true]);
  b.leave();
  expect(a.orphan("/p/b")).toBe(true);
  // A test's in-memory store is its own: its loop checks everything and runs every part itself.
  const memory = joinFollowUps(":memory:", ["/p/a"]);
  expect([memory.mine("/p/b"), memory.orphan("/p/b"), memory.claimPart("core", 5_000) !== null, memory.claimPart("core", 5_000) !== null]).toEqual([true, false, true, true]);
});

test("followBridge waits off-loop when SQLite is locked instead of crashing with database is locked or blocking the event loop", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-tg-busy-")));
  const db = join(dir, "orders.db");
  const store = openStore(db);
  const blocker = openStore(db);
  const blocks: string[] = [];
  const lag = startLoopLag({ thresholdMs: 180, everyMs: 25, say: line => blocks.push(line) });
  try {
    shortWriterWait(store, 250);
    blocker.handle.exec("BEGIN IMMEDIATE");
    const controller = new AbortController();
    let slept = 0;
    const ran = followBridge(store, {
      botId: "bot-1",
      transport: async () => ({ ok: true, result: [] }),
      signal: controller.signal,
      idleFloorMs: 10,
      sleep: async () => {
        slept++;
        if (slept === 1) {
          blocker.handle.exec("ROLLBACK");
        } else {
          controller.abort();
        }
        await new Promise(r => setImmediate(r));
      },
    });
    // Must survive the busy window and exit cleanly on abort without throwing SQLITE_BUSY or blocking the loop.
    const report = await ran;
    expect(report.cycles).toBeGreaterThanOrEqual(1);
    expect(blocks).toEqual([]);
  } finally {
    lag.stop();
    try { blocker.handle.exec("ROLLBACK"); } catch { /* not open */ }
    blocker.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refreshTrustedMains scans action_ledger incrementally by id instead of full-scanning on every slow beat", async () => {
  const store = openStore(":memory:");
  try {
    const now = new Date("2026-12-08T00:00:00.000Z");
    store.handle.exec(`WITH RECURSIVE notes(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM notes WHERE n < 12000)
      INSERT INTO action_ledger(at, actor, action, outcome, source)
      SELECT '2026-12-08', 'toolroll', 'note', 'ok', 'work' FROM notes`);
    let turned = false;
    setImmediate(() => { turned = true; });
    await refreshTrustedMains(store, "/tmp/unused", now);
    expect(turned).toBe(true);
    store.recordAction({ at: now.toISOString(), actor: "toolroll", repo: "/repo/a", taskId: null, runId: null, action: CHECK_RECOVERY_HELD, outcome: "held", source: "work", detail: null });
    turned = false;
    setImmediate(() => { turned = true; });
    await warmCheckRequests(store);
    expect(turned).toBe(true);
    expect(hasCheckRecoveryHeld(store)).toBe(true);
    const seenSql: string[] = [];
    const origPrepare = store.handle.prepare.bind(store.handle);
    store.handle.prepare = ((sql: string) => {
      seenSql.push(sql);
      return origPrepare(sql);
    }) as typeof store.handle.prepare;
    await refreshTrustedMains(store, "/tmp/unused", now);
    const ledgerQueries = seenSql.filter(s => s.includes("FROM action_ledger"));
    expect(ledgerQueries.length).toBeGreaterThan(0);
    expect(ledgerQueries.every(s => /id\s*>\s*\?/.test(s) || /MAX\(id\)/.test(s))).toBe(true);
  } finally {
    store.close();
  }
});
