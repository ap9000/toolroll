import { AsyncResource } from "node:async_hooks";
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { recordWalCommit } from "./sqlite-telemetry.js";
import type { Database, Statement } from "./store.js";

export type WalCheckpointInfo = {
  reason: "quiet" | "frame-cap" | "age-cap" | "pressure-restart" | "pressure-truncate" | "backpressure-probe" | "close";
  mode: "PASSIVE" | "RESTART" | "TRUNCATE";
  busy: number;
  log: number;
  checkpointed: number;
};

export type WalCheckpointPressureInfo = {
  walBytes: number;
  log: number;
  checkpointed: number;
  uncheckpointed: number;
  attempts: number;
  cause: "uncheckpointed" | "unrecycled";
  action: "restart" | "truncate" | "backpressure";
};

/** Raised when sustained reader pressure prevents WAL recycling past `maxWalFrames` even after bounded escalation.
 * Carries SQLite's `SQLITE_BUSY` primary code (`errcode = 5`) so existing `isDatabaseBusy` retry/skip paths handle it. */
export class WalBackpressureError extends Error {
  readonly code = "ERR_SQLITE_WAL_BACKPRESSURE";
  readonly errcode = 5;
  readonly walFrames: number;
  readonly walBytes: number;
  constructor(walFrames: number, walBytes: number) {
    super(`SQLite WAL failed to recycle (${walFrames} frames, ${walBytes} bytes) under sustained reader pressure; write deferred`);
    this.name = "WalBackpressureError";
    this.walFrames = walFrames;
    this.walBytes = walBytes;
  }
}

export type WalCheckpointOptions = {
  /** When true, Node's batched checkpointer stays off (for example when `toolroll-engine` owns WAL checkpointing)
   * while still setting `PRAGMA wal_autocheckpoint = 0` so SQLite does not checkpoint behind the external owner. */
  disabled?: boolean;
  /** Quiet window after the last committed write before running PRAGMA wal_checkpoint(PASSIVE). Default: 2,000 ms. */
  quietMs?: number;
  /** Hard cap on actual committed WAL frames before a synchronous PASSIVE checkpoint. Default: 1,000. */
  maxFrames?: number;
  /** Hard cap on time since the first uncheckpointed write before a synchronous PASSIVE checkpoint. Default: 5,000 ms. */
  maxAgeMs?: number;
  /** Live WAL frame threshold (uncheckpointed gap or total unrecycled cycle frames) that triggers off-path pressure
   * escalation (`RESTART`, then `TRUNCATE`). Default: `maxFrames * 4` (4,000 frames ≈ 16 MiB at default maxFrames). */
  pressureFrames?: number;
  /** Hard unrecycled WAL frame ceiling where repeated failed escalation engages bounded write backpressure
   * (`WalBackpressureError`, `errcode = 5`). Default: `max(pressureFrames * 2, maxFrames * 8)` (8,000 frames ≈ 32 MiB). */
  maxWalFrames?: number;
  /** Upper bound (ms) on SQLite `busy_timeout` during off-path pressure escalation; always clamped to the connection's
   * existing `busy_timeout` (never raised) and restored in `finally`. Default: 5 ms. */
  pressureRestartBusyMs?: number;
  /** Minimum cooldown (ms) between off-path pressure escalation attempts. Default: 5,000 ms. */
  pressureCooldownMs?: number;
  /** Number of failed escalation attempts before bounded backpressure engages at `maxWalFrames`. Default: 2. */
  backpressureAfterAttempts?: number;
  /** Monotonic millisecond clock (test seam). */
  clock?: () => number;
  /** Observer invoked after each checkpoint attempt (test seam). */
  onCheckpoint?: (info: WalCheckpointInfo) => void;
  /** Observer invoked when WAL pressure or bounded backpressure triggers. */
  onPressure?: (info: WalCheckpointPressureInfo) => void;
};

/** Batched WAL checkpoint defaults for writable file-backed Store connections: avoid synchronous per-commit
 * autocheckpoint stalls during streaming writes while keeping actual WAL frames strictly bounded even if timers never fire. */
export const WAL_CHECKPOINT_QUIET_MS = 2_000;
export const WAL_CHECKPOINT_MAX_FRAMES = 1_000;
export const WAL_CHECKPOINT_MAX_AGE_MS = 5_000;
export const WAL_CHECKPOINT_PRESSURE_MULTIPLIER = 4;
const WAL_CHECKPOINT_BACKPRESSURE_MULTIPLIER = 8;
// A deferred attempt still runs on the connection's JS thread. Give a
// transient reader a chance to finish without holding up the next turn.
export const WAL_CHECKPOINT_PRESSURE_RESTART_BUSY_MS = 5;
export const WAL_CHECKPOINT_PRESSURE_COOLDOWN_MS = 5_000;
const WAL_CHECKPOINT_BACKPRESSURE_ATTEMPTS = 2;
const WAL_CHECKPOINT_PRESSURE_BYTES_CAP = 32 * 1024 * 1024;

