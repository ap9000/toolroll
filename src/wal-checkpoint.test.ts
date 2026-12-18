/**
 * Batched SQLite WAL checkpointing in Store (store.ts):
 * - Disables SQLite's default synchronous wal_autocheckpoint on writable file-backed WAL connections
 *   while preserving synchronous=FULL.
 * - Debounces PRAGMA wal_checkpoint(PASSIVE) onto a ~2 s quiet-window timer during streaming bursts.
 * - Enforces hard caps (1,000 frames or 5 s dirty age) synchronously even if the event loop never yields to timers.
 * - Cancels timers and checkpoints on Store.close(), even when another connection keeps the WAL open.
 */
import { afterEach, describe, expect, test, vi } from "vitest";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  openStore,
  openStoreNoMigrate,
  openStoreReadOnly,
  Store,
  WAL_CHECKPOINT_MAX_AGE_MS,
  WAL_CHECKPOINT_MAX_FRAMES,
  WAL_CHECKPOINT_QUIET_MS,
  type Database,
  type WalCheckpointInfo,
  type WalCheckpointPressureInfo,
} from "./store.js";
import { disableNodeAutoCheckpoint, enableNodeBatchedCheckpoint } from "./db-tuning.js";
import { writesSoFar } from "./sqlite-telemetry.js";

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

  test("escalates a persistently pinned reader with a bounded pressure RESTART, cooldown, and busy_timeout restore", () => {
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
      // Cross 25, 50, 80 (pressure!), 105, 130 frames within the 5 s pressure cooldown window.
      for (let i = 0; i < 45; i++) {
        insert.run(`press-${i}`, `${i}:${payload}`);
        nowMs += 10;
      }

      // Bounded pressure fired exactly once despite crossing 80+ frames and continuing writes inside the cooldown.
      expect(pressures).toHaveLength(1);
      expect(pressures[0]!.uncheckpointed).toBeGreaterThanOrEqual(80);
      expect(pressures[0]!.attempts).toBe(1);
      const restarts = events.filter(e => e.reason === "pressure-restart");
      expect(restarts).toHaveLength(1);
      expect(restarts[0]!.mode).toBe("RESTART");
      expect(restarts[0]!.busy).toBe(1);
      // Original busy_timeout must be restored immediately after the bounded RESTART.
      expect(Number((store.handle.prepare("PRAGMA busy_timeout").get() as Record<string, unknown>)["timeout"])).toBe(initialTimeout);

      // Once cooldown elapses and another frame cap hits, pressure escalates once more (bounded periodic retry).
      nowMs += 5_000;
      for (let i = 45; i < 60; i++) insert.run(`press-${i}`, `${i}:${payload}`);
      expect(pressures).toHaveLength(2);
      expect(pressures[1]!.attempts).toBe(2);
      expect(events.filter(e => e.reason === "pressure-restart")).toHaveLength(2);

      // Releasing the reader allows the next quiet checkpoint to drain 100% of frames and reset pressure state.
      reader.exec("ROLLBACK");
      nowMs += 2_000;
      vi.advanceTimersByTime(2_000);
      const last = events.at(-1)!;
      expect(last.reason).toBe("quiet");
      expect(last.mode).toBe("PASSIVE");
      expect(last.busy).toBe(0);
      expect(last.checkpointed).toBe(last.log);
    } finally {
      try { reader.exec("ROLLBACK"); } catch { /* already ended */ }
      reader.close();
      store.close();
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
