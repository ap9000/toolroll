/**
 * When the automatic storage sweep starts, and what `toolroll storage` and Settings → Storage say
 * about it. A sweep is due a day after the last one (an hour after one that failed somewhere). Once
 * due, the long-lived Toolroll service looks at most every 15 minutes and starts it only while
 * nothing is running or waiting: no open run, no live claim and no task a worker could claim now.
 * Work held by an approval, a hold or a provider limit is not waiting to start, so it never defers
 * the sweep. 48 hours after the last automatic sweep (or installation creation if none has run yet)
 * it runs anyway.
 *
 * Owed the one-time clean-up of finished tasks' checkouts (checkout-cleanup.ts `finishedOnceOwed`),
 * the service starts the sweep at its first pass after a deploy, neither the daily cursor nor busy
 * work holding it back (at most once per service).
 *
 * All claiming, execution, saving, and retry cursor updates live in Rust (`toolroll-engine sweep idle`).
 */
import { finishedOnceOwed, onceFileFor } from "./checkout-cleanup.js";
import { diagnoseTaskDispatch, diagnosisIsDispatchable } from "./dispatch.js";
import { databaseFileOf, execEngineHousekeepingAsync } from "./engine-launch.js";
import { lastSweep, storageSweepOff, SWEEP_CURSOR, SWEEP_EVERY_MS, type SweepDeps, type SweepRecord } from "./storage-sweep.js";
import type { Store } from "./store.js";

/** How often the service looks again at a due sweep. */
export const SWEEP_CHECK_MS = 15 * 60_000;
/** After this long without an automatic sweep, it runs even while work is running or waiting. */
export const SWEEP_FORCE_MS = 48 * 3_600_000;
/** How long a claimed sweep without a saved result is shown as "sweeping now" (20 min + 5 s grace). */
const SWEEP_WINDOW_MS = 20 * 60_000 + 5_000;

export type SweepBusy = "run" | "claim" | "ready";

/** What keeps a due sweep waiting now, or null when nothing is running or waiting. */
export function sweepBusy(store: Store, now: Date): SweepBusy | null {
  const db = store.handle;
  if (db.prepare("SELECT 1 FROM run WHERE finished_at IS NULL LIMIT 1").get() !== undefined) return "run";
  if (db.prepare("SELECT 1 FROM claim WHERE released_at IS NULL AND expires_at > ? LIMIT 1").get(now.toISOString()) !== undefined) return "claim";
  // Ready means a worker could claim it now: the same answer the task page gives, not merely queued.
  if (store.listReady(now).some(ref => diagnosisIsDispatchable(diagnoseTaskDispatch(store, ref.externalId, now)))) return "ready";
  return null;
}

/** Whether a long-lived Toolroll service holds a current lease. Rows from earlier services don't count. */
export function sweepServiceRunning(store: Store, now: Date): boolean {
  return store.handle.prepare("SELECT 1 FROM watch_lease WHERE owner GLOB 'toolroll-service:*' AND expires_at > ? LIMIT 1").get(now.toISOString()) !== undefined;
}

type SweepState = "off" | "sweeping" | "no-service" | "owed" | "recent" | "retry" | "busy" | "forced" | "due";
export type SweepSchedule = {
  state: SweepState;
  /** The latest automatic sweep's recorded time, or null when there has been none. */
  lastAt: string | null;
  /** When the next sweep is due, or null when it is off or due now. */
  nextAt: string | null;
  busy: SweepBusy | null;
};

const dueAt = (store: Store): number => store.serviceCursor(SWEEP_CURSOR) + SWEEP_EVERY_MS;

/** Count from the last result, or the durable installation time before the first result. */
function forcedFrom(store: Store, last: SweepRecord | null): number | null {
  if (last !== null) return Date.parse(last.at);
  const installed = store.installationFact("installed-at");
  return installed === null ? null : Date.parse(installed);
}

/** The sweep's schedule from what is recorded now; reads only. */
export function sweepSchedule(store: Store, now: Date, env: NodeJS.ProcessEnv = process.env): SweepSchedule {
  const last = lastSweep(store, "automatic");
  const lastAt = last?.at ?? null;
  if (storageSweepOff(env)) return { state: "off", lastAt, nextAt: null, busy: null };
  const cursor = store.serviceCursor(SWEEP_CURSOR);
  // Results record completion time, which may be later than the claim. An older result cannot finish a new claim.
  if (cursor !== 0 && now.getTime() - cursor < SWEEP_WINDOW_MS && now.getTime() >= cursor && (lastAt === null || Date.parse(lastAt) < cursor)) {
    return { state: "sweeping", lastAt, nextAt: null, busy: null };
  }
  const due = dueAt(store);
  const nextAt = cursor === 0 || due <= now.getTime() ? null : new Date(due).toISOString();
  if (!sweepServiceRunning(store, now)) return { state: "no-service", lastAt, nextAt, busy: null };
  if (finishedOnceOwed(store)) return { state: "owed", lastAt, nextAt: null, busy: null };
  if (nextAt !== null) {
    // Completion can follow the claim: elapsed sweep time alone does not mean a retry.
    const retry = last !== null && Date.parse(last.at) >= cursor && last.parts.some(one => one.failed > 0 || one.more === true || one.problem !== undefined);
    return { state: retry ? "retry" : "recent", lastAt, nextAt, busy: null };
  }
  const from = forcedFrom(store, last);
  if (from !== null && now.getTime() - from >= SWEEP_FORCE_MS) return { state: "forced", lastAt, nextAt: null, busy: null };
  const busy = sweepBusy(store, now);
  return { state: busy === null ? "due" : "busy", lastAt, nextAt: null, busy };
}

