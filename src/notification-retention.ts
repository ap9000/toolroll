/**
 * Fixed retention for notifications that never settle by themselves (owner decision 2026-11-29: "clear lifecycle-ping
 * notifications and undeliverable legacy deliveries after 30 days"). It runs inside the daily retention sweep
 * (retention.ts sweepRetention), whatever the chosen notifications period, which still governs resolved notifications.
 *
 * The categories are explicit here, never inferred from strings at a call site:
 *
 * - LIFECYCLE_PING: a routine progress fact (notification-rows.ts LIFECYCLE_KINDS), told apart by its durable key in
 *   its exact shape `life:<kind>:<identity>:<ordinal>` and a kind that matches. These are never resolved by design. One
 *   goes once it is LIFECYCLE_RETENTION_DAYS old, every delivery of it is settled (delivered, or settled without a
 *   send: a `skipped:` receipt) with no live claim — and one with no delivery at all only while no chat is paired, since
 *   a paired chat that has not recorded it may still owe it —, no push to it is pending or claimed, no chat batch from the window
 *   still names it, and its task needs nothing kept (retention's finishedTask: cancelled, or done and completed, with
 *   nothing open below or around it).
 *   Pings go a whole key family at a time: the producer numbers the next ping of a family by counting the ones left
 *   (store.ts noteLifecycle), so deleting part of a family would make it reuse a key still in use and drop the new
 *   ping. A family with any ping that must stay keeps all of them; a family larger than one sweep's batch is held over
 *   and reported, never deleted in part; and retention's resolved-notification rule leaves every `life:` key alone.
 * - LEGACY_DELIVERY: a receipt v114 kept for a notification's old single-destination delivery
 *   (`legacy:single-destination`). No sender claims one, so one never delivered can never be. The sweep settles each
 *   (receipt LEGACY_SETTLED_RECEIPT, the same `skipped:` form every reader already takes as settled), and a settled
 *   one goes once its notification is LIFECYCLE_RETENTION_DAYS old.
 *
 * Every step is bounded (NOTIFICATION_SWEEP_BATCH rows; the next sweep takes the rest), re-reads what it deletes in
 * the same transaction, and is idempotent. Deleting rows frees pages inside the database file for new rows; the file
 * itself shrinks only when the sweep's reclaim (database-reclaim.ts: VACUUM once more than a quarter is free) runs.
 */
import { finishedTask } from "./finished-task-sql.js";
import { LIFECYCLE_KEY_PREFIX, LIFECYCLE_KINDS } from "./notification-rows.js";
import type { Store } from "./store.js";

export const LIFECYCLE_RETENTION_DAYS = 30;
/** At most this many rows per step per sweep. */
export const NOTIFICATION_SWEEP_BATCH = 2000;
/** store.ts LEGACY_NOTIFICATION_DESTINATION (a leaf can't import the store; a test holds them equal). */
export const LEGACY_DESTINATION = "legacy:single-destination";
/** What a settled legacy receipt says: settled without a send, as every `skipped:` receipt is. */
export const LEGACY_SETTLED_RECEIPT = "skipped:legacy-undeliverable";

export type NotificationRetentionCategory = "lifecycle-ping" | "legacy-delivery";
export const NOTIFICATION_RETENTION_CATEGORIES: Readonly<Record<NotificationRetentionCategory, { days: number; words: string }>> = Object.freeze({
  "lifecycle-ping": { days: LIFECYCLE_RETENTION_DAYS, words: "progress updates (task filed, build started, phase, finished…) once delivered and their task is finished" },
  "legacy-delivery": { days: LIFECYCLE_RETENTION_DAYS, words: "old single-destination delivery records that can never be delivered" },
});
/** The fixed rule in one sentence, for Settings → Retention and `retention show`. */
export const NOTIFICATION_RETENTION_WORDS = `Progress updates and undeliverable old delivery records go after ${LIFECYCLE_RETENTION_DAYS} days once settled, whatever this says.`;

