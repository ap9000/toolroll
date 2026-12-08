/**
 * v103: the action ledger as a hash chain. Sealing, full/incremental verification,
 * checkpoint recording, and external checkpoint matching execute natively in
 * `toolroll-engine` (`ledger.rs`); this module holds constants, `entryHash`, and
 * thin bridges to Rust.
 */
import { createHash } from "node:crypto";
import { databaseFileOf, execEngineHousekeepingSync } from "./engine-launch.js";
import type { Database } from "./store.js";

/** Where the chain starts: the previous fingerprint of the first entry. */
export const LEDGER_GENESIS = createHash("sha256").update("standing-orders/action-ledger/v103", "utf8").digest("hex");

const FIELDS = ["id", "at", "actor", "repo", "task_id", "run_id", "action", "outcome", "source", "detail"] as const;
/** A whole number column as JavaScript can hold it. */
export const safeWhole = (column: string, as = column) =>
  `CASE WHEN typeof(${column}) = 'integer' AND ${column} NOT BETWEEN -9007199254740991 AND 9007199254740991 THEN CAST(${column} AS TEXT) ELSE ${column} END AS ${as}`;

/** An entry's fingerprint: the previous one and the entry's own fields, in a fixed order. */
export function entryHash(prev: string, row: Record<string, unknown>): string {
  const fields = FIELDS.map(name => { const value = row[name]; return value === undefined ? null : typeof value === "bigint" ? Number(value) : value; });
  return createHash("sha256").update(`${prev}\n${JSON.stringify(fields)}`, "utf8").digest("hex");
}

const LARGEST = Number.MAX_SAFE_INTEGER;
export const IN_RANGE = `BETWEEN 1 AND ${LARGEST}`;

export type LedgerChainReport = {
  ok: boolean;
  /** Entries checked, and the last sealed entry's id and fingerprint (the head). */
  entries: number;
  through: number | null;
  head: string;
  /** Entries written after the last seal (sealed on the next pass; not yet part of the proof). */
  unsealed: number;
  checkpoints: number;
  /** The first place the chain breaks, in words. */
  problem: { id: number | null; what: string } | null;
  /** When the whole chain was last walked from its first entry (later entries were checked as they were added). */
  checkedAt: string | null;
};

/** Where a walk may start instead of the first entry: a head this process walked to before. */
export type VerifiedHead = { through: number; head: string; entries: number };

function readBusyTimeoutMs(db: Database): number {
  const row = db.prepare("PRAGMA busy_timeout").get();
  const raw = row?.["timeout"];
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : 5_000;
}

function requireDbPath(db: Database, op: string): string {
  const dbPath = databaseFileOf(db);
  if (dbPath === null) throw new Error(`ledger ${op} requires a file-backed database`);
  return dbPath;
}

/** Seal every entry written since the last seal via Rust `toolroll-engine ledger seal`. */
export function sealLedger(db: Database, busyTimeoutMs?: number): number {
  const dbPath = requireDbPath(db, "seal");
  const timeout = busyTimeoutMs ?? readBusyTimeoutMs(db);
  const res = execEngineHousekeepingSync<
    { ok: true; sealed: number } | { ok: false; busy: true; errcode: number; error: string }
  >("ledger", "seal", { busyTimeoutMs: timeout }, { dbPath });
  if (!res.ok) {
    throw Object.assign(new Error(res.error || "database is locked"), { errcode: res.errcode ?? 5 });
  }
  return res.sealed;
}

/** Walk the ledger hash chain via Rust `toolroll-engine ledger verify`. */
export function verifyLedgerChain(db: Database, from?: VerifiedHead, checkedAt: string | null = null): LedgerChainReport {
  const dbPath = requireDbPath(db, "verify");
  return execEngineHousekeepingSync<LedgerChainReport>(
    "ledger",
    "verify",
    {
      ...(from === undefined ? {} : { from }),
      checkedAt,
      busyTimeoutMs: readBusyTimeoutMs(db),
    },
    { dbPath },
  );
}

/** Whether the chain still ends at a head someone copied off the machine (`<through>:<hash>`), via Rust. */
export function matchesOutsideCheckpoint(db: Database, checkpoint: string): { ok: boolean; what: string } {
  const dbPath = requireDbPath(db, "match");
  return execEngineHousekeepingSync<{ ok: boolean; what: string }>(
    "ledger",
    "match",
    { checkpoint, busyTimeoutMs: readBusyTimeoutMs(db) },
    { dbPath },
  );
}

/** Record an automatic or manual ledger checkpoint via Rust `toolroll-engine ledger checkpoint`. */
export function recordLedgerCheckpoint(
  db: Database,
  by: string,
  now: Date,
  automatic?: { head?: { through: number; hash: string } },
): { through: number; hash: string } | { problem: string } | null {
  const dbPath = requireDbPath(db, "checkpoint");
  return execEngineHousekeepingSync<{ through: number; hash: string } | { problem: string } | null>(
    "ledger",
    "checkpoint",
    {
      by,
      now: now.toISOString(),
      automatic: automatic !== undefined,
      ...(automatic?.head === undefined ? {} : { head: automatic.head }),
      busyTimeoutMs: readBusyTimeoutMs(db),
    },
    { dbPath },
  );
}