const BUSY_WORDS: Record<SweepBusy, string> = { run: "work is running", claim: "a worker is starting a task", ready: "a task is ready to start" };

/** Why the sweep is waiting or when it is next due, after "Automatic sweep: ". `when` formats a time for the reader. */
export function sweepScheduleWords(schedule: SweepSchedule, when: (at: string) => string): string {
  switch (schedule.state) {
    case "off": return "off.";
    case "sweeping": return "sweeping now.";
    case "no-service": return "waiting: no Toolroll service running.";
    case "owed": return "due now for the one-time clean-up of finished task folders.";
    case "recent": return `swept recently, next due ${when(schedule.nextAt!)}.`;
    case "retry": return `retry due ${when(schedule.nextAt!)}.`;
    case "busy": return `due, waiting: ${BUSY_WORDS[schedule.busy!]}.`;
    case "forced": return "over 48 hours since the last sweep; it runs at the next check even if work is running.";
    case "due": return "due; it starts within 15 minutes while nothing is running.";
  }
}

// Per-service-owner throttle so a due sweep is looked at no more than every 15 minutes.
const looked = new WeakMap<object, number>();
// Service owners that already started a sweep for the owed one-time clean-up: at most once per service.
const startedOwed = new WeakSet<object>();
// Prevent overlapping sweeps from the same service owner.
const inFlight = new WeakSet<object>();
// Active abort controller per owner so service shutdown stops any fallback background sweep child.
const activeControllers = new WeakMap<object, AbortController>();

function startIdleSweepFlight(store: Store, deps: SweepDeps, now: () => Date): Promise<SweepRecord | null> | null {
  if (deps.owner === undefined || storageSweepOff() || inFlight.has(deps.owner)) return null;
  const owner = deps.owner;
  const at = now();
  const onceFile = onceFileFor(deps.databaseFile);
  const owedNow = deps.pool !== null && !startedOwed.has(owner) && finishedOnceOwed(store, onceFile);
  if (!owedNow && at.getTime() < dueAt(store)) return null;
  const seen = looked.get(owner);
  if (!owedNow && seen !== undefined && at.getTime() - seen < SWEEP_CHECK_MS && at.getTime() >= seen) return null;
  looked.set(owner, at.getTime());
  const readyBusy = !owedNow && sweepBusy(store, at) === "ready";
  const ac = new AbortController();
  inFlight.add(owner);
  activeControllers.set(owner, ac);
  const dbPath = deps.databaseFile || databaseFileOf(store.handle);
  const payload = {
    poolRoot: deps.pool?.root ?? null,
    tempRoots: [...deps.tempRoots],
    actor: deps.actor ?? "worker",
    now: at.toISOString(),
    startedOwed: startedOwed.has(owner),
    readyBusy,
    ...(deps.home !== undefined ? { home: deps.home } : {}),
    ...(deps.pathEnv !== undefined ? { pathEnv: deps.pathEnv } : {}),
    ...(deps.graceMs !== undefined ? { graceMs: deps.graceMs } : {}),
  };
  return execEngineHousekeepingAsync<SweepRecord | null>(
    "sweep",
    "idle",
    payload,
    { dbPath, timeoutMs: 20 * 60_000, signal: ac.signal },
  ).then(
    record => {
      if (record !== null && owedNow) startedOwed.add(owner);
      return record;
    },
  ).finally(() => {
    inFlight.delete(owner);
    if (activeControllers.get(owner) === ac) activeControllers.delete(owner);
  });
}

/**
 * Non-blocking service launch for fallback reconciliation: checks throttle/due state synchronously,
 * kicks off `toolroll-engine sweep idle` in the background, and returns immediately without holding
 * the reconcile pass open for the sweep's 20-minute ceiling.
 */
export function launchIdleStorageSweep(store: Store, deps: SweepDeps, now: () => Date): boolean {
  const flight = startIdleSweepFlight(store, deps, now);
  if (flight === null) return false;
  void flight.catch(() => { /* background sweep errors are retried on the next due check */ });
  return true;
}

/** Stop any background fallback storage sweep launched for `owner`. */
export function stopIdleStorageSweep(owner: object): void {
  const ac = activeControllers.get(owner);
  if (ac !== undefined) {
    activeControllers.delete(owner);
    ac.abort();
  }
}

/**
 * The service's claim and launch, delegated to the single Rust sweep implementation
 * (`toolroll-engine sweep idle`), awaiting completion (for tests and direct callers).
 * A one-shot caller has no `owner` and never claims.
 */
export async function idleStorageSweep(store: Store, deps: SweepDeps, now: () => Date): Promise<SweepRecord | null> {
  const flight = startIdleSweepFlight(store, deps, now);
  if (flight === null) return null;
  return await flight;
}
