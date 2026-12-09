/**
 * Self-healing, item 3: a project loop that stopped for a typed transient reason is started again, through the same
 * authenticated lease door a fresh start uses, with a backoff of 1 s doubling to 30 s. Nothing here grants anything:
 * the relaunch re-acquires the project lease (waiting while another live owner holds it, never taking it), and that
 * takeover recovers whatever the stopped incarnation still held, exactly as after a crash.
 *
 * What is never relaunched: a credential or identity failure (the worker stops, as before), a failure that wasn't the
 * database being busy (corruption, a bug: the worker stops and its supervisor decides), a loop whose cleanup didn't
 * finish (its lanes may still run), and a project being removed (operate.ts keeps its own path for that).
 */
import { builderWish } from "./builder-restart.js";
import { updateAdmissionPaused } from "./update-gate.js";
import { drainOf } from "./runner.js";
import type { Store } from "./store.js";

/** How a project loop ended, as much as recovery needs (operate.ts WatchLoopResult). */
export type LoopEnd =
  | { ok: true }
  | { ok: false; reason: "watch-busy" | "lease-lost" | "reconciliation-failed" | "loop-failed" | "shutdown-failed"; lost?: string; busy?: boolean; cleanupIncomplete?: boolean };

/** Lease-lost causes that are about the lease, not about who this worker is. "unbound" and "missing" are left to the
 * admission check (a removed project is not admitted); a credential refusal is identity, and stops the worker. */
const LEASE_CAUSES_RELAUNCHED = new Set(["taken", "missing", "unbound", "paused"]);

/**
 * Whether an ended loop may be started again. `relaunching`: this loop was itself a relaunch, so a lease still held
 * by another live owner (`watch-busy` after its wait) means wait longer, never fail the worker; at the first start the
 * same answer stays the start's failure, as before.
 */
export function loopEndRecovery(end: LoopEnd, relaunching: boolean): "relaunch" | "fatal" | "done" {
  if (end.ok) return "done";
  if (end.cleanupIncomplete === true) return "fatal";
  switch (end.reason) {
    case "watch-busy": return relaunching ? "relaunch" : "fatal";
    case "lease-lost": return end.lost !== undefined && LEASE_CAUSES_RELAUNCHED.has(end.lost) ? "relaunch" : "fatal";
    case "reconciliation-failed":
    case "loop-failed": return end.busy === true ? "relaunch" : "fatal";
    case "shutdown-failed": return "fatal";
  }
}

/**
 * Whether a relaunch may go now, read fresh from the store: `go`; a wait while an app update holds admission
 * (`update`), this worker's own drain or stop is in effect (`drain`), or a person recorded that the builder should not
 * run (`stopped`): someone else's restart to make. `gone` once the project is no longer bound to this runner (removed);
 * `identity` once the runner is missing or retired.
 */
export type RelaunchAdmission = "go" | "update" | "drain" | "stopped" | "gone" | "identity";
export function relaunchAdmission(store: Store, runner: string, repo: string, now: Date): RelaunchAdmission {
  const found = store.getRunner(runner);
  if (found === null || found.runner.retiredAt !== null) return "identity";
  if (!found.runner.repos.includes(repo) && !(found.runner.deferredRepos ?? []).includes(repo)) return "gone";
  if (updateAdmissionPaused(store.raw())) return "update";
  if (drainOf(store, found.runner, now) !== null) return "drain";
  if (builderWish(store)?.desired === "stopped") return "stopped";
  return "go";
}

/** What a waiting relaunch waits for, in words ("still restarting: waiting for …"). */
export const RELAUNCH_WAIT_WORDS: Readonly<Record<"update" | "drain" | "stopped", string>> = {
  update: "the app update to finish",
  drain: "Toolroll's restart to finish",
  stopped: "the builder to be turned back on",
};

/** The wait before relaunch attempt `attempt` (0-based): `firstMs` doubling, never past 30 s. */
export const LOOP_RELAUNCH_MAX_MS = 30_000;
export function relaunchDelayMs(attempt: number, firstMs = 1_000): number {
  return Math.min(LOOP_RELAUNCH_MAX_MS, firstMs * 2 ** Math.min(Math.max(attempt, 0), 16));
}

/** A relaunched loop that stayed up this long starts its next backoff from the beginning again. */
export const LOOP_STABLE_MS = 60_000;