const WAL_HEADER_MAGIC_LE = 0x377f0682;
const WAL_HEADER_MAGIC_BE = 0x377f0683;

function walSaltsEqual(a: readonly [number, number] | null, b: readonly [number, number] | null): boolean {
  return a !== null && b !== null && a[0] === b[0] && a[1] === b[1];
}

/**
 * Batched WAL checkpointer for one writable file-backed Store connection.
 *
 * SQLite's default synchronous `wal_autocheckpoint` (1,000 pages) runs a full checkpoint inside whichever COMMIT
 * crosses page 1,000 — stalling streaming writes on the Node event loop. Store disables `wal_autocheckpoint` on
 * writable WAL connections and delegates checkpointing here (unless an external owner such as `toolroll-engine` owns
 * checkpointing, in which case this checkpointer stays completely off):
 * - While writes are active, a quiet-window timer (~2 s) debounces `PRAGMA wal_checkpoint(PASSIVE)` until streaming pauses.
 * - Hard cap 1 (frames): checks ACTUAL live WAL frames by reading only `-wal`'s 32-byte header `(salt1, salt2)` and
 *   the 24-byte frame header at the target frame index (SQLite never holds POSIX `fcntl` locks on `-wal`, only on the
 *   main database and `-shm`). Committed progress tracks SQLite's reported `(log, checkpointed)` exclusively, while
 *   stale rolled-back spilled frames are suppressed separately by their exact 24-byte header snapshot so rolled-back
 *   spills never inflate committed frame accounting or suppress genuine thresholds.
 * - Cycle identity (salts) is captured before AND after every checkpoint: if another writer resets the WAL in between,
 *   the stale watermark is dropped immediately so the new cycle starts cleanly from frame 0.
 * - Hard cap 2 (age): sustained streaming writes that keep resetting the quiet timer still checkpoint at 5 s.
 * - Bounded pressure response & recycle detection: detects BOTH uncheckpointed gaps AND failure to recycle the WAL
 *   (total live frames / WAL size across checkpoints in an unrecycled cycle, e.g. under alternating overlapping
 *   readers). Blocking escalation (`RESTART`, then `TRUNCATE`) runs off latency-sensitive request/commit execution
 *   with `busy_timeout` clamped to `min(existingTimeout, pressureRestartBusyMs)` (never raised) and restored in
 *   `finally`. If repeated escalation still fails and live frames reach `maxWalFrames`, bounded write backpressure
 *   (`WalBackpressureError`, `errcode = 5`) defers further writes after a zero-wait recovery probe until readers drain.
 * - `close()` cancels any pending timers and runs a final `PRAGMA wal_checkpoint(PASSIVE)` if writes occurred.
 * - Runs on the raw underlying Database (below `instrumentDatabase` and `trackWorkspaceWrites`) and inside an
 *   `AsyncResource` captured at Store creation, so background checkpoints never invalidate `work-reads.ts` caches or
 *   leak into request SQL tallies.
 */
/** SQLite's wal_checkpoint answers log = checkpointed = -1 when it couldn't run (another connection holds the lock). */
function walCountsUnknown(res: { log: number; checkpointed: number }): boolean {
  return !Number.isFinite(res.log) || !Number.isFinite(res.checkpointed) || res.log < 0 || res.checkpointed < 0;
}

export class WalCheckpointer {
  private readonly db: Database;
  private readonly native: Database & { isTransaction?: unknown; isOpen?: unknown };
  private readonly walPath: string;
  private readonly frameBytes: number;
  private readonly quietMs: number;
  private readonly maxFrames: number;
  private readonly maxAgeMs: number;
  private readonly pressureFrames: number;
  private readonly pressureBytes: number;
  private readonly maxWalFrames: number;
  private readonly pressureRestartBusyMs: number;
  private readonly pressureCooldownMs: number;
  private readonly backpressureAfterAttempts: number;
  private readonly clock: () => number;
  private readonly onCheckpoint?: WalCheckpointOptions["onCheckpoint"];
  private readonly onPressure?: WalCheckpointOptions["onPressure"];
  private readonly asyncScope = new AsyncResource("store-wal-checkpoint");
  private readonly hdrBuf = Buffer.allocUnsafe(32);
  private readonly frameHdrBuf = Buffer.allocUnsafe(24);
  private checkpointStmt: Statement | null = null;
  private restartStmt: Statement | null = null;
  private truncateStmt: Statement | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pressureTimer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;
  private firstDirtyAt: number | null = null;
  private lastCheckpointSalt: readonly [number, number] | null = null;
  private checkpointedFrames = 0;
  private lastCommittedLog = 0;
  private suppressedProbe: { targetFrame: number; salt: readonly [number, number]; header24: Buffer } | null = null;
  private unrecycledCheckpoints = 0;
  private restartedPendingWrap = false;
  private lastPressureAt: number | null = null;
  private pressureAttempts = 0;
  private backpressureActive = false;
  private disabled = false;
  private closed = false;

