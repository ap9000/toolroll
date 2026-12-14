import type { Store } from "../store.js";
import { connections } from "./native.js";
import { closePicker } from "./consent.js";
import { audit, causes, type Cause } from "./ledger.js";

type Lease = { launchId: string; grantId: string; uid: number; sessionId: string; state: "active" | "paused"; pausedReason: Cause | null };
// One console owns this mirror. A stale entry can never substitute for a persisted grant.
export const leases = new WeakMap<Store, Lease>();

// The console interrupts outstanding work synchronously, including a picker
// that has no grant yet. A later Resume must never revive an old callback.
export const pending = new WeakMap<Store, { launchId: string; cancelPicker?: () => void; interrupt: (cause: Cause) => void }>();

// A worker can open and answer a card without sharing the console's memory.
// Consume its durable pause before accepting any reply or starting another read.
export function syncDecisionPause(store: Store, launchId: string) {
  const held = leases.get(store);
  if (held?.launchId !== launchId || held.state !== "active") return;
  if (!store.handle.prepare(`SELECT 1 FROM computer_use_grant WHERE grant_id=? AND state='paused'
    AND reason='decision_open'`).get(held.grantId)) return;
  leases.set(store, { ...held, state: "paused", pausedReason: "decision_open" });
  const job = pending.get(store);
  if (job?.launchId === launchId) job.interrupt("decision_open");
  connections.get(store)?.app?.tell({ type: "pause", launchId, reason: "decision_open" });
}

/** Must be called inside the transaction that observes the cause. A pause retains the
 * credential. Expiring a shorter grant does not terminate the enclosing launch. */
export function transition(store: Store, launchId: string, cause: Cause, now: Date, grantOnly?: string): void {
  const state = causes[cause], db = store.handle;
  if (grantOnly === undefined && state !== "paused") {
    const changed = db.prepare("UPDATE computer_use_launch SET state=? WHERE launch_id=? AND state='active'").run(state, launchId);
    if (!changed.changes) return;
    audit(store, { v: "cu.v1", event: cause === "stopped" || cause === "stop_all" ? "stop" : "invalidation", launchId, outcome: state, cause }, now);
  }
  if (!grantOnly) closePicker(store, launchId, now);
  const current = pending.get(store);
  if (current?.launchId === launchId) current.interrupt(cause);
  const rows = db.prepare(`UPDATE computer_use_grant SET state=?,reason=? WHERE launch_id=? AND state IN ('active','paused')
    AND (? IS NULL OR grant_id=?) AND (state<>? OR reason IS NOT ?) RETURNING grant_id`)
    .all(state, cause, launchId, grantOnly ?? null, grantOnly ?? null, state, cause);
  for (const row of rows) {
    const grantId = String(row["grant_id"]);
    audit(store, { v: "cu.v1", event: state === "paused" ? "pause" : "invalidation", grantId, launchId, outcome: state, cause }, now);
    const app = connections.get(store)?.app;
    if (state === "paused" && cause !== "takeover") app?.tell({ type: "pause", launchId, reason: cause });
    if (state !== "paused" && cause !== "stopped") app?.tell({ type: "release", launchId });
    const lease = leases.get(store);
    if (lease?.grantId === grantId) {
      if (state === "paused" && cause !== "lease_lost") leases.set(store, { ...lease, state, pausedReason: cause });
      else leases.delete(store);
    }
  }
}

// Record even a card answered between two console sweeps. The picker has
// no grant yet, so it cannot suspend itself.
export function decisionOpened(store: Store, run: number, now: Date) {
  const row = store.handle.prepare(`SELECT l.launch_id FROM computer_use_launch l JOIN computer_use_grant g USING(launch_id)
    WHERE l.run_id=? AND l.state='active' AND g.kind='view' AND g.state='active'`).get(run);
  if (row) transition(store, String(row["launch_id"]), "decision_open", now);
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
