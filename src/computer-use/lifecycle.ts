import type { Store } from "../store.js";
import { audit, causes, type Cause } from "./ledger.js";

type Lease = { launchId: string; grantId: string; uid: number; sessionId: string; state: "active" | "paused"; pausedReason: Cause | null };
// One console owns this mirror. A stale entry can never substitute for a persisted grant.
export const leases = new WeakMap<Store, Lease>();

/** Must be called inside the transaction that observes the cause. A pause retains the
 * credential. Expiring a shorter grant does not terminate the enclosing launch. */
export function transition(store: Store, launchId: string, cause: Cause, now: Date, grantOnly?: string): void {
  const state = causes[cause], db = store.handle;
  if (grantOnly === undefined && state !== "paused") {
    const changed = db.prepare("UPDATE computer_use_launch SET state=? WHERE launch_id=? AND state='active'").run(state, launchId);
    if (!changed.changes) return;
    audit(store, { v: "cu.v1", event: cause === "stopped" || cause === "stop_all" ? "stop" : "invalidation", launchId, outcome: state, cause }, now);
  }
  const rows = db.prepare(`UPDATE computer_use_grant SET state=?,reason=? WHERE launch_id=? AND state IN ('active','paused')
    AND (? IS NULL OR grant_id=?) AND (state<>? OR reason IS NOT ?) RETURNING grant_id`)
    .all(state, cause, launchId, grantOnly ?? null, grantOnly ?? null, state, cause);
  for (const row of rows) {
    const grantId = String(row["grant_id"]);
    audit(store, { v: "cu.v1", event: state === "paused" ? "pause" : "invalidation", grantId, launchId, outcome: state, cause }, now);
    const lease = leases.get(store);
    if (lease?.grantId === grantId) {
      if (state === "paused" && cause !== "lease_lost") leases.set(store, { ...lease, state, pausedReason: cause });
      else leases.delete(store);
    }
  }
}

export function runEnding(store: Store, id: number, cause: "task_stopped" | "launch_ended", now: Date): void {
  const row = store.handle.prepare("SELECT launch_id FROM computer_use_launch WHERE run_id=? AND state='active'").get(id);
  if (row) transition(store, String(row["launch_id"]), cause, now);
}

export function interruptMac(store: Store, cause: Cause, now: Date): void {
  store.transact(() => {
    for (const row of store.handle.prepare("SELECT launch_id FROM computer_use_launch WHERE state='active'").all()) {
      transition(store, String(row["launch_id"]), cause, now);
    }
  });
}