const KINDS = LIFECYCLE_KINDS.map(kind => `'${kind}'`).join(", ");
/** The lifecycle category on notification `n`: a lifecycle kind, keyed `life:<that kind>:<identity, no colon>:<digits>`. */
const LIFECYCLE_PING = (n: string): string => `(${n}.kind IN (${KINDS})
  AND substr(${n}.dedupe_key, 1, length('${LIFECYCLE_KEY_PREFIX}' || ${n}.kind || ':')) = '${LIFECYCLE_KEY_PREFIX}' || ${n}.kind || ':'
  AND length(${n}.dedupe_key) - length(replace(${n}.dedupe_key, ':', '')) = 3
  AND rtrim(${n}.dedupe_key, '0123456789') <> ${n}.dedupe_key AND substr(rtrim(${n}.dedupe_key, '0123456789'), -1) = ':')`;
/** A notification `n` under a lifecycle key (`life:` prefix, any shape): the producer numbers these by counting their
 * family, so only the whole-family rule here may delete them — never retention's per-row resolved rule. */
export const UNDER_LIFECYCLE_KEY = (n: string): string => `substr(${n}.dedupe_key, 1, ${LIFECYCLE_KEY_PREFIX.length}) = '${LIFECYCLE_KEY_PREFIX}'`;
/** A key family: the key without its ordinal (what the producer counts under). */
const FAMILY = (n: string): string => `rtrim(${n}.dedupe_key, '0123456789')`;
/** A delivery on `d` that still owes something or is held right now. Settled = delivered, or a `skipped:` receipt. */
const UNSETTLED = (d: string): string => `((${d}.delivered_at IS NULL AND (${d}.receipt IS NULL OR ${d}.receipt NOT LIKE 'skipped:%'))
  OR (${d}.claim_owner IS NOT NULL AND ${d}.claim_expires_at > :now))`;
/** Notification `n` (a lifecycle ping) may go: old enough, settled everywhere, unclaimed, and needed by no open work.
 * `:finished` is the JSON list of task refs whose task needs nothing kept (finishedRefs), read once per pass rather
 * than per ping; the batch and outbound reads are uncorrelated, so SQLite reads each once. */
const PING_MAY_GO = (n: string, outbound: boolean): string => `(${LIFECYCLE_PING(n)} AND ${n}.created_at < :cutoff
  AND NOT EXISTS (SELECT 1 FROM notification_delivery d WHERE d.notification = ${n}.id AND ${UNSETTLED("d")})
  AND (EXISTS (SELECT 1 FROM notification_delivery d WHERE d.notification = ${n}.id)
    OR NOT EXISTS (SELECT 1 FROM chat_binding b WHERE b.revoked IS NULL))
  AND NOT EXISTS (SELECT 1 FROM push_delivery p WHERE p.notification = ${n}.id AND p.state IN ('pending', 'claimed'))
  AND ${n}.id NOT IN (SELECT i.notification FROM chat_batch_item i JOIN chat_batch b ON b.id = i.batch WHERE i.notification IS NOT NULL AND b.opened_at >= :cutoff)
  ${outbound ? `AND ${n}.id NOT IN (SELECT o.notification FROM telegram_outbound_message o)` : ""}
  AND (${n}.task_ref IS NULL OR ${n}.task_ref IN (SELECT value FROM json_each(:finished))))`;

/** Of the task refs old lifecycle pings name (or of `only`), those whose task needs nothing kept (retention's
 * finishedTask), as a JSON list. */
function finishedRefs(store: Store, cutoff: string, only?: readonly number[]): string {
  const among = only === undefined
    ? `SELECT DISTINCT n.task_ref FROM notification n WHERE substr(n.dedupe_key, 1, ${LIFECYCLE_KEY_PREFIX.length}) = '${LIFECYCLE_KEY_PREFIX}' AND n.created_at < :cutoff AND n.task_ref IS NOT NULL`
    : "SELECT value FROM json_each(:only)";
  const params = only === undefined ? { cutoff } : { only: JSON.stringify(only) };
  return JSON.stringify(store.handle.prepare(`SELECT r.id AS id FROM task_ref r WHERE r.id IN (${among}) AND ${finishedTask("r")}`).all(params).map(row => Number(row["id"])));
}