  constructor(db: Database, dbFile: string, pageSize: number, options: WalCheckpointOptions = {}, private readonly handedOff?: () => boolean) {
    this.db = db;
    this.native = db as Database & { isTransaction?: unknown; isOpen?: unknown };
    this.walPath = `${dbFile}-wal`;
    this.frameBytes = Math.max(512, pageSize) + 24;
    this.quietMs = Math.max(1, options.quietMs ?? WAL_CHECKPOINT_QUIET_MS);
    this.maxFrames = Math.max(1, Math.floor(options.maxFrames ?? WAL_CHECKPOINT_MAX_FRAMES));
    this.maxAgeMs = Math.max(1, options.maxAgeMs ?? WAL_CHECKPOINT_MAX_AGE_MS);
    this.pressureFrames = Math.max(
      this.maxFrames,
      Math.floor(options.pressureFrames ?? this.maxFrames * WAL_CHECKPOINT_PRESSURE_MULTIPLIER),
    );
    this.pressureBytes = Math.min(this.pressureFrames * this.frameBytes, WAL_CHECKPOINT_PRESSURE_BYTES_CAP);
    this.maxWalFrames = Math.max(
      this.pressureFrames,
      Math.floor(options.maxWalFrames ?? Math.max(this.pressureFrames * 2, this.maxFrames * WAL_CHECKPOINT_BACKPRESSURE_MULTIPLIER)),
    );
    this.pressureRestartBusyMs = Math.max(0, Math.floor(options.pressureRestartBusyMs ?? WAL_CHECKPOINT_PRESSURE_RESTART_BUSY_MS));
    this.pressureCooldownMs = Math.max(0, options.pressureCooldownMs ?? WAL_CHECKPOINT_PRESSURE_COOLDOWN_MS);
    this.backpressureAfterAttempts = Math.max(1, Math.floor(options.backpressureAfterAttempts ?? WAL_CHECKPOINT_BACKPRESSURE_ATTEMPTS));
    this.clock = options.clock ?? (() => performance.now());
    this.onCheckpoint = options.onCheckpoint;
    this.onPressure = options.onPressure;
    this.disabled = options.disabled === true;
  }

  markInitialDirty(): void {
    if (this.disabled || this.closed) return;
    this.dirty = true;
    this.firstDirtyAt = this.clock();
    this.armQuietTimer();
  }

  isEnabled(): boolean {
    return !this.disabled && !this.closed;
  }

  setDisabled(disabled: boolean): void {
    this.disabled = disabled;
    if (disabled) {
      if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
      this.dirty = false;
      this.firstDirtyAt = null;
    }
    this.resetCycleTracking();
  }

  private walBytes(): number {
    try { return statSync(this.walPath).size; } catch { return 0; }
  }

  exceedsWalLimit(): boolean {
    return this.walBytes() > 32 + this.maxWalFrames * this.frameBytes;
  }

  private resetCycleTracking(): void {
    this.lastCheckpointSalt = null;
    this.checkpointedFrames = 0;
    this.lastCommittedLog = 0;
    this.suppressedProbe = null;
    this.unrecycledCheckpoints = 0;
    this.restartedPendingWrap = false;
    this.lastPressureAt = null;
    this.pressureAttempts = 0;
    this.backpressureActive = false;
    if (this.pressureTimer !== null) { clearTimeout(this.pressureTimer); this.pressureTimer = null; }
  }

  private clearStatements(): void {
    this.checkpointStmt = null;
    this.restartStmt = null;
    this.truncateStmt = null;
  }

  /** Read `(salt1, salt2)` from `-wal`'s 32-byte header. Never opens `-shm` (POSIX fcntl lock safety). */
  private readWalSalt(): readonly [number, number] | null {
    let fd: number;
    try { fd = openSync(this.walPath, "r"); } catch { return null; }
    try {
      if (readSync(fd, this.hdrBuf, 0, 32, 0) < 32) return null;
      const magic = this.hdrBuf.readUInt32BE(0);
      if (magic !== WAL_HEADER_MAGIC_LE && magic !== WAL_HEADER_MAGIC_BE) return null;
      return [this.hdrBuf.readUInt32BE(16), this.hdrBuf.readUInt32BE(20)];
    } catch {
      return null;
    } finally {
      try { closeSync(fd); } catch { /* closing */ }
    }
  }

