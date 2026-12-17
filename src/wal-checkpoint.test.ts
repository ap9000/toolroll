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
  WAL_CHECKPOINT_MAX_AGE_MS,
  WAL_CHECKPOINT_MAX_FRAMES,
  WAL_CHECKPOINT_QUIET_MS,
  type WalCheckpointInfo,
} from "./store.js";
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
});