/** `deferred`: whole families left alone because each is larger than one sweep's batch on its own. */
export type NotificationLifecycleSweep = { settled: number; pings: number; legacyCleared: number; bytes: number; more: boolean; deferred: { families: number; pings: number } };

const cutoffOf = (now: Date): string => new Date(now.getTime() - LIFECYCLE_RETENTION_DAYS * 86_400_000).toISOString();
const hasTable = (store: Store, name: string): boolean =>
  store.handle.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

/** Families whose every ping may go, oldest first, with how many pings each holds. Reads only. */
function familiesThatMayGo(store: Store, now: Date, limit: number, finished = finishedRefs(store, cutoffOf(now))): { family: string; pings: number }[] {
  const outbound = hasTable(store, "telegram_outbound_message");
  // Every notification whose key is under `life:` joins its family, in the category or not: a family goes only whole.
  return store.handle.prepare(`SELECT ${FAMILY("n")} AS family, COUNT(*) AS pings
      FROM notification n WHERE substr(n.dedupe_key, 1, ${LIFECYCLE_KEY_PREFIX.length}) = '${LIFECYCLE_KEY_PREFIX}'
      GROUP BY family HAVING MIN(${PING_MAY_GO("n", outbound)}) = 1 ORDER BY MIN(n.id) LIMIT :limit`)
    .all({ now: now.toISOString(), cutoff: cutoffOf(now), limit, finished })
    .map(row => ({ family: String(row["family"]), pings: Number(row["pings"]) }));
}

/** What a sweep would do now, uncapped: legacy receipts to settle, pings that may go, settled legacy receipts to
 * clear. Reads only. */
export function notificationLifecyclePreview(store: Store, now: Date): { settle: number; pings: number; legacy: number } {
  const db = store.handle;
  const settle = Number(db.prepare(`SELECT COUNT(*) AS n FROM notification_delivery d WHERE d.destination = :legacy AND d.delivered_at IS NULL AND d.receipt IS NULL
    AND NOT (d.claim_owner IS NOT NULL AND d.claim_expires_at > :now)`).get({ legacy: LEGACY_DESTINATION, now: now.toISOString() })?.["n"] ?? 0);
  const pings = familiesThatMayGo(store, now, -1).reduce((sum, one) => sum + one.pings, 0);
  const legacy = Number(db.prepare(`SELECT COUNT(*) AS n FROM notification_delivery d JOIN notification n ON n.id = d.notification
    WHERE d.destination = :legacy AND (d.receipt = :settled OR (d.delivered_at IS NULL AND d.receipt IS NULL)) AND n.created_at < :cutoff`)
    .get({ legacy: LEGACY_DESTINATION, settled: LEGACY_SETTLED_RECEIPT, cutoff: cutoffOf(now) })?.["n"] ?? 0);
  return { settle, pings, legacy };
}

/** One bounded pass of the fixed notification retention: settle (a short write), pick whole families (reads only,
 * outside any write), then delete them and the old settled legacy receipts in one transaction that re-reads each. */
