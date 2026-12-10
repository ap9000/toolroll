/**
 * v214: widen checkout_cleanup_setting.idle CHECK to admit '2d' ("After 2 days idle") and add
 * low_disk_gb (NULL = default 10 GB, 0 = off, 1..1000 = GB threshold for low-disk checkout cleanup).
 */
import { catalogOf, occurrences, rebuildPreserving, tableSql } from "./acp-providers-schema.js";
import type { Database } from "./store.js";

export const V214_STEPS = Object.freeze(["storage-policy"] as const);

export const V213_IDLE_CHECK = "idle IN ('7d', '14d', '30d', 'never')";
export const V214_IDLE_CHECK = "idle IN ('2d', '7d', '14d', '30d', 'never')";
export const V214_LOW_DISK_COLUMN = "low_disk_gb INTEGER CHECK (low_disk_gb IS NULL OR (low_disk_gb >= 0 AND low_disk_gb <= 1000))";

export const V214_WIDENED: readonly (readonly [table: string, before: string, after: string])[] = Object.freeze([
  ["checkout_cleanup_setting", V213_IDLE_CHECK, V214_IDLE_CHECK] as const,
]);

export function storagePolicyShapeProblem(db: Database): string | null {
  const sql = tableSql(db, "checkout_cleanup_setting");
  if (sql === null) return "the checkout_cleanup_setting table is missing";
  if (occurrences(sql, V214_IDLE_CHECK) !== 1 || occurrences(sql, V213_IDLE_CHECK) !== 0) {
    return "the checkout_cleanup_setting table has an unknown shape (it can't record 2d idle retention)";
  }
  if (occurrences(sql, V214_LOW_DISK_COLUMN) !== 1) {
    return "the checkout_cleanup_setting table is missing low_disk_gb or has an unknown shape";
  }
  return null;
}

/** Runs inside an IMMEDIATE transaction with foreign_keys OFF. Idempotent on already-migrated or baseline files. */
export function adoptStoragePolicy(db: Database): void {
  const sql = tableSql(db, "checkout_cleanup_setting");
  if (sql === null) throw new Error("the checkout_cleanup_setting table is missing");
  if (occurrences(sql, V214_IDLE_CHECK) === 0) {
    if (occurrences(sql, V213_IDLE_CHECK) !== 1) {
      throw new Error("the checkout_cleanup_setting table has an unknown shape; refusing to widen its idle check");
    }
    rebuildPreserving(db, [{
      table: "checkout_cleanup_setting",
      sql: sql.replace(V213_IDLE_CHECK, V214_IDLE_CHECK),
      before: catalogOf(db, "checkout_cleanup_setting"),
    }], 214);
  }
  const afterSql = tableSql(db, "checkout_cleanup_setting")!;
  const cols = new Set((db.prepare("PRAGMA table_info(checkout_cleanup_setting)").all() as { name?: unknown }[]).map(r => String(r.name)));
  if (!cols.has("low_disk_gb")) {
    db.exec(`ALTER TABLE checkout_cleanup_setting ADD COLUMN ${V214_LOW_DISK_COLUMN}`);
  } else if (occurrences(afterSql, V214_LOW_DISK_COLUMN) !== 1) {
    throw new Error("the checkout_cleanup_setting table has an unknown shape; refusing to alter low_disk_gb");
  }
}
