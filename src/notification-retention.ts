/**
 * Fixed retention for lifecycle notifications and undeliverable legacy delivery receipts.
 * All preview and batched whole-family sweeping execute natively in `toolroll-engine`
 * (`retention.rs`); this module holds constants, wording, and thin bridges to Rust.
 */
import { databaseFileOf, execEngineHousekeepingSync } from "./engine-launch.js";
import type { Store } from "./store.js";

export const LIFECYCLE_RETENTION_DAYS = 30;
/** At most this many rows per step per sweep. */
const NOTIFICATION_SWEEP_BATCH = 2000;
/** store.ts LEGACY_NOTIFICATION_DESTINATION (a leaf can't import the store; a test holds them equal). */
export const LEGACY_DESTINATION = "legacy:single-destination";
/** What a settled legacy receipt says: settled without a send, as every `skipped:` receipt is. */
export const LEGACY_SETTLED_RECEIPT = "skipped:legacy-undeliverable";

/** The fixed rule in one sentence, for Settings → Retention and `retention show`. */
export const NOTIFICATION_RETENTION_WORDS = `Progress updates and undeliverable old delivery records go after ${LIFECYCLE_RETENTION_DAYS} days once settled, whatever this says.`;

/** `deferred`: whole families left alone because each is larger than one sweep's batch on its own. */
export type NotificationLifecycleSweep = { settled: number; pings: number; legacyCleared: number; bytes: number; more: boolean; deferred: { families: number; pings: number } };

/** What a sweep would do now, uncapped, computed by Rust `toolroll-engine retention lifecycle-preview`. */
export function notificationLifecyclePreview(store: Store, now: Date): { settle: number; pings: number; legacy: number } {
  const dbPath = databaseFileOf(store.handle);
  if (dbPath === null) throw new Error("notificationLifecyclePreview requires a file-backed database");
  return execEngineHousekeepingSync<{ settle: number; pings: number; legacy: number }>(
    "retention",
    "lifecycle-preview",
    { now: now.toISOString() },
    { dbPath },
  );
}

/** One bounded pass of the fixed notification retention via Rust `toolroll-engine retention lifecycle-sweep`. */
export function sweepNotificationLifecycle(store: Store, now: Date, batch = NOTIFICATION_SWEEP_BATCH): NotificationLifecycleSweep {
  const dbPath = databaseFileOf(store.handle);
  if (dbPath === null) throw new Error("sweepNotificationLifecycle requires a file-backed database");
  return execEngineHousekeepingSync<NotificationLifecycleSweep>(
    "retention",
    "lifecycle-sweep",
    { now: now.toISOString(), batch },
    { dbPath },
  );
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
