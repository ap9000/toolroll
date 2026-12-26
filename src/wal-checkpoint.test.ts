/**
 * Batched SQLite WAL checkpointing in Store (store.ts):
 * - Disables SQLite's default synchronous wal_autocheckpoint on writable file-backed WAL connections
 *   while preserving synchronous=FULL.
 * - Debounces PRAGMA wal_checkpoint(PASSIVE) onto a ~2 s quiet-window timer during streaming bursts.
 * - Enforces hard caps (1,000 frames or 5 s dirty age) synchronously even if the event loop never yields to timers.
 * - Cancels timers and checkpoints on Store.close(), even when another connection keeps the WAL open.
 */
import { afterEach, describe, expect, test, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { NO_GRANTS } from "./agent-fence.js";
import { Worker } from "node:worker_threads";
import {
  briefly,
  isDatabaseBusy,
  openStore,
  openStoreNoMigrate,
  openStoreReadOnly,
  shortWriterWait,
  Store,
  WAL_CHECKPOINT_MAX_AGE_MS,
  WAL_CHECKPOINT_MAX_FRAMES,
  WAL_CHECKPOINT_QUIET_MS,
  WalBackpressureError,
  WalCheckpointer,
  type Database,
  type WalCheckpointInfo,
  type WalCheckpointPressureInfo,
} from "./store.js";
import { disableNodeAutoCheckpoint, enableNodeBatchedCheckpoint } from "./db-tuning.js";
import { writesSoFar } from "./sqlite-telemetry.js";
import { idleStorageSweep } from "./storage-sweep-schedule.js";
import { sweepRequest, type SweepCompletion, type SweepRequest, type SweepSupervisor } from "./storage-sweep-process.js";
import { ONCE_ACTION } from "./checkout-cleanup.js";
import { chatTurnSpecFrom, runChatTurn, type ChatTurnSpec } from "./agent-thread/chat-turn.js";
import { acpTurnSpecFrom } from "./agent-thread/acp-chat.js";
import { parentMessage, roleMessage } from "./up-processes.js";

const dirs: string[] = [];
function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "toolroll-wal-ckpt-"));
  dirs.push(dir);
  return join(dir, "orders.db");
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("batched WAL checkpointing", () => {
  test("disables synchronous wal_autocheckpoint on writable WAL stores while keeping synchronous=FULL", () => {
    const file = tempDb();
    const store = openStore(file);
    try {
      expect(store.handle.prepare("PRAGMA wal_autocheckpoint").get()).toEqual({ wal_autocheckpoint: 0 });
      expect(store.handle.prepare("PRAGMA synchronous").get()).toEqual({ synchronous: 2 });
    } finally {
      store.close();
    }

    const noMigrate = openStoreNoMigrate(file);
    expect(noMigrate.ok).toBe(true);
    if (!noMigrate.ok) throw new Error(noMigrate.message);
    try {
      expect(noMigrate.store.handle.prepare("PRAGMA wal_autocheckpoint").get()).toEqual({ wal_autocheckpoint: 0 });
    } finally {
      noMigrate.store.close();
    }

    const ro = openStoreReadOnly(file);
    expect(ro).not.toBeNull();
    try {
      // Read-only stores do not run checkpoints or modify wal_autocheckpoint.
      expect(ro!.handle.prepare("PRAGMA wal_autocheckpoint").get()).toEqual({ wal_autocheckpoint: 1000 });
    } finally {
      ro!.close();
    }
  });

  test("debounces PASSIVE checkpoints onto the 2 s quiet window without bumping writesSoFar", () => {
    vi.useFakeTimers();
    let nowMs = 1_000;
    const events: WalCheckpointInfo[] = [];
    const file = tempDb();
    // Seed and close first so the store opens cleanly on an existing DB without initial baseline dirty state.
    openStore(file).close();

    const store = openStore(file, {
      walCheckpoint: { clock: () => nowMs, onCheckpoint: info => events.push(info) },
    });
    try {
      const insert = store.handle.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES (?, ?, 'queued', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')");
      // Stream 6 writes spaced 500 ms apart (3 s total < 5 s age cap, each gap < 2 s quiet window).
      for (let i = 0; i < 6; i++) {
        insert.run(`stream-${i}`, `Stream task ${i}`);
        nowMs += 500;
        vi.advanceTimersByTime(500);
      }
      // Still within the quiet window after the last write: zero mid-stream checkpoints.
      expect(events).toEqual([]);

      // Just before the 2 s quiet window expires: still zero checkpoints.
      const remaining = WAL_CHECKPOINT_QUIET_MS - 500;
      nowMs += remaining - 1;
      vi.advanceTimersByTime(remaining - 1);
      expect(events).toEqual([]);

      // Crossing the quiet window runs one PASSIVE checkpoint without bumping writesSoFar.
      const writesBefore = writesSoFar();
      nowMs += 1;
      vi.advanceTimersByTime(1);
      expect(events).toHaveLength(1);
      expect(events[0]!.reason).toBe("quiet");
      expect(events[0]!.busy).toBe(0);
      expect(events[0]!.log).toBeGreaterThan(0);
      expect(events[0]!.checkpointed).toBe(events[0]!.log);
      expect(writesSoFar()).toBe(writesBefore);
    } finally {
      store.close();
    }
  });

  test("enforces the 1,000-frame WAL cap synchronously even if the quiet-window timer never fires", () => {
    const events: WalCheckpointInfo[] = [];
    const file = tempDb();
    openStore(file).close();

    const store = openStore(file, {
      walCheckpoint: {
        // Huge quiet window + synchronous loop ensures timers NEVER fire during this test.
        quietMs: 60_000,
        maxFrames: WAL_CHECKPOINT_MAX_FRAMES,
        maxAgeMs: 60_000,
        onCheckpoint: info => events.push(info),
      },
    });
    try {
      const pageSize = Number((store.handle.prepare("PRAGMA page_size").get() as Record<string, unknown>)["page_size"]);
      const frameBytes = pageSize + 24;
      const insert = store.handle.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES (?, ?, 'queued', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')");
      const payload = "x".repeat(4_000);
      let peakWalBytes = 0;

      // Tight synchronous loop (~3,000+ frames total): no await, no event-loop turn, timers cannot fire.
      for (let i = 0; i < 1_800; i++) {
        insert.run(`cap-${i}`, `${i}:${payload}`);
        try {
          const size = statSync(`${file}-wal`).size;
          if (size > peakWalBytes) peakWalBytes = size;
        } catch { /* wal absent */ }
      }

      // Multiple forced frame-cap checkpoints must have fired synchronously.
      const frameCapEvents = events.filter(e => e.reason === "frame-cap");
      expect(frameCapEvents.length).toBeGreaterThanOrEqual(2);
      for (const e of frameCapEvents) {
        expect(e.busy).toBe(0);
        expect(e.checkpointed).toBe(e.log);
        expect(e.log).toBeGreaterThan(0);
      }
      // Because checkpoints reset the WAL at ~1,000 frames, peak -wal size stayed well below uncheckpointed growth (~3,000+ frames).
      const peakFrames = Math.floor(Math.max(0, peakWalBytes - 32) / frameBytes);
      expect(peakFrames).toBeLessThan(WAL_CHECKPOINT_MAX_FRAMES + 250);
    } finally {
      store.close();
    }
  });

  test("enforces the 5 s max-age cap synchronously when streaming writes keep resetting the quiet timer", () => {
    vi.useFakeTimers();
    let nowMs = 0;
    const events: WalCheckpointInfo[] = [];
    const file = tempDb();
    openStore(file).close();

    const store = openStore(file, {
      walCheckpoint: {
        quietMs: WAL_CHECKPOINT_QUIET_MS,
        maxFrames: WAL_CHECKPOINT_MAX_FRAMES,
        maxAgeMs: WAL_CHECKPOINT_MAX_AGE_MS,
        clock: () => nowMs,
        onCheckpoint: info => events.push(info),
      },
    });
    try {
      const insert = store.handle.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES (?, ?, 'queued', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')");
      // Write once every 1,000 ms (< 2,000 ms quiet window). At t=0..4000 no checkpoint runs; at t=5000 age-cap fires.
      for (let step = 0; step < 5; step++) {
        insert.run(`age-${step}`, `Task ${step}`);
        expect(events).toEqual([]);
        nowMs += 1_000;
        vi.advanceTimersByTime(1_000);
      }
      insert.run("age-5", "Task 5");
      expect(events).toHaveLength(1);
      expect(events[0]!.reason).toBe("age-cap");
      expect(events[0]!.busy).toBe(0);
      expect(events[0]!.checkpointed).toBe(events[0]!.log);
    } finally {
      store.close();
    }
  });

  test("closing the store cancels pending timers and checkpoints even while another connection keeps the database open", () => {
    vi.useFakeTimers();
    const events: WalCheckpointInfo[] = [];
    const file = tempDb();
    openStore(file).close();

    // Hold a second connection open (like a read worker) so sqlite3WalClose alone cannot checkpoint on writer close.
    const reader = new DatabaseSync(file, { readOnly: true });
    try {
      reader.prepare("SELECT COUNT(*) FROM task").get();
      const store = openStore(file, {
        walCheckpoint: { quietMs: 60_000, onCheckpoint: info => events.push(info) },
      });
      const insert = store.handle.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES (?, ?, 'queued', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')");
      for (let i = 0; i < 20; i++) insert.run(`close-${i}`, `Close task ${i}`);
      expect(events).toEqual([]);

      store.close();
      expect(events).toHaveLength(1);
      expect(events[0]!.reason).toBe("close");
      expect(events[0]!.busy).toBe(0);
      expect(events[0]!.log).toBeGreaterThan(0);
      expect(events[0]!.checkpointed).toBe(events[0]!.log);

      // Verify a fresh connection sees zero remaining uncheckpointed frames in the WAL.
      const probe = new DatabaseSync(file);
      try {
        const state = probe.prepare("PRAGMA wal_checkpoint(PASSIVE)").get() as { busy: number; log: number; checkpointed: number };
        expect(state.checkpointed).toBe(state.log);
      } finally {
        probe.close();
      }

      // Advancing timers after close must not fire any stale callback.
      vi.advanceTimersByTime(120_000);
      expect(events).toHaveLength(1);
    } finally {
      reader.close();
    }
  });

  test("a reader pinning the WAL does not cause spin-checkpoints on every commit and drains once released", () => {
    vi.useFakeTimers();
    let nowMs = 0;
    const events: WalCheckpointInfo[] = [];
    const file = tempDb();
    openStore(file).close();

    const store = openStore(file, {
      walCheckpoint: {
        quietMs: 2_000,
        maxFrames: 25,
        maxAgeMs: 60_000,
        pressureFrames: 10_000,
        clock: () => nowMs,
        onCheckpoint: info => events.push(info),
      },
    });
    const reader = new DatabaseSync(file, { readOnly: true });
    try {
      // Pin the WAL at an active read snapshot.
      reader.exec("BEGIN");
      reader.prepare("SELECT COUNT(*) FROM task").get();

      const insert = store.handle.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES (?, ?, 'queued', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')");
      const payload = "p".repeat(3_500);
      // Write enough rows to cross the 25-frame cap multiple times while the WAL is pinned.
      for (let i = 0; i < 35; i++) insert.run(`pin-${i}`, `${i}:${payload}`);
      const checkpointsWhilePinned = events.length;
      // Fired only at >=25-frame intervals, never spinning on every commit (70+ commits across task + service_cursor).
      expect(checkpointsWhilePinned).toBeGreaterThanOrEqual(2);
      expect(checkpointsWhilePinned).toBeLessThan(15);
      for (let i = 0; i < checkpointsWhilePinned; i++) {
        const prevLog = i === 0 ? 0 : events[i - 1]!.log;
        expect(events[i]!.log - prevLog).toBeGreaterThanOrEqual(25);
        expect(events[i]!.busy > 0 || events[i]!.checkpointed < events[i]!.log).toBe(true);
      }

      // Release the reader snapshot and let the quiet window fire: remaining frames checkpoint cleanly.
      reader.exec("ROLLBACK");
      nowMs += 2_000;
      vi.advanceTimersByTime(2_000);
      const last = events.at(-1)!;
      expect(last.reason).toBe("quiet");
      expect(last.busy).toBe(0);
      expect(last.checkpointed).toBe(last.log);
    } finally {
      try { reader.exec("ROLLBACK"); } catch { /* already ended */ }
      reader.close();
      store.close();
    }
  });

  test("enforces the 1,000-frame cap on actual frames when reusing a preallocated 4,000-frame WAL", () => {
    const events: WalCheckpointInfo[] = [];
    const file = tempDb();

    // Seed a database and preallocate a >4,000-frame WAL, then checkpoint it cleanly so the file stays large on disk.
    const setup = openStore(file, { walCheckpoint: { disabled: true } });
    let pageSize = 4096;
    let preallocatedBytes = 0;
    try {
      pageSize = Number((setup.handle.prepare("PRAGMA page_size").get() as Record<string, unknown>)["page_size"]);
      const insert = setup.handle.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES (?, ?, 'queued', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')");
      const seedPayload = "a".repeat(3_800);
      setup.transact(() => {
        for (let i = 0; i < 4_050; i++) insert.run(`seed-${i}`, `${i}:${seedPayload}`);
      });
      const ckpt = setup.handle.prepare("PRAGMA wal_checkpoint(PASSIVE)").get() as { busy: number; log: number; checkpointed: number };
      expect(ckpt.busy).toBe(0);
      expect(ckpt.log).toBeGreaterThanOrEqual(4_000);
      expect(ckpt.checkpointed).toBe(ckpt.log);
      preallocatedBytes = statSync(`${file}-wal`).size;
      expect(preallocatedBytes).toBeGreaterThanOrEqual(32 + 4_000 * (pageSize + 24));
    } finally {
      // Keep a second connection open while closing setup so SQLite preserves the preallocated -wal file on disk.
      const keepWal = new DatabaseSync(file, { readOnly: true });
      try {
        keepWal.prepare("SELECT COUNT(*) FROM task").get();
        setup.close();
        expect(statSync(`${file}-wal`).size).toBe(preallocatedBytes);

        // Open the real Store against the preallocated 4,000-frame WAL and write ~8-10 frames per single-row commit.
        const store = openStore(file, {
          walCheckpoint: {
            quietMs: 60_000,
            maxFrames: WAL_CHECKPOINT_MAX_FRAMES,
            maxAgeMs: 60_000,
            onCheckpoint: info => events.push(info),
          },
        });
        try {
          const insert = store.handle.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES (?, ?, 'queued', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')");
          // ~30 KB per row = ~8-10 SQLite pages per single-row commit (far fewer commits than 1,000).
          const multiFramePayload = "b".repeat(30_000);
          for (let i = 0; i < 260; i++) insert.run(`reuse-${i}`, `${i}:${multiFramePayload}`);

          const frameCapEvents = events.filter(e => e.reason === "frame-cap");
          // 260 commits * ~10 frames = ~2,600 frames across >=2 reused cycles, firing right near 1,000 frames each time
          // instead of waiting for 1,000 commits or 4,008 preallocated frames.
          expect(frameCapEvents.length).toBeGreaterThanOrEqual(2);
          for (const e of frameCapEvents) {
            expect(e.mode).toBe("PASSIVE");
            expect(e.busy).toBe(0);
            expect(e.checkpointed).toBe(e.log);
            expect(e.log).toBeGreaterThanOrEqual(WAL_CHECKPOINT_MAX_FRAMES);
            expect(e.log).toBeLessThan(WAL_CHECKPOINT_MAX_FRAMES + 50);
          }
          // Preallocated WAL was reused in place without growing past its preallocated size.
          expect(statSync(`${file}-wal`).size).toBe(preallocatedBytes);
        } finally {
          store.close();
        }
      } finally {
        keepWal.close();
      }
    }
  });

  test("escalates a persistently pinned reader off-path with bounded RESTART -> TRUNCATE, cooldown, and busy_timeout restore", () => {
    vi.useFakeTimers();
    let nowMs = 1_000;
    const events: WalCheckpointInfo[] = [];
    const pressures: WalCheckpointPressureInfo[] = [];
    const file = tempDb();
    openStore(file).close();

    const store = openStore(file, {
      walCheckpoint: {
        quietMs: 2_000,
        maxFrames: 25,
        maxAgeMs: 60_000,
        pressureFrames: 80,
        maxWalFrames: 1_200,
        pressureRestartBusyMs: 15,
        pressureCooldownMs: 5_000,
        clock: () => nowMs,
        onCheckpoint: info => events.push(info),
        onPressure: info => pressures.push(info),
      },
    });
    const reader = new DatabaseSync(file, { readOnly: true });
    try {
      const initialTimeout = Number((store.handle.prepare("PRAGMA busy_timeout").get() as Record<string, unknown>)["timeout"]);
      expect(initialTimeout).toBe(15_000);

      reader.exec("BEGIN");
      reader.prepare("SELECT COUNT(*) FROM task").get();

      const insert = store.handle.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES (?, ?, 'queued', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')");
      const payload = "p".repeat(3_500);
      // Cross 25, 50, 80 (pressure!), 105, 130 frames synchronously: blocking RESTART must stay off the commit path.
      for (let i = 0; i < 45; i++) {
        insert.run(`press-${i}`, `${i}:${payload}`);
        nowMs += 10;
      }
      expect(pressures).toHaveLength(0);
      expect(events.filter(e => e.mode !== "PASSIVE")).toHaveLength(0);

      // Next event-loop turn (off request path) runs attempt 1 (RESTART), restoring busy_timeout immediately.
      vi.advanceTimersByTime(0);
      expect(pressures).toHaveLength(1);
      expect(pressures[0]!.uncheckpointed).toBeGreaterThanOrEqual(80);
      expect(pressures[0]!.attempts).toBe(1);
      expect(pressures[0]!.action).toBe("restart");
      const restarts = events.filter(e => e.reason === "pressure-restart");
      expect(restarts).toHaveLength(1);
      expect(restarts[0]!.mode).toBe("RESTART");
      expect(restarts[0]!.busy).toBe(1);
      expect(Number((store.handle.prepare("PRAGMA busy_timeout").get() as Record<string, unknown>)["timeout"])).toBe(initialTimeout);

      // Additional writes inside the 5 s cooldown do not re-escalate.
      for (let i = 45; i < 55; i++) insert.run(`press-${i}`, `${i}:${payload}`);
      vi.advanceTimersByTime(0);
      expect(pressures).toHaveLength(1);

      // Once cooldown elapses and another frame cap hits, repeated escalation upgrades to TRUNCATE off-path.
      nowMs += 5_000;
      for (let i = 55; i < 75; i++) insert.run(`press-${i}`, `${i}:${payload}`);
      vi.advanceTimersByTime(0);
      expect(pressures).toHaveLength(2);
      expect(pressures[1]!.attempts).toBe(2);
      expect(pressures[1]!.action).toBe("truncate");
      const truncates = events.filter(e => e.reason === "pressure-truncate");
      expect(truncates).toHaveLength(1);
      expect(truncates[0]!.mode).toBe("TRUNCATE");
      expect(truncates[0]!.busy).toBe(1);

      // Releasing the reader allows the next quiet checkpoint to drain and recycle cleanly.
      reader.exec("ROLLBACK");
      nowMs += 5_000;
      vi.advanceTimersByTime(2_000);
      const last = events.at(-1)!;
      expect(last.busy).toBe(0);
      expect(last.checkpointed).toBe(last.log);
    } finally {
      try { reader.exec("ROLLBACK"); } catch { /* already ended */ }
      reader.close();
      store.close();
    }
  });

  test("H3: alternating overlapping readers fail to recycle under PASSIVE, trigger off-path RESTART, and keep WAL bounded", async () => {
    const file = tempDb();
    const seed = openStore(file, { walCheckpoint: { disabled: true } });
    let pageSize = 4096;
    try {
      pageSize = Number((seed.handle.prepare("PRAGMA page_size").get() as Record<string, unknown>)["page_size"]);
      const ins = seed.handle.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES (?, ?, 'queued', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')");
      const pad = "r".repeat(3_600);
      seed.transact(() => {
        for (let i = 0; i < 300; i++) ins.run(`alt-${i}`, `${i}:${pad}`);
      });
      seed.handle.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    } finally {
      seed.close();
    }

    const events: WalCheckpointInfo[] = [];
    const pressures: WalCheckpointPressureInfo[] = [];
    // [0]=stop, [1]=turn, [2]=ready, [3]=step aside. Readers step aside when an escalation starts (onPressure runs
    // just before it) and come back once its checkpoint is reported, so a slow runner can't make the escalation's
    // wait race the readers' timing (#649): what this proves stays that PASSIVE can't recycle under overlapping
    // readers and the escalation wraps the WAL.
    const stateBuf = new SharedArrayBuffer(16);
    const stateArr = new Int32Array(stateBuf);
    const stepAside = (on: boolean) => {
      Atomics.store(stateArr, 3, on ? 1 : 0);
      Atomics.notify(stateArr, 3);
      Atomics.notify(stateArr, 1);
      Atomics.notify(stateArr, 0);
    };
    const store = openStore(file, {
      walCheckpoint: {
        quietMs: 60_000,
        maxFrames: 250,
        maxAgeMs: 60_000,
        pressureFrames: 1_000,
        maxWalFrames: 2_500,
        pressureRestartBusyMs: 2_000,
        pressureCooldownMs: 0,
        onCheckpoint: info => { events.push(info); if (info.mode === "RESTART" || info.mode === "TRUNCATE") stepAside(false); },
        onPressure: info => { pressures.push(info); stepAside(true); },
      },
    });

    // Baton-synchronized alternating readers: reader A never commits until reader B already holds an active snapshot,
    // guaranteeing 100% overlap at every instant (PASSIVE alone can never recycle; RESTART drains both cleanly).
    const readerCode = `
      const { parentPort, workerData } = require("node:worker_threads");
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(workerData.file, { readOnly: true });
      const state = new Int32Array(workerData.stateBuf); // [0]=stop, [1]=turn, [2]=ready, [3]=step aside
      const stmt = db.prepare("SELECT COUNT(*) FROM task");
      const myId = workerData.id;
      const otherId = 1 - myId;
      if (myId === 1) {
        while (Atomics.load(state, 0) === 0 && Atomics.load(state, 1) !== 1) {
          Atomics.wait(state, 1, 0, 50);
        }
      }
      db.exec("BEGIN");
      stmt.get();
      Atomics.add(state, 2, 1);
      Atomics.store(state, 1, otherId);
      Atomics.notify(state, 1);
      parentPort.postMessage("ready");
      let holding = true;
      while (Atomics.load(state, 0) === 0) {
        if (Atomics.load(state, 3) !== 0) {
          if (holding) { db.exec("COMMIT"); holding = false; }
          Atomics.wait(state, 3, 1, 50);
          continue;
        }
        if (!holding) { db.exec("BEGIN"); stmt.get(); holding = true; }
        if (Atomics.load(state, 1) !== myId) {
          Atomics.wait(state, 1, otherId, 50);
          continue;
        }
        // Hold briefly so writes land across active snapshots without busy-spinning CPU.
        Atomics.wait(state, 0, 0, 4);
        db.exec("COMMIT");
        if (Atomics.load(state, 0) !== 0) break;
        db.exec("BEGIN");
        stmt.get();
        Atomics.store(state, 1, otherId);
        Atomics.notify(state, 1);
      }
      if (holding) try { db.exec("COMMIT"); } catch {}
      db.close();
    `;
    const r1 = new Worker(readerCode, { eval: true, workerData: { file, stateBuf, id: 0 } });
    const r2 = new Worker(readerCode, { eval: true, workerData: { file, stateBuf, id: 1 } });
    const r1Exit = new Promise<number>(resolve => r1.once("exit", resolve));
    const r2Exit = new Promise<number>(resolve => r2.once("exit", resolve));
    const r1Ready = new Promise<void>((resolve, reject) => {
      r1.once("message", () => resolve());
      r1.once("error", reject);
      r1.once("exit", code => reject(new Error(`reader 1 exited early (${code})`)));
    });
    const r2Ready = new Promise<void>((resolve, reject) => {
      r2.once("message", () => resolve());
      r2.once("error", reject);
      r2.once("exit", code => reject(new Error(`reader 2 exited early (${code})`)));
    });
    try {
      await Promise.all([r1Ready, r2Ready]);
      const frameBytes = pageSize + 24;
      const upd = store.handle.prepare("UPDATE task SET title = ? WHERE id = ?");
      const pad = "u".repeat(3_600);
      let peakWalBytes = 0;

      // 18 write batches of ~300 pages each (~5,400+ total WAL frames if never recycled).
      // Overlapping readers keep PASSIVE from recycling; off-path RESTART must drain them and wrap the WAL.
      for (let batch = 0; batch < 18; batch++) {
        store.transact(() => {
          for (let i = 0; i < 300; i++) upd.run(`${batch}:${i}:${pad}`, `alt-${i}`);
        });
        // Yield to the timer phase so any scheduled off-path pressure timer runs cleanly between requests.
        await new Promise<void>(resolve => setImmediate(resolve));
        await new Promise<void>(resolve => setImmediate(resolve));
        try {
          const size = statSync(`${file}-wal`).size;
          if (size > peakWalBytes) peakWalBytes = size;
        } catch { /* wal truncated */ }
      }

      const peakFrames = Math.floor(Math.max(0, peakWalBytes - 32) / frameBytes);
      // Pressure fired on failure to recycle, RESTART drained readers (busy === 0), and peak WAL stayed bounded
      // far below unbounded ~5,400+ frame growth.
      expect(pressures.some(p => p.action === "restart" || p.action === "truncate")).toBe(true);
      const successfulEscalations = events.filter(e => (e.mode === "RESTART" || e.mode === "TRUNCATE") && e.busy === 0);
      expect(successfulEscalations.length).toBeGreaterThanOrEqual(2);
      // Unbounded growth is 18 × 300 = 5,400 frames; bounded means under half of that. A slow runner lets one more
      // batch land before an off-path RESTART runs (2,408 seen on a macOS runner), so the line is half, not a fast
      // machine's figure.
      expect(peakFrames).toBeLessThan(2_700);
    } finally {
      Atomics.store(stateArr, 0, 1);
      Atomics.notify(stateArr, 0);
      Atomics.notify(stateArr, 1);
      await Promise.all([r1Exit, r2Exit]);
      store.close();
    }
  });

  test.each(["transact", "savepoint"] as const)("H3: bounded backpressure stops unbounded WAL growth when repeated escalation fails, and unblocks immediately once reader leaves (%s)", write => {
    vi.useFakeTimers();
    let nowMs = 1_000;
    const events: WalCheckpointInfo[] = [];
    const pressures: WalCheckpointPressureInfo[] = [];
    const file = tempDb();
    openStore(file).close();

    const store = openStore(file, {
      walCheckpoint: {
        quietMs: 60_000,
        maxFrames: 25,
        maxAgeMs: 60_000,
        pressureFrames: 50,
        maxWalFrames: 110,
        pressureRestartBusyMs: 5,
        pressureCooldownMs: 100,
        backpressureAfterAttempts: 2,
        clock: () => nowMs,
        onCheckpoint: info => events.push(info),
        onPressure: info => pressures.push(info),
      },
    });
    const reader = new DatabaseSync(file, { readOnly: true });
    try {
      const pageSize = Number((store.handle.prepare("PRAGMA page_size").get() as Record<string, unknown>)["page_size"]);
      const frameBytes = pageSize + 24;
      reader.exec("BEGIN");
      reader.prepare("SELECT COUNT(*) FROM task").get();

      const insert = store.handle.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES (?, ?, 'queued', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')");
      const payload = "b".repeat(3_600);
      let backpressureError: unknown = null;
      let written = 0;

      for (let i = 0; i < 300; i++) {
        try {
          insert.run(`bp-${i}`, `${i}:${payload}`);
          written++;
          nowMs += 20;
          vi.advanceTimersByTime(0);
        } catch (err) {
          backpressureError = err;
          break;
        }
      }

      expect(backpressureError).toBeInstanceOf(WalBackpressureError);
      expect(isDatabaseBusy(backpressureError)).toBe(true);
      expect(written).toBeLessThan(150);
      expect(pressures.some(p => p.action === "restart")).toBe(true);
      expect(pressures.some(p => p.action === "truncate")).toBe(true);
      expect(pressures.some(p => p.action === "backpressure")).toBe(true);

      const boundedWalBytes = statSync(`${file}-wal`).size;
      const boundedFrames = Math.floor(Math.max(0, boundedWalBytes - 32) / frameBytes);
      expect(boundedFrames).toBeLessThan(160);

      // Additional writes while reader remains pinned fail fast without growing the WAL by even 1 byte.
      expect(() => store.transact(() => { insert.run("bp-blocked", payload); })).toThrow(WalBackpressureError);
      expect(() => store.savepoint(() => { insert.run("bp-blocked", payload); })).toThrow(WalBackpressureError);
      // A savepoint that only reads is not refused, alone or inside a transaction opened on the handle.
      const read = () => store.savepoint(() => store.handle.prepare("SELECT COUNT(*) AS n FROM task").get()?.["n"]);
      expect(read()).toBe(written);
      store.handle.exec("BEGIN");
      expect(read()).toBe(written);
      store.handle.exec("ROLLBACK");
      expect(statSync(`${file}-wal`).size).toBe(boundedWalBytes);

      // Once the reader finishes, the very next write's zero-wait TRUNCATE probe reclaims the WAL and succeeds.
      reader.exec("ROLLBACK");
      expect(() => store[write](() => { insert.run("bp-recovered", payload); })).not.toThrow();
      expect(events.some(e => e.reason === "backpressure-probe" && e.mode === "TRUNCATE" && e.busy === 0)).toBe(true);
      expect(statSync(`${file}-wal`).size).toBeLessThan(boundedWalBytes);
    } finally {
      try { reader.exec("ROLLBACK"); } catch { /* already ended */ }
      reader.close();
      store.close();
    }
  });

  test("#649: a contended checkpoint (busy=1, log=-1, checkpointed=-1) is unknown: backpressure holds and nothing is suppressed", () => {
    vi.useFakeTimers();
    let nowMs = 1_000;
    const events: WalCheckpointInfo[] = [];
    const pressures: WalCheckpointPressureInfo[] = [];
    const file = tempDb();
    openStore(file).close();
    const store = openStore(file, {
      walCheckpoint: {
        quietMs: 60_000, maxFrames: 25, maxAgeMs: 60_000, pressureFrames: 50, maxWalFrames: 110, pressureRestartBusyMs: 5,
        pressureCooldownMs: 100, backpressureAfterAttempts: 2, clock: () => nowMs,
        onCheckpoint: info => events.push(info), onPressure: info => pressures.push(info),
      },
    });
    const reader = new DatabaseSync(file, { readOnly: true });
    // Another connection holding the checkpoint lock, as SQLite reports it to every checkpoint mode.
    let contended = false;
    const proto = DatabaseSync.prototype as unknown as { prepare: (this: DatabaseSync, sql: string) => { get: () => unknown } };
    const prepare = proto.prepare;
    proto.prepare = function (sql: string) {
      const stmt = prepare.call(this, sql);
      if (!/wal_checkpoint/i.test(sql)) return stmt;
      return new Proxy(stmt, { get: (target, key) => key === "get"
        ? () => contended ? { busy: 1, log: -1, checkpointed: -1 } : target.get()
        : Reflect.get(target, key, target) as unknown });
    };
    try {
      reader.exec("BEGIN");
      reader.prepare("SELECT COUNT(*) FROM task").get();
      const insert = store.handle.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES (?, ?, 'queued', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')");
      const payload = "c".repeat(3_600);
      for (let i = 0; i < 300; i++) {
        try { insert.run(`ct-${i}`, `${i}:${payload}`); nowMs += 20; vi.advanceTimersByTime(0); } catch (err) { expect(err).toBeInstanceOf(WalBackpressureError); break; }
      }
      expect(pressures.some(p => p.action === "backpressure")).toBe(true);
      const bounded = statSync(`${file}-wal`).size;
      // The reader is still there, but the lock is now contended: the probe learns nothing, so writes stay held.
      contended = true;
      for (let i = 0; i < 5; i++) {
        expect(() => store.transact(() => { insert.run(`ct-held-${i}`, payload); })).toThrow(WalBackpressureError);
        nowMs += 200;
        vi.advanceTimersByTime(60_000);
      }
      expect(events.some(e => e.log === -1)).toBe(true);
      expect(statSync(`${file}-wal`).size).toBe(bounded);
      // Contention over and the reader gone: the next write's probe reclaims the WAL.
      contended = false;
      reader.exec("ROLLBACK");
      expect(() => store.transact(() => { insert.run("ct-recovered", payload); })).not.toThrow();
      expect(statSync(`${file}-wal`).size).toBeLessThan(bounded);
    } finally {
      proto.prepare = prepare;
      try { reader.exec("ROLLBACK"); } catch { /* already ended */ }
      reader.close();
      store.close();
    }
  });

  test("M1: rolled-back spilled transaction does not inflate committed frame accounting or suppress genuine frame-cap checkpoints", () => {
    const events: WalCheckpointInfo[] = [];
    const file = tempDb();
    openStore(file).close();

    const store = openStore(file, {
      walCheckpoint: {
        quietMs: 60_000,
        maxFrames: 150,
        maxAgeMs: 60_000,
        pressureFrames: 10_000,
        onCheckpoint: info => events.push(info),
      },
    });
    const reader = new DatabaseSync(file, { readOnly: true });
    const spiller = new DatabaseSync(file);
    try {
      // Commit a small initial batch first so the WAL already has a live salt cycle (mxFrame > 0) before the
      // reader pins it; otherwise rolling back the spill leaves mxFrame === 0 and SQLite starts a fresh salt cycle.
      const insert = store.handle.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES (?, ?, 'queued', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')");
      for (let i = 0; i < 4; i++) insert.run(`seed-${i}`, "seed");
      expect(events).toHaveLength(0);

      // Pin a reader so the WAL stays in the same salt cycle across the rolled-back spill and subsequent commits.
      reader.exec("BEGIN");
      reader.prepare("SELECT COUNT(*) FROM task").get();

      // Force a large spilled transaction (~1,100 frames) on a small-cache connection and roll it back so stale
      // matching-salt frames sit past both frame 150 and frame 300 while SQLite's committed log stays ~25.
      spiller.exec("PRAGMA wal_autocheckpoint = 0; PRAGMA cache_size = 10;");
      const spillIns = spiller.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES (?, ?, 'queued', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')");
      const pad = "s".repeat(3_800);
      spiller.exec("BEGIN");
      for (let i = 0; i < 1_100; i++) spillIns.run(`spill-${i}`, `${i}:${pad}`);
      spiller.exec("ROLLBACK");

      const pageSize = Number((store.handle.prepare("PRAGMA page_size").get() as Record<string, unknown>)["page_size"]);
      expect(statSync(`${file}-wal`).size).toBeGreaterThan(32 + 900 * (pageSize + 24));

      // Small genuine commits: first commit hits stale frame 150 -> 1 false positive (actual SQLite log << 150).
      // Subsequent small commits (keeping genuine log well below 150) must NOT spin-checkpoint OR inflate
      // committed progress past SQLite's actual log.
      insert.run("small-1", "small");
      expect(events).toHaveLength(1);
      expect(events[0]!.log).toBeLessThan(60);

      for (let i = 2; i <= 10; i++) insert.run(`small-${i}`, "small");
      // False-positive retry suppression prevented spin-checkpoints while committed log stayed below 150.
      expect(events).toHaveLength(1);

      // Now commit genuine frames past 150 and past 300: MUST trigger genuine frame-cap checkpoints
      // right around 150 and 300 (never suppressed by the rolled-back spill!).
      for (let i = 0; i < 90; i++) insert.run(`real-a-${i}`, `${i}:${pad}`);
      const genuine1 = events.slice(1).filter(e => e.reason === "frame-cap" && e.log >= 150);
      expect(genuine1.length).toBeGreaterThanOrEqual(1);
      expect(genuine1[0]!.log).toBeLessThan(190);

      for (let i = 0; i < 100; i++) insert.run(`real-b-${i}`, `${i}:${pad}`);
      const genuine2 = events.slice(1).filter(e => e.reason === "frame-cap" && e.log >= 300);
      expect(genuine2.length).toBeGreaterThanOrEqual(1);
      expect(genuine2[0]!.log).toBeLessThan(360);
    } finally {
      try { reader.exec("ROLLBACK"); } catch { /* already ended */ }
      spiller.close();
      reader.close();
      store.close();
    }
  });

  test("M2: drops stale cycle watermark if another writer resets the WAL between checkpoint and salt capture", () => {
    const events: WalCheckpointInfo[] = [];
    const file = tempDb();
    openStore(file).close();

    const otherWriter = new DatabaseSync(file);
    otherWriter.exec("PRAGMA wal_autocheckpoint = 0");
    const raw = new DatabaseSync(file);
    let injectResetAfterNextPassive = false;

    const intercepted = new Proxy(raw, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (sql === "PRAGMA wal_checkpoint(PASSIVE)") {
              return new Proxy(stmt, {
                get(stTarget, stProp) {
                  if (stProp === "get") {
                    return (...args: unknown[]) => {
                      const row = (stTarget.get as (...a: unknown[]) => unknown)(...args);
                      if (injectResetAfterNextPassive) {
                        injectResetAfterNextPassive = false;
                        // Simulate another connection starting a fresh WAL cycle (new salts!) right after PASSIVE
                        // returned the old cycle's high log count, before WalCheckpointer reads the WAL header.
                        otherWriter.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES (?, ?, 'queued', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')")
                          .run("other-cycle-reset", "reset");
                      }
                      return row;
                    };
                  }
                  const v: unknown = Reflect.get(stTarget, stProp, stTarget);
                  return typeof v === "function" ? v.bind(stTarget) : v;
                },
              });
            }
            return stmt;
          };
        }
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as unknown as Database;

    const store = new Store(intercepted, {
      walCheckpoint: {
        quietMs: 60_000,
        maxFrames: 40,
        maxAgeMs: 60_000,
        pressureFrames: 10_000,
        onCheckpoint: info => events.push(info),
      },
    });
    try {
      const insert = store.handle.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES (?, ?, 'queued', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')");
      const pad = "m".repeat(3_800);

      // Build a large (~220-frame) transaction so cycle 1's PASSIVE reports log >= 200, and inject the other
      // writer's WAL reset immediately after PASSIVE returns.
      injectResetAfterNextPassive = true;
      store.transact(() => {
        for (let i = 0; i < 200; i++) insert.run(`c1-${i}`, `${i}:${pad}`);
      });
      expect(events).toHaveLength(1);
      expect(events[0]!.log).toBeGreaterThanOrEqual(200);

      // Now on cycle 2 (new salt), the stale >=200 watermark must have been dropped: writing ~45 frames MUST
      // checkpoint around 40 frames (not wait for 200 + 40 = 240!).
      for (let i = 0; i < 50; i++) insert.run(`c2-${i}`, `${i}:${pad}`);
      const cycle2Events = events.slice(1).filter(e => e.reason === "frame-cap");
      expect(cycle2Events.length).toBeGreaterThanOrEqual(1);
      expect(cycle2Events[0]!.log).toBeGreaterThanOrEqual(40);
      expect(cycle2Events[0]!.log).toBeLessThan(80);
    } finally {
      store.close();
      otherWriter.close();
    }
  });

  test("M4: pressure escalation clamps busy_timeout to the connection's existing budget (never raises 0/25/50 ms) and stays off briefly() commit paths", () => {
    vi.useFakeTimers();
    for (const budgetMs of [0, 25, 50] as const) {
      let nowMs = 1_000;
      const setTimeouts: number[] = [];
      const events: WalCheckpointInfo[] = [];
      const file = tempDb();
      openStore(file).close();

      const raw = new DatabaseSync(file);
      const spy = new Proxy(raw, {
        get(target, prop) {
          if (prop === "exec") {
            return (sql: string) => {
              const match = /PRAGMA\s+busy_timeout\s*=\s*(\d+)/i.exec(sql);
              if (match !== null) setTimeouts.push(Number(match[1]));
              return target.exec(sql);
            };
          }
          const value: unknown = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as unknown as Database;

      const store = new Store(spy, {
        walCheckpoint: {
          quietMs: 60_000,
          maxFrames: 20,
          maxAgeMs: 60_000,
          pressureFrames: 40,
          maxWalFrames: 500,
          pressureRestartBusyMs: 100,
          pressureCooldownMs: 0,
          clock: () => nowMs,
          onCheckpoint: info => events.push(info),
        },
      });
      const reader = new DatabaseSync(file, { readOnly: true });
      try {
        shortWriterWait(store, budgetMs);
        setTimeouts.length = 0;

        reader.exec("BEGIN");
        reader.prepare("SELECT COUNT(*) FROM task").get();

        const insert = store.handle.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES (?, ?, 'queued', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')");
        const pad = "t".repeat(3_600);
        // Run commits inside briefly() to verify blocking RESTART never runs synchronously inside the commit path.
        briefly(store, () => {
          for (let i = 0; i < 50; i++) insert.run(`bt-${budgetMs}-${i}`, `${i}:${pad}`);
        }, budgetMs);
        expect(events.filter(e => e.mode !== "PASSIVE")).toHaveLength(0);

        // Run the deferred off-path pressure escalation: busy_timeout must NEVER be raised above budgetMs.
        setTimeouts.length = 0;
        nowMs += 100;
        vi.advanceTimersByTime(0);
        expect(events.some(e => e.reason === "pressure-restart")).toBe(true);
        expect(setTimeouts.every(ms => ms <= budgetMs)).toBe(true);
        expect(Number((store.handle.prepare("PRAGMA busy_timeout").get() as Record<string, unknown>)["timeout"])).toBe(budgetMs);
      } finally {
        try { reader.exec("ROLLBACK"); } catch { /* already ended */ }
        reader.close();
        store.close();
      }
    }
  });

  test("armed timers yield to a handover before the toggle message arrives", () => {
    vi.useFakeTimers();
    const file = tempDb();
    openStore(file).close();
    const db = new DatabaseSync(file);
    const events: WalCheckpointInfo[] = [];
    let handedOff = false;
    const wal = new WalCheckpointer(db, file, 4096, { maxFrames: 1, pressureFrames: 2, maxWalFrames: 100,
      onCheckpoint: event => events.push(event) }, () => handedOff);
    try {
      db.exec("CREATE TABLE burst AS SELECT randomblob(32768) AS payload");
      wal.onCommit();
      expect(events.map(event => event.mode)).toEqual(["PASSIVE"]);
      handedOff = true;
      vi.advanceTimersByTime(WAL_CHECKPOINT_QUIET_MS);
      expect(events.map(event => event.mode)).toEqual(["PASSIVE"]);
    } finally { wal.close(); db.close(); }
  });

  test("#649: a thread opened while the engine owned checkpointing takes it back when the engine goes", () => {
    vi.useFakeTimers();
    let nowMs = 0;
    const file = tempDb();
    openStore(file).close();
    const events: WalCheckpointInfo[] = [];
    const opened = openStoreNoMigrate(file, { walCheckpoint: { disabled: true, quietMs: 500, maxFrames: 25, maxAgeMs: 1_000, clock: () => nowMs, onCheckpoint: info => events.push(info) } });
    if (!opened.ok) throw new Error(opened.message);
    try {
      const insert = opened.store.handle.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES (?, ?, 'queued', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')");
      const payload = "g".repeat(4_000);
      for (let i = 0; i < 20; i++) insert.run(`own-${i}`, `${i}:${payload}`);
      nowMs += 10_000; vi.advanceTimersByTime(10_000);
      expect(opened.store.walCheckpointerActive()).toBe(false);
      expect(events).toEqual([]);
      // The engine stopped: the thread re-enables Node's checkpointer (operate.ts) and its writes are checkpointed again.
      enableNodeBatchedCheckpoint(opened.store.handle);
      expect(opened.store.walCheckpointerActive()).toBe(true);
      for (let i = 20; i < 60; i++) { insert.run(`own-${i}`, `${i}:${payload}`); nowMs += 10; vi.advanceTimersByTime(0); }
      nowMs += 10_000; vi.advanceTimersByTime(10_000);
      expect(events.length).toBeGreaterThan(0);
    } finally {
      opened.store.close();
    }
  });

  test("keeps the Node checkpointer completely off when an external owner (Rust engine) owns checkpointing", () => {
    vi.useFakeTimers();
    let nowMs = 0;
    const file = tempDb();
    openStore(file).close();

    // Hold a passive reader open so sqlite3WalClose on writer close does not mask Node checkpoints.
    const keepWal = new DatabaseSync(file, { readOnly: true });
    try {
      keepWal.prepare("SELECT COUNT(*) FROM task").get();

      // 1. Opened with `walCheckpoint: { disabled: true }` (housekeeper / dispatch worker when engineActive=true).
      const disabledEvents: WalCheckpointInfo[] = [];
      const opened = openStoreNoMigrate(file, {
        walCheckpoint: {
          disabled: true,
          quietMs: 500,
          maxFrames: 25,
          maxAgeMs: 1_000,
          clock: () => nowMs,
          onCheckpoint: info => disabledEvents.push(info),
        },
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) throw new Error(opened.message);
      try {
        expect(opened.store.walCheckpointerActive()).toBe(false);
        expect(opened.store.handle.prepare("PRAGMA wal_autocheckpoint").get()).toEqual({ wal_autocheckpoint: 0 });
        const insert = opened.store.handle.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES (?, ?, 'queued', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')");
        const payload = "e".repeat(4_000);
        for (let i = 0; i < 40; i++) insert.run(`ext-${i}`, `${i}:${payload}`);
        nowMs += 10_000;
        vi.advanceTimersByTime(10_000);
        opened.store.close();
        expect(disabledEvents).toEqual([]);
      } finally {
        opened.store.close();
      }
      // Verify frames stayed uncheckpointed (waiting for the external Rust checkpointer, not checkpointed by Node).
      const probe = new DatabaseSync(file);
      try {
        const ckpt = probe.prepare("PRAGMA wal_checkpoint(PASSIVE)").get() as { busy: number; log: number; checkpointed: number };
        expect(ckpt.log).toBeGreaterThan(50);
        expect(ckpt.checkpointed).toBe(ckpt.log);
      } finally {
        probe.close();
      }

      // 2. Runtime handoff via `disableNodeAutoCheckpoint(store.handle)` (startEngineDispatch / runUpConsoleRole / up).
      const runtimeEvents: WalCheckpointInfo[] = [];
      const store = openStore(file, {
        walCheckpoint: {
          quietMs: 500,
          maxFrames: 25,
          maxAgeMs: 1_000,
          clock: () => nowMs,
          onCheckpoint: info => runtimeEvents.push(info),
        },
      });
      try {
        expect(store.walCheckpointerActive()).toBe(true);
        const insert = store.handle.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES (?, ?, 'queued', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')");
        // Arm a pending quiet timer before handing ownership to the engine.
        insert.run("before-handoff", "x".repeat(4_000));
        disableNodeAutoCheckpoint(store.handle);
        expect(store.walCheckpointerActive()).toBe(false);

        // Pending timer is cancelled and heavy writes + age + timers trigger zero Node checkpoints.
        for (let i = 0; i < 40; i++) insert.run(`during-engine-${i}`, "y".repeat(4_000));
        nowMs += 10_000;
        vi.advanceTimersByTime(10_000);
        expect(runtimeEvents).toEqual([]);

        // Once the external engine stops (after its own final PASSIVE checkpoint), re-enabling resumes Node batching.
        const engineShutdown = new DatabaseSync(file);
        try {
          const ckpt = engineShutdown.prepare("PRAGMA wal_checkpoint(PASSIVE)").get() as { busy: number; log: number; checkpointed: number };
          expect(ckpt.log).toBeGreaterThan(50);
          expect(ckpt.checkpointed).toBe(ckpt.log);
        } finally {
          engineShutdown.close();
        }
        enableNodeBatchedCheckpoint(store.handle);
        expect(store.walCheckpointerActive()).toBe(true);
        insert.run("after-engine", "z".repeat(4_000));
        expect(runtimeEvents).toEqual([]);
        nowMs += 500;
        vi.advanceTimersByTime(500);
        expect(runtimeEvents).toHaveLength(1);
        expect(runtimeEvents[0]!.reason).toBe("quiet");
        expect(runtimeEvents[0]!.checkpointed).toBe(runtimeEvents[0]!.log);
      } finally {
        store.close();
      }
    } finally {
      keepWal.close();
    }
  });

  test("M3: storage sweep and chat custody writers do not checkpoint while an external engine owns checkpointing", async () => {
    const file = tempDb();
    const dir = join(file, "..");
    openStore(file).close();

    const readSalt = (): [number, number] => {
      const hdr = readFileSync(`${file}-wal`);
      return [hdr.readUInt32BE(16), hdr.readUInt32BE(20)];
    };

    // Keep a passive reader open (no active transaction) so sqlite3WalClose on auxiliary writer close does not
    // auto-checkpoint, while any explicit PASSIVE checkpoint WOULD backfill all frames and cause the next write to
    // wrap to frame 1 with a brand new WAL salt.
    const prevSweepEnv = process.env["TOOLROLL_STORAGE_SWEEP"];
    delete process.env["TOOLROLL_STORAGE_SWEEP"];
    const keepWal = new DatabaseSync(file, { readOnly: true });
    const store = openStore(file, { walCheckpoint: { disabled: true } });
    try {
      keepWal.prepare("SELECT COUNT(*) FROM task").get();
      expect(store.walCheckpointerActive()).toBe(false);

      // Mark one-time checkout cleanup done so idleStorageSweep follows the regular schedule cleanly.
      const T0 = new Date("2026-12-01T09:00:00.000Z");
      store.recordAction({
        at: T0.toISOString(), actor: "worker", repo: null, taskId: null, runId: null,
        action: ONCE_ACTION, outcome: "nothing due", source: "policy", detail: "test",
      });
      // Seed a direct chat thread/turn/custody row so runChatTurn executes both its startup check (line 140) and
      // its custody write (`UPDATE direct_chat_custody SET agent_pid = ...`, line 264) and closes both connections.
      const turnId = "turn-m3-custody";
      store.handle.prepare(
        "INSERT INTO direct_chat_thread (id, owner, account_generation, title, repo, clone_path, branch, base_sha, provider, model_id, created_at, updated_at) VALUES (?, 'alex', 1, 'M3', ?, ?, 'main', '0000000000000000000000000000000000000000', 'codex', 'gpt-5', ?, ?)",
      ).run("thread-m3", dir, dir, T0.toISOString(), T0.toISOString());
      store.handle.prepare(
        "INSERT INTO direct_chat_turn (id, thread_id, seq, request_id, user_prompt, log_path, stderr_path, pid, status, created_at) VALUES (?, 'thread-m3', 1, 'req-m3', 'hi', ?, ?, ?, 'running', ?)",
      ).run(turnId, join(dir, "turn.log"), join(dir, "turn.err"), process.pid, T0.toISOString());
      store.handle.prepare(
        "INSERT INTO direct_chat_custody (turn_id) VALUES (?)",
      ).run(turnId);

      // Accumulate >40 uncheckpointed WAL frames in cycle S1 while the engine owns checkpointing (use state='done'
      // so sweepBusy() considers the worker idle and launches the scheduled sweep).
      const insert = store.handle.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES (?, ?, 'done', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')");
      const pad = "w".repeat(3_800);
      for (let i = 0; i < 45; i++) insert.run(`m3-seed-${i}`, `${i}:${pad}`);
      const saltBefore = readSalt();

      // 1. Automatic storage sweep: both `results` connection and `SweepRequest` must carry disableCheckpointer=true
      //    and must NOT run a PASSIVE checkpoint on close while Rust owns checkpointing.
      let capturedRequest: SweepRequest | null = null;
      let completeSweep: ((result: SweepCompletion) => void) | null = null;
      const supervisor: SweepSupervisor = {
        running: false,
        stop() {},
        start(request, complete) {
          capturedRequest = request;
          completeSweep = complete;
          return true;
        },
      };
      const dueAt = new Date(Date.now() + 72 * 3_600_000);
      idleStorageSweep(store, { databaseFile: file, pool: null, tempRoots: [], owner: {} }, () => dueAt, supervisor);
      expect(capturedRequest).not.toBeNull();
      expect(sweepRequest(capturedRequest)).toBe(true);
      expect(capturedRequest!.disableCheckpointer).toBe(true);

      // Simulate storage-sweep-child opening with request.disableCheckpointer === true, writing, and closing.
      const childOpened = openStoreNoMigrate(
        capturedRequest!.databaseFile,
        capturedRequest!.disableCheckpointer === true ? { walCheckpoint: { disabled: true } } : undefined,
      );
      expect(childOpened.ok).toBe(true);
      if (!childOpened.ok) throw new Error(childOpened.message);
      expect(childOpened.store.walCheckpointerActive()).toBe(false);
      childOpened.store.setServiceCursor("m3-child-probe", 1, dueAt);
      childOpened.store.close();

      // Complete the sweep so idleStorageSweep's `results` connection writes saveSweep() and calls results.close().
      completeSweep!({
        ok: true,
        record: { at: dueAt.toISOString(), source: "automatic", actor: "worker", parts: [{ kind: "test temp", count: 0, bytes: 0, failed: 0, items: [] }] },
      });

      // 2. Chat custody writer (`runChatTurn`): spec validates `disableCheckpointer: true`, opens custody store with
      //    checkpointer disabled, writes pid/pgid/start_identity, and closes without checkpointing.
      const specPath = join(dir, "turn.chat.json");
      const clone = join(dir, "clone");
      mkdirSync(clone);
      const spec: ChatTurnSpec = {
        version: 1,
        provider: "codex",
        binary: "/usr/bin/true",
        model: "gpt-5",
        effort: null,
        prompt: "hi",
        sessionId: null,
        capMicrousd: null,
        cwd: clone,
        env: {},
        secretEnv: [],
        fence: process.platform === "win32" ? null : { fence: [file], fenceGrants: { ...NO_GRANTS, guard: { databaseFile: file, agent: "codex", checkout: clone } } },
        network: process.platform === "win32" ? null : { open: true, hosts: [], loopback: "any" },
        socketRoots: [],
        temp: null,
        home: null,
        tools: { turnId, threadId: "thread-m3", person: "alex", repo: dir },
        untrusted: [],
        databaseFile: file,
        disableCheckpointer: true,
        stateRoot: dir,
        owned: { temp: "", skills: null },
        notice: null,
      };
      expect(chatTurnSpecFrom(spec)?.disableCheckpointer).toBe(true);
      expect(chatTurnSpecFrom({ ...spec, disableCheckpointer: "yes" })).toBeNull();
      expect(acpTurnSpecFrom({
        version: 1, provider: "claude", model: "sonnet", prompt: "hi", cwd: dir,
        launch: { file: "/bin/true", prefix: [], bindings: [] }, argv: [], expect: { name: "c", version: "1" },
        authMethod: null, attestationId: 1, runner: "r", databaseFile: file, disableCheckpointer: "bad",
        stateRoot: dir, fence: { fence: [], fenceGrants: {} }, network: { open: false, hosts: [], loopback: "none" },
        socketRoots: [], env: {}, tools: null, untrusted: [], owned: { temp: "", skills: null }, notice: null,
      })).toBeNull();
      writeFileSync(specPath, JSON.stringify(spec), { mode: 0o600 });
      await runChatTurn(specPath, () => {});

      // Verify custody write actually landed in direct_chat_custody without triggering a PASSIVE checkpoint on close.
      const custodyRow = store.handle.prepare("SELECT agent_pid FROM direct_chat_custody WHERE turn_id = ?").get(turnId) as { agent_pid: number | null };
      expect(custodyRow.agent_pid).not.toBeNull();

      // Write one more row on `store`: if ANY auxiliary writer had run PASSIVE on close, SQLite would have wrapped
      // the WAL to frame 1 with a new salt and tiny `log`. Same salt + log > 45 proves ZERO auxiliary checkpoints ran.
      insert.run("m3-after", "after");
      expect(readSalt()).toEqual(saltBefore);
      const probe = new DatabaseSync(file);
      try {
        const ckpt = probe.prepare("PRAGMA wal_checkpoint(PASSIVE)").get() as { busy: number; log: number; checkpointed: number };
        expect(ckpt.log).toBeGreaterThan(45);
        expect(ckpt.checkpointed).toBe(ckpt.log);
      } finally {
        probe.close();
      }

      // 3. `up` IPC message validation: only worker may emit `engine-checkpoint`, parent may relay it to console.
      expect(roleMessage({ type: "engine-checkpoint", active: false }, "worker")).toEqual({ type: "engine-checkpoint", active: false });
      expect(roleMessage({ type: "engine-checkpoint", active: true }, "console")).toBeNull();
      expect(roleMessage({ type: "engine-checkpoint", active: "yes" }, "worker")).toBeNull();
      expect(parentMessage({ type: "engine-checkpoint", active: false })).toEqual({ type: "engine-checkpoint", active: false });
      expect(parentMessage({ type: "engine-checkpoint", active: 1 })).toBeNull();
    } finally {
      if (prevSweepEnv === undefined) delete process.env["TOOLROLL_STORAGE_SWEEP"];
      else process.env["TOOLROLL_STORAGE_SWEEP"] = prevSweepEnv;
      store.close();
      keepWal.close();
    }
  });

  test("an initialization failure before disabling wal_autocheckpoint leaves SQLite autocheckpoint intact", () => {
    const file = tempDb();
    openStore(file).close();

    const raw = new DatabaseSync(file);
    try {
      expect(raw.prepare("PRAGMA wal_autocheckpoint").get()).toEqual({ wal_autocheckpoint: 1000 });
      const faulty = new Proxy(raw, {
        get(target, prop) {
          if (prop === "prepare") {
            return (sql: string) => {
              if (sql === "PRAGMA page_size") throw new Error("simulated init failure");
              return target.prepare(sql);
            };
          }
          const value: unknown = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as unknown as Database;

      const store = new Store(faulty);
      try {
        expect(store.walCheckpointerActive()).toBe(false);
        expect(raw.prepare("PRAGMA wal_autocheckpoint").get()).toEqual({ wal_autocheckpoint: 1000 });
      } finally {
        store.close();
      }
    } finally {
      try { raw.close(); } catch { /* closed by store */ }
    }
  });
});