  /**
   * Check whether actual live frames in the current WAL cycle have reached the next frame cap (or pressure threshold).
   * Fast-exits with a single `statSync` whenever `-wal` is physically smaller than `maxFrames`. On larger or
   * preallocated/reused WAL files, reads the 32-byte WAL header plus the 24-byte frame header at `targetFrame - 1`
   * to verify its `(salt1, salt2)` belongs to the current WAL cycle and does not match an already-identified stale
   * rolled-back frame header.
   */
  private probeFrameCap(now: number): { hit: boolean; targetFrame: number; header24: Buffer | null } {
    const statBytes = this.walBytes();
    if (statBytes < 32) {
      this.resetCycleTracking();
      return { hit: false, targetFrame: this.maxFrames, header24: null };
    }
    if (statBytes < 32 + this.maxFrames * this.frameBytes && !this.backpressureActive) {
      return { hit: false, targetFrame: this.maxFrames, header24: null };
    }
    let fd: number;
    try { fd = openSync(this.walPath, "r"); } catch { return { hit: false, targetFrame: this.maxFrames, header24: null }; }
    try {
      const size = fstatSync(fd).size;
      if (size < 32) {
        this.resetCycleTracking();
        return { hit: false, targetFrame: this.maxFrames, header24: null };
      }
      if (readSync(fd, this.hdrBuf, 0, 32, 0) < 32) return { hit: false, targetFrame: this.maxFrames, header24: null };
      const magic = this.hdrBuf.readUInt32BE(0);
      if (magic !== WAL_HEADER_MAGIC_LE && magic !== WAL_HEADER_MAGIC_BE) return { hit: false, targetFrame: this.maxFrames, header24: null };
      const hdrPageSize = this.hdrBuf.readUInt32BE(8);
      const fBytes = (hdrPageSize >= 512 && hdrPageSize <= 65536 ? hdrPageSize : this.frameBytes - 24) + 24;
      const salt1 = this.hdrBuf.readUInt32BE(16);
      const salt2 = this.hdrBuf.readUInt32BE(20);
      const salt: readonly [number, number] = [salt1, salt2];
      if (this.lastCheckpointSalt !== null && !walSaltsEqual(this.lastCheckpointSalt, salt)) {
        // SQLite reset the WAL to frame 1 with fresh salts: clear previous cycle's watermark immediately.
        this.resetCycleTracking();
      }
      const base = Math.max(this.checkpointedFrames, this.lastCommittedLog);
      let targetFrame = base + this.maxFrames;
      const canEscalate = this.lastPressureAt === null || now - this.lastPressureAt >= this.pressureCooldownMs;
      if (canEscalate && !this.restartedPendingWrap) {
        if (this.lastCommittedLog > this.checkpointedFrames) {
          const gapTarget = Math.max(this.lastCommittedLog + 1, this.checkpointedFrames + this.pressureFrames);
          if (gapTarget < targetFrame) targetFrame = gapTarget;
        }
        if (this.lastCommittedLog > 0 && this.lastCommittedLog < this.pressureFrames) {
          if (this.pressureFrames < targetFrame) targetFrame = this.pressureFrames;
        }
      }
      // False-positive retry suppression stays separate from committed frame accounting: if an earlier probe hit a
      // rolled-back frame at `suppressedProbe.targetFrame` (above SQLite's committed log), keep watching THAT frame
      // until genuine commits overwrite its 24-byte header (changing its cumulative checksum).
      if (
        this.suppressedProbe !== null
        && walSaltsEqual(this.suppressedProbe.salt, salt)
        && this.suppressedProbe.targetFrame > base
        && this.suppressedProbe.targetFrame < targetFrame
      ) {
        targetFrame = this.suppressedProbe.targetFrame;
      }
      if (size < 32 + targetFrame * fBytes) return { hit: false, targetFrame, header24: null };
      const frameOffset = 32 + (targetFrame - 1) * fBytes;
      if (readSync(fd, this.frameHdrBuf, 0, 24, frameOffset) < 24) return { hit: false, targetFrame, header24: null };
      const saltMatches = this.frameHdrBuf.readUInt32BE(8) === salt1 && this.frameHdrBuf.readUInt32BE(12) === salt2;
      if (!saltMatches) return { hit: false, targetFrame, header24: null };
      if (
        this.suppressedProbe !== null
        && this.suppressedProbe.targetFrame === targetFrame
        && walSaltsEqual(this.suppressedProbe.salt, salt)
        && this.frameHdrBuf.equals(this.suppressedProbe.header24)
      ) {
        return { hit: false, targetFrame, header24: null };
      }
      return { hit: true, targetFrame, header24: Buffer.from(this.frameHdrBuf) };
    } catch {
      return { hit: false, targetFrame: this.maxFrames, header24: null };
    } finally {
      try { closeSync(fd); } catch { /* closing */ }
    }
  }