export function sweepNotificationLifecycle(store: Store, now: Date, batch = NOTIFICATION_SWEEP_BATCH): NotificationLifecycleSweep {
  const db = store.handle;
  const at = now.toISOString(), cutoff = cutoffOf(now);
  // 1. Settle what can never be delivered: a legacy receipt with no delivery, no receipt and no live claim.
  const settled = store.transact(() => Number(db.prepare(`UPDATE notification_delivery SET receipt = :settled WHERE rowid IN (
      SELECT d.rowid FROM notification_delivery d WHERE d.destination = :legacy AND d.delivered_at IS NULL AND d.receipt IS NULL
        AND NOT (d.claim_owner IS NOT NULL AND d.claim_expires_at > :now) LIMIT :batch)`)
    .run({ settled: LEGACY_SETTLED_RECEIPT, legacy: LEGACY_DESTINATION, now: at, batch }).changes));
  // 2. Whole lifecycle families, up to `batch` pings in all. A family larger than the batch on its own is held over
  // and reported (never deleted in part: that would make the producer reuse a key still in use).
  const families: string[] = [];
  const deferred = { families: 0, pings: 0 };
  let pings = 0, bytes = 0, more = false;
  for (const one of familiesThatMayGo(store, now, -1)) {
    if (one.pings > batch) { deferred.families++; deferred.pings += one.pings; continue; }
    if (more || pings + one.pings > batch) { more = true; continue; }
    families.push(one.family); pings += one.pings;
  }
  return store.transact(() => {
    let removed = 0;
    if (families.length > 0) {
      const outbound = hasTable(store, "telegram_outbound_message");
      const named = { families: JSON.stringify(families) };
      const inFamilies = `${FAMILY("n")} IN (SELECT value FROM json_each(:families)) AND substr(n.dedupe_key, 1, ${LIFECYCLE_KEY_PREFIX.length}) = '${LIFECYCLE_KEY_PREFIX}'`;
      // Re-read in this transaction: every ping of those families, and those still free to go. A family that changed
      // since it was picked (a new ping, a delivery reopened) isn't whole any more and stays.
      const all = db.prepare(`SELECT ${FAMILY("n")} AS family, n.id AS id, n.task_ref AS ref FROM notification n WHERE ${inFamilies}`).all(named);
      const refs = [...new Set(all.map(row => row["ref"]).filter(ref => ref !== null && ref !== undefined).map(Number))];
      const finished = finishedRefs(store, cutoff, refs);
      const free = new Set(db.prepare(`SELECT n.id AS id FROM notification n WHERE ${inFamilies} AND ${PING_MAY_GO("n", outbound)}`)
        .all({ ...named, now: at, cutoff, finished }).map(row => Number(row["id"])));
      const blocked = new Set(all.filter(row => !free.has(Number(row["id"]))).map(row => String(row["family"])));
      const ids = all.filter(row => !blocked.has(String(row["family"]))).map(row => Number(row["id"]));
      if (ids.length > 0) {
        const list = JSON.stringify(ids);
        bytes = Number(db.prepare("SELECT SUM(length(subject) + length(body) + 64) AS n FROM notification WHERE id IN (SELECT value FROM json_each(?))").get(list)?.["n"] ?? 0);
        for (const table of ["notification_delivery", "chat_message_ref", "push_delivery", "notification_actor"]) {
          db.prepare(`DELETE FROM ${table} WHERE notification IN (SELECT value FROM json_each(?))`).run(list);
        }
        removed = Number(db.prepare("DELETE FROM notification WHERE id IN (SELECT value FROM json_each(?))").run(list).changes);
      }
    }
    // 3. Settled legacy receipts whose notification is old enough.
    const legacyCleared = Number(db.prepare(`DELETE FROM notification_delivery WHERE rowid IN (
        SELECT d.rowid FROM notification_delivery d JOIN notification n ON n.id = d.notification
        WHERE d.destination = :legacy AND d.receipt = :settled AND n.created_at < :cutoff LIMIT :batch)`)
      .run({ legacy: LEGACY_DESTINATION, settled: LEGACY_SETTLED_RECEIPT, cutoff, batch }).changes);
    more ||= settled === batch || legacyCleared === batch;
    return { settled, pings: removed, legacyCleared, bytes: removed > 0 ? bytes : 0, more, deferred };
  });
}

/** "120 progress updates, 348 undeliverable delivery records; …settled; …held over", or "" when it did nothing. */
export function lifecycleWords(sweep: NotificationLifecycleSweep): string {
  const parts = [
    sweep.pings > 0 ? `${sweep.pings} progress update${sweep.pings === 1 ? "" : "s"}` : "",
    sweep.legacyCleared > 0 ? `${sweep.legacyCleared} undeliverable delivery record${sweep.legacyCleared === 1 ? "" : "s"}` : "",
  ].filter(Boolean);
  const settled = sweep.settled > 0 ? `${sweep.settled} undeliverable delivery record${sweep.settled === 1 ? "" : "s"} settled` : "";
  const held = sweep.deferred.families > 0
    ? `${sweep.deferred.families} progress update famil${sweep.deferred.families === 1 ? "y" : "ies"} (${sweep.deferred.pings} updates) held over: each is larger than one sweep's limit of ${NOTIFICATION_SWEEP_BATCH}`
    : "";
  return [parts.join(", "), settled, held].filter(Boolean).join("; ");
}