  private handleClosed(): boolean {
    if (this.native.isOpen !== false) return false;
    this.closed = true;
    this.dirty = false;
    this.clearStatements();
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
    if (this.pressureTimer !== null) { clearTimeout(this.pressureTimer); this.pressureTimer = null; }
    return true;
  }

  /**
   * Bounded write backpressure gate: only active after repeated escalation failed (or a non-yielding write burst
   * blew past `maxWalFrames` while a reader blocked zero-wait truncation). Always runs a fast salt check and a
   * zero-wait (`busy_timeout = 0`) TRUNCATE probe first so writes unblock immediately once readers drain.
   */
  assertWriteAllowed(): void {
    if (this.disabled || this.closed || !this.backpressureActive) return;
    if (this.handleClosed()) return;
    const saltBefore = this.readWalSalt();
    if (saltBefore === null || (this.lastCheckpointSalt !== null && !walSaltsEqual(this.lastCheckpointSalt, saltBefore))) {
      this.resetCycleTracking();
      return;
    }
    if (this.native.isTransaction !== true && this.tryZeroWaitTruncate(saltBefore)) {
      return;
    }
    throw new WalBackpressureError(this.lastCommittedLog, this.walBytes());
  }

  /** Lift backpressure if the readers have gone. Never refuses: a savepoint may only read, and its writes are checked. */
  clearIfBlocked(): void {
    try { this.assertWriteAllowed(); } catch (error) { if (!(error instanceof WalBackpressureError)) throw error; }
  }

  onCommit(): void {
    recordWalCommit();
    this.checkWal();
  }

  // On takeover the other connection may already have filled the log.
  checkWal(): void {
    if (this.disabled || this.closed || this.handleClosed()) return;
    const now = this.clock();
    if (!this.dirty) {
      this.dirty = true;
      this.firstDirtyAt = now;
    }

    // Hard cap 1 (actual WAL frames): triggers right after the commit that fills frame `targetFrame` in the current
    // WAL cycle, whether the WAL is growing fresh or reusing a preallocated file.
    const probe = this.probeFrameCap(now);
    if (probe.hit) {
      this.checkpointNow("frame-cap", probe.targetFrame, probe.header24);
      return;
    }

    // Hard cap 2 (age): sustained streaming writes that keep resetting the quiet timer still checkpoint at maxAgeMs.
    if (this.firstDirtyAt !== null && now - this.firstDirtyAt >= this.maxAgeMs) {
      this.checkpointNow("age-cap");
      return;
    }

    this.armQuietTimer();
  }

  private armQuietTimer(): void {
    if (this.disabled || this.handedOff?.() || this.closed || this.handleClosed()) return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.asyncScope.runInAsyncScope(() => {
        if (this.disabled || this.closed || !this.dirty || this.handleClosed()) return;
        if (this.native.isTransaction === true) { this.armQuietTimer(); return; }
        this.checkpointNow("quiet");
      });
    }, this.quietMs);
    this.timer.unref?.();
  }

  /**
   * Schedule blocking pressure escalation (`RESTART`, then `TRUNCATE`) onto its own off-request-path timer turn so
   * latency-sensitive commits/HTTP requests never wait inside SQLite's busy handler.
   */
  private schedulePressureEscalation(cause: WalCheckpointPressureInfo["cause"], delayMs = 0): void {
    if (this.disabled || this.handedOff?.() || this.closed || this.handleClosed() || this.pressureTimer !== null) return;
    this.pressureTimer = setTimeout(() => {
      this.pressureTimer = null;
      this.asyncScope.runInAsyncScope(() => {
        this.runPressureEscalation(cause);
      });
    }, delayMs);
    this.pressureTimer.unref?.();
  }

  /** Run a `RESTART` or `TRUNCATE` checkpoint with `busy_timeout` clamped to `min(current, maxBusyMs)` (never raised). */
  private runBoundedCheckpoint(
    mode: "RESTART" | "TRUNCATE",
    reason: "pressure-restart" | "pressure-truncate" | "backpressure-probe",
    maxBusyMs: number,
  ): { busy: number; log: number; checkpointed: number } | null {
    if (this.handedOff?.()) return null;
    let prevBusyTimeout: number | null = null;
    let changedTimeout = false;
    try {
      const btRow = this.db.prepare("PRAGMA busy_timeout").get() as Record<string, unknown> | undefined;
      const rawTimeout = btRow?.["timeout"] ?? btRow?.["busy_timeout"];
      const parsed = rawTimeout === undefined ? Number.NaN : Number(rawTimeout);
      if (Number.isFinite(parsed) && parsed >= 0) prevBusyTimeout = Math.trunc(parsed);
      if (prevBusyTimeout === null) return null;
      const targetBusyMs = Math.min(prevBusyTimeout, maxBusyMs);
      if (targetBusyMs < prevBusyTimeout) {
        this.db.exec(`PRAGMA busy_timeout = ${targetBusyMs}`);
        changedTimeout = true;
      }
      const stmt = mode === "TRUNCATE"
        ? (this.truncateStmt ??= this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)"))
        : (this.restartStmt ??= this.db.prepare("PRAGMA wal_checkpoint(RESTART)"));
      if (this.handedOff?.()) return null;
      const row = stmt.get() as Record<string, unknown> | undefined;
      const rBusy = Number(row?.["busy"] ?? 0);
      const rLog = Number(row?.["log"] ?? this.lastCommittedLog);
      const rCheckpointed = Number(row?.["checkpointed"] ?? this.checkpointedFrames);
      this.onCheckpoint?.({ reason, mode, busy: rBusy, log: rLog, checkpointed: rCheckpointed });
      return { busy: rBusy, log: rLog, checkpointed: rCheckpointed };
    } catch (error) {
      if (this.handleClosed() || /not open|closed/i.test(error instanceof Error ? error.message : String(error))) {
        this.closed = true;
        this.dirty = false;
        this.clearStatements();
      }
      return null;
    } finally {
      if (changedTimeout && prevBusyTimeout !== null && !this.closed) {
        try { this.db.exec(`PRAGMA busy_timeout = ${prevBusyTimeout}`); } catch { /* closing */ }
      }
    }
  }

  /** Zero-wait (`busy_timeout = 0`) TRUNCATE probe: never blocks, immediately reclaims the WAL once readers leave. */
  private tryZeroWaitTruncate(saltBefore: readonly [number, number]): boolean {
    const res = this.runBoundedCheckpoint("TRUNCATE", "backpressure-probe", 0);
    if (res === null) return false;
    const saltAfter = this.readWalSalt();
    if (saltAfter === null || res.busy === 0) {
      this.resetCycleTracking();
      this.dirty = false;
      this.firstDirtyAt = null;
      return true;
    }
    if (!walSaltsEqual(saltBefore, saltAfter)) {
      this.resetCycleTracking();
      this.lastCheckpointSalt = saltAfter;
      return true;
    }
    this.lastCheckpointSalt = saltAfter;
    // Another connection holds the checkpoint lock: SQLite reports log = checkpointed = -1. That is unknown, never
    // "small": keep the pressure state and the last committed position (#649).
    if (walCountsUnknown(res)) return false;
    this.checkpointedFrames = Math.max(0, res.checkpointed);
    this.lastCommittedLog = Math.max(0, res.log);
    const uncheckpointed = Math.max(0, res.log - res.checkpointed);
    if (res.log < this.maxWalFrames && uncheckpointed < this.maxWalFrames) {
      this.backpressureActive = false;
      return true;
    }
    return false;
  }

  /**
   * Off-request-path bounded pressure escalation: first tries `RESTART` to drain overlapping readers and let the next
   * write wrap cleanly to frame 1; repeated escalation upgrades to `TRUNCATE`; if repeated escalation fails at or
   * past `maxWalFrames`, engages bounded write backpressure (`WalBackpressureError`).
   */
  private runPressureEscalation(cause: WalCheckpointPressureInfo["cause"]): void {
    if (this.disabled || this.handedOff?.() || this.closed || this.handleClosed()) return;
    if (this.native.isTransaction === true) {
      this.schedulePressureEscalation(cause, 10);
      return;
    }
    const now = this.clock();
    if (this.lastPressureAt !== null && now - this.lastPressureAt < this.pressureCooldownMs) return;

    const saltBefore = this.readWalSalt();
    if (saltBefore === null) {
      this.resetCycleTracking();
      this.dirty = false;
      this.firstDirtyAt = null;
      return;
    }
    if (this.lastCheckpointSalt !== null && !walSaltsEqual(this.lastCheckpointSalt, saltBefore)) {
      this.resetCycleTracking();
      this.lastCheckpointSalt = saltBefore;
      return;
    }

    this.pressureAttempts++;
    this.lastPressureAt = now;
    const mode: "RESTART" | "TRUNCATE" = this.pressureAttempts >= 2 ? "TRUNCATE" : "RESTART";
    const reason = mode === "TRUNCATE" ? "pressure-truncate" : "pressure-restart";
    const action: WalCheckpointPressureInfo["action"] = mode === "TRUNCATE" ? "truncate" : "restart";
    this.onPressure?.({
      walBytes: this.walBytes(),
      log: this.lastCommittedLog,
      checkpointed: this.checkpointedFrames,
      uncheckpointed: Math.max(0, this.lastCommittedLog - this.checkpointedFrames),
      attempts: this.pressureAttempts,
      cause,
      action,
    });

    const escalated = this.runBoundedCheckpoint(mode, reason, this.pressureRestartBusyMs);
    if (escalated === null) return;

    const saltAfter = this.readWalSalt();
    if (saltAfter === null || (mode === "TRUNCATE" && escalated.busy === 0)) {
      this.resetCycleTracking();
      this.dirty = false;
      this.firstDirtyAt = null;
      return;
    }
    if (!walSaltsEqual(saltBefore, saltAfter)) {
      // Another connection cycled the WAL during escalation: discard old watermarks.
      this.resetCycleTracking();
      this.lastCheckpointSalt = saltAfter;
      this.dirty = false;
      this.firstDirtyAt = null;
      return;
    }

    this.lastCheckpointSalt = saltAfter;
    if (walCountsUnknown(escalated)) {
      // Contended (log = checkpointed = -1): an attempt that told nothing. Keep watermarks and pressure; try again.
      this.dirty = true;
      if (this.firstDirtyAt === null) this.firstDirtyAt = now;
      this.armQuietTimer();
      return;
    }
    this.checkpointedFrames = Math.max(0, escalated.checkpointed);
    this.lastCommittedLog = Math.max(0, escalated.log);

    if (escalated.busy === 0 && escalated.checkpointed >= escalated.log) {
      // RESTART succeeded: all WAL readers drained; the next write will wrap to frame 1 with fresh salts.
      this.restartedPendingWrap = true;
      this.pressureAttempts = 0;
      this.lastPressureAt = null;
      this.backpressureActive = false;
      this.dirty = false;
      this.firstDirtyAt = null;
      return;
    }

    const uncheckpointed = Math.max(0, escalated.log - escalated.checkpointed);
    if (
      !this.backpressureActive
      && this.pressureAttempts >= this.backpressureAfterAttempts
      && (escalated.log >= this.maxWalFrames || uncheckpointed >= this.maxWalFrames)
    ) {
      this.backpressureActive = true;
      this.onPressure?.({
        walBytes: this.walBytes(),
        log: escalated.log,
        checkpointed: escalated.checkpointed,
        uncheckpointed,
        attempts: this.pressureAttempts,
        cause,
        action: "backpressure",
      });
    }
    this.dirty = true;
    if (this.firstDirtyAt === null) this.firstDirtyAt = now;
    this.armQuietTimer();
  }

  private checkpointNow(
    reason: "quiet" | "frame-cap" | "age-cap" | "close",
    attemptedTarget = 0,
    attemptedHeader24: Buffer | null = null,
  ): void {
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
    if (this.disabled || this.handedOff?.()) return;
    if (this.closed && reason !== "close") return;
    if (this.handleClosed()) return;
    if (this.native.isTransaction === true && reason !== "close") { this.armQuietTimer(); return; }
    const now = this.clock();
    const prevSalt = this.lastCheckpointSalt;
    const prevLog = this.lastCommittedLog;
    const saltBefore = this.readWalSalt();
    let busy = 0, log = 0, checkpointed = 0;
    try {
      const stmt = (this.checkpointStmt ??= this.db.prepare("PRAGMA wal_checkpoint(PASSIVE)"));
      if (this.handedOff?.()) return;
      const row = stmt.get() as Record<string, unknown> | undefined;
      busy = Number(row?.["busy"] ?? 0);
      log = Number(row?.["log"] ?? 0);
      checkpointed = Number(row?.["checkpointed"] ?? 0);
    } catch (error) {
      if (this.handleClosed() || /not open|closed/i.test(error instanceof Error ? error.message : String(error))) {
        this.closed = true;
        this.dirty = false;
        this.clearStatements();
        return;
      }
      if (reason !== "close") {
        this.firstDirtyAt = now;
        this.armQuietTimer();
      }
      return;
    }
    this.onCheckpoint?.({ reason, mode: "PASSIVE", busy, log, checkpointed });

    const saltAfter = this.readWalSalt();
    if (saltAfter === null) {
      this.resetCycleTracking();
      this.dirty = false;
      this.firstDirtyAt = null;
      return;
    }
    if (!walSaltsEqual(saltBefore, saltAfter)) {
      // Another writer reset or started a new WAL cycle between `saltBefore` and `saltAfter`: drop the old cycle's
      // watermark so the new cycle starts cleanly from frame 0.
      this.resetCycleTracking();
      this.lastCheckpointSalt = saltAfter;
      this.dirty = false;
      this.firstDirtyAt = null;
      return;
    }

    if (prevSalt !== null && !walSaltsEqual(prevSalt, saltAfter)) {
      this.resetCycleTracking();
    } else if (this.restartedPendingWrap && log > prevLog) {
      // Another reader prevented wrap after an earlier RESTART and the same cycle grew further.
      this.restartedPendingWrap = false;
    }

    this.lastCheckpointSalt = saltAfter;
    if (walCountsUnknown({ log, checkpointed })) {
      // Contended (log = checkpointed = -1): no committed position, so nothing is suppressed, no watermark moves and
      // no pressure clears; the WAL is still dirty and is checked again (#649).
      if (reason !== "close") {
        this.dirty = true;
        if (this.firstDirtyAt === null) this.firstDirtyAt = now;
        this.armQuietTimer();
      }
      return;
    }
    this.checkpointedFrames = Math.max(0, checkpointed);
    this.lastCommittedLog = Math.max(0, log);
    if (log > 0) this.unrecycledCheckpoints++;

    if (attemptedTarget > 0 && log < attemptedTarget && attemptedHeader24 !== null) {
      // Rolled-back / uncommitted frames carried the current salt past SQLite's committed log: keep committed progress
      // strictly from SQLite and suppress only this exact stale frame header.
      this.suppressedProbe = { targetFrame: attemptedTarget, salt: saltAfter, header24: attemptedHeader24 };
    } else if (
      this.suppressedProbe !== null
      && (log >= this.suppressedProbe.targetFrame || !walSaltsEqual(this.suppressedProbe.salt, saltAfter))
    ) {
      this.suppressedProbe = null;
    }

    const hasGap = busy > 0 || checkpointed < log;
    const uncheckpointed = Math.max(0, log - checkpointed);
    const walBytes = this.walBytes();
    const gapPressure = hasGap && uncheckpointed >= this.pressureFrames;
    const recyclePressure = !this.restartedPendingWrap && (
      log >= this.pressureFrames
      || (walBytes >= this.pressureBytes && log >= this.maxFrames && this.unrecycledCheckpoints >= 2)
    );
    const underPressure = reason !== "close" && !this.disabled && (gapPressure || recyclePressure);
    const cause: WalCheckpointPressureInfo["cause"] = gapPressure ? "uncheckpointed" : "unrecycled";

    if (underPressure) {
      const cooldownReady = this.lastPressureAt === null || now - this.lastPressureAt >= this.pressureCooldownMs;
      if (reason === "quiet") {
        if (cooldownReady) {
          this.runPressureEscalation(cause);
          return;
        }
      } else {
        // Keep blocking RESTART/TRUNCATE off the synchronous commit/request path.
        if (cooldownReady) this.schedulePressureEscalation(cause);
        // Non-yielding synchronous burst guard: if writes blow straight past `maxWalFrames` without yielding to timers
        // (or after repeated failed escalations), probe with zero wait and engage bounded backpressure if still pinned.
        if (!this.backpressureActive && (log >= this.maxWalFrames || uncheckpointed >= this.maxWalFrames)) {
          if (this.tryZeroWaitTruncate(saltAfter)) return;
          this.backpressureActive = true;
          this.onPressure?.({
            walBytes: this.walBytes(),
            log: this.lastCommittedLog,
            checkpointed: this.checkpointedFrames,
            uncheckpointed: Math.max(0, this.lastCommittedLog - this.checkpointedFrames),
            attempts: this.pressureAttempts,
            cause,
            action: "backpressure",
          });
        }
      }
    }

    const fullyCheckpointed = busy === 0 && checkpointed >= log;
    if ((fullyCheckpointed && !recyclePressure) || reason === "close") {
      this.dirty = false;
      this.firstDirtyAt = null;
    } else if (!this.disabled && !this.closed) {
      // Either a concurrent reader pinned backfill or the WAL failed to recycle: keep the quiet timer armed.
      this.dirty = true;
      this.firstDirtyAt = now;
      this.armQuietTimer();
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
    if (this.pressureTimer !== null) { clearTimeout(this.pressureTimer); this.pressureTimer = null; }
    if (!this.disabled && this.dirty) this.checkpointNow("close");
    this.clearStatements();
  }
}
