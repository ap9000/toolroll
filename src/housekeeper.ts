/**
 * The worker's housekeeping thread: each project's reconcile pass (recovery, close-out, worktree adoption, result
 * records, the live-log sweep, then landed work, tidy, checkout cleanup and slimming, retention and the storage sweep)
 * runs in one worker_thread with a database connection of its own, never on the worker's control loop. The control
 * loop (lease renewals, claims, lanes, the watchdog's "alive") only awaits a message; a pass that waits on SQLite's
 * write lock, walks a .git with hundreds of checkouts or a checkout's node_modules, or VACUUMs stops this thread, not
 * every project's builds.
 *
 * It shares nothing in memory with the lanes. Everything a pass decides is read from the database, as a one-shot
 * `toolroll reconcile` in another process reads it: claims, runs and leases by their rows; checkout use by the
 * occupancy reservation (worktree.ts reserveCheckout: a file and a store transaction, held by this process's pid for
 * either thread); the storage sweep by its claim cursor. What the pass needs from its loop comes in the message (the
 * project, the pass flags, the loop's identity for the storage sweep) and what the loop needs back is the answer (the
 * gate's verdict and lines, then the rest of the pass's outcome). A stopping loop says so, and the pass ends at its
 * next step exactly as it did on the loop (operate.ts AfterPartStopped).
 *
 * One thread per database per process, shared by every project loop and started by the first; passes of different
 * projects run concurrently on it, as they did on the loop.
 */
import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import { ownedCountsBuffer } from "./exec.js";
import { withoutLeadTokenEnv } from "./names.js";
import type { LandedBranchDeletion } from "./landed-cleanup.js";

/** What the thread says about a pass's gate (the part that must finish before any claim). */
type HousekeepingGate = { ok: true; lines: string[] } | { ok: false; lines: string[]; error: string | null; busy: boolean; signal?: NodeJS.Signals; stopped?: boolean };
/** What the thread says about the rest of the pass. */
type HousekeepingAfter = { ok: true } | { ok: false; stopped: boolean; busy: boolean; error: string };

/** One pass in flight: its gate, then the rest of it, and how its loop says it is stopping. */
type HousekeepingPass = { gate: Promise<HousekeepingGate>; after: Promise<HousekeepingAfter>; stop: () => void };

type HousekeepingRequest = { repo: string; loop: string; flags: [string, string | true][]; json: boolean };
export type HousekeeperSetup = { databaseFile: string; evidenceRoot: string; telegramTokenFile: string; service: boolean; engineActive?: boolean };
/** What the thread starts with: the setup and the control loop's owned-children counts (exec.ts ownedCountsBuffer). */
export type HousekeeperStart = HousekeeperSetup & { owned: SharedArrayBuffer };

/** Main thread → housekeeping thread. */
export type ToHousekeeper =
  | ({ type: "pass"; id: string } & HousekeepingRequest)
  | { type: "tick"; id: string; flags: [string, string | true][] }
  | { type: "stopping"; id: string }
  | { type: "stop-sweep"; loop: string }
  | { type: "engine-active"; active: boolean }
  | { type: "ping"; id: string }
  | { type: "branch-deleted"; id: string; result: BranchDeletionResult };
/** Housekeeping thread → main thread. */
export type FromHousekeeper = ({ type: "gate"; id: string } & HousekeepingGate) | ({ type: "after"; id: string } & HousekeepingAfter)
  | { type: "tick"; id: string; code: number; lines: string[] }
  | { type: "pong"; id: string }
  // A landed branch to delete: the control loop does the last looks and the deletion (landed-cleanup.ts deleteBranchHere).
  | { type: "delete-branch"; id: string; item: LandedBranchDeletion };
/** What the control loop answers a branch deletion with. */
export type BranchDeletionResult = { outcome: "removed" | "already gone" | "kept" | "waits"; why: string | null };
/** A housekeeping tick's outcome: its exit code and the envelope lines it wrote. */
type HousekeepingTick = { code: number; lines: string[] };

export type Housekeeper = {
  pass: (request: HousekeepingRequest) => HousekeepingPass;
  /** One housekeeping tick (operate.ts tickCommand --housekeeping-only) on the thread; `stop` as a pass's. */
  tick: (flags: [string, string | true][]) => { done: Promise<HousekeepingTick>; stop: () => void };
  /** The loop's storage sweep stops (its maintenance stopped), as storageSweepSupervisor(...).stop(owner) did. */
  stopSweep: (loop: string) => void;
  /** Let go; the last loop to let go ends the thread. */
  release: () => Promise<void>;
};

type Pending = { gate: (answer: HousekeepingGate) => void; after: (answer: HousekeepingAfter) => void; gated: boolean };
type Shared = { deleteBranch: ((item: LandedBranchDeletion) => Promise<BranchDeletionResult>) | null; worker: Worker | null; pending: Map<string, Pending>; ticks: Map<string, (answer: HousekeepingTick) => void>; pongs: Map<string, () => void>; members: number; setup: HousekeeperSetup; entry: URL | string | undefined };
const shared = new Map<string, Shared>();
const engineActiveByDb = new Map<string, boolean>();

/** Update live Rust engine checkpoint ownership for this database's housekeeping thread (live and future spawns). */
export function setHousekeeperEngineActive(databaseFile: string, active: boolean): void {
  engineActiveByDb.set(databaseFile, active);
  const state = shared.get(databaseFile);
  if (state === undefined) return;
  state.setup = { ...state.setup, engineActive: active };
  if (state.worker !== null) {
    try { state.worker.postMessage({ type: "engine-active", active } satisfies ToHousekeeper); } catch { /* ended */ }
  }
}

/** The thread's entry: the built sibling, or the TypeScript source through tsx (tests and source checkouts). */
function spawn(setup: HousekeeperSetup, entry: URL | string | undefined): Worker {
  // The control loop's builds' children, in shared memory: a run still tracked here is never closed out or proved
  // stopped from the thread (exec.ts readOwnedCounts).
  const workerData = { ...setup, owned: ownedCountsBuffer() } satisfies HousekeeperStart;
  if (entry !== undefined) return new Worker(entry, { workerData, env: withoutLeadTokenEnv(process.env) });
  return import.meta.url.endsWith(".ts")
    ? new Worker(`import('tsx/esm/api').then(tsx => { tsx.register(); return import(${JSON.stringify(new URL("./housekeeper-thread.ts", import.meta.url).href)}); });`, { workerData, env: withoutLeadTokenEnv(process.env), eval: true })
    : new Worker(new URL("./housekeeper-thread.js", import.meta.url), { workerData, env: withoutLeadTokenEnv(process.env) });
}

/** A thread that ended or failed answers every pass it held: its gate fails (retried by the loop's busy/failure path). */
function lost(state: Shared, why: string): void {
  state.worker = null;
  for (const [id, done] of state.pongs) { done(); state.pongs.delete(id); }
  for (const [id, done] of state.ticks) { done({ code: 1, lines: [JSON.stringify({ ok: false, error: why })] }); state.ticks.delete(id); }
  for (const [id, one] of state.pending) {
    if (!one.gated) one.gate({ ok: false, lines: [], error: why, busy: false });
    one.after({ ok: false, stopped: false, busy: false, error: why });
    state.pending.delete(id);
  }
}

function workerOf(state: Shared): Worker {
  if (state.worker !== null) return state.worker;
  const worker = spawn(state.setup, state.entry);
  state.worker = worker;
  worker.on("message", (message: FromHousekeeper) => {
    if (message.type === "pong") { state.pongs.get(message.id)?.(); state.pongs.delete(message.id); return; }
    if (message.type === "delete-branch") {
      const answer = (result: BranchDeletionResult): void => { try { worker.postMessage({ type: "branch-deleted", id: message.id, result } satisfies ToHousekeeper); } catch { /* ended */ } };
      if (state.deleteBranch === null) { answer({ outcome: "waits", why: "the worker can't delete branches now" }); return; }
      state.deleteBranch(message.item).then(answer, () => answer({ outcome: "waits", why: "the deletion failed" }));
      return;
    }
    if (message.type === "tick") { state.ticks.get(message.id)?.({ code: message.code, lines: message.lines }); state.ticks.delete(message.id); return; }
    const one = state.pending.get(message.id);
    if (one === undefined) return;
    if (message.type === "gate") {
      one.gated = true;
      const { type: _type, id: _id, ...answer } = message;
      one.gate(answer as HousekeepingGate);
      // A gate that failed ends its pass: there is no rest of it.
      if (!answer.ok) { one.after({ ok: false, stopped: false, busy: answer.busy, error: answer.error ?? "the gate failed" }); state.pending.delete(message.id); }
    } else {
      const { type: _type, id: _id, ...answer } = message;
      one.after(answer as HousekeepingAfter);
      state.pending.delete(message.id);
    }
  });
  worker.on("error", error => { if (state.worker === worker) lost(state, `the housekeeping thread failed (${error instanceof Error ? error.message : String(error)})`); });
  worker.on("exit", code => { if (state.worker === worker) lost(state, `the housekeeping thread ended (exit ${code})`); });
  return worker;
}

/** Join the process's housekeeping thread for `setup.databaseFile` (`entry`: a test's own thread program). */
export function joinHousekeeper(setup: HousekeeperSetup, entry?: URL | string,
  /** The control loop's own branch deletion (landed-cleanup.ts deleteBranchHere on its store), run for the thread. */
  deleteBranch?: (item: LandedBranchDeletion) => Promise<BranchDeletionResult>): Housekeeper {
  const key = setup.databaseFile;
  const effectiveSetup: HousekeeperSetup = engineActiveByDb.has(key)
    ? { ...setup, engineActive: engineActiveByDb.get(key)! }
    : setup;
  let state = shared.get(key);
  if (state === undefined) { state = { deleteBranch: deleteBranch ?? null, worker: null, pending: new Map(), ticks: new Map(), pongs: new Map(), members: 0, setup: effectiveSetup, entry }; shared.set(key, state); }
  else if (effectiveSetup.engineActive !== undefined && state.setup.engineActive !== effectiveSetup.engineActive) {
    state.setup = { ...state.setup, engineActive: effectiveSetup.engineActive };
    if (state.worker !== null) {
      try { state.worker.postMessage({ type: "engine-active", active: effectiveSetup.engineActive } satisfies ToHousekeeper); } catch { /* ended */ }
    }
  }
  const joined = state;
  if (joined.deleteBranch === null && deleteBranch !== undefined) joined.deleteBranch = deleteBranch;
  joined.members++;
  let released = false;
  const send = (message: ToHousekeeper): void => { try { workerOf(joined).postMessage(message); } catch { /* an ended thread answers its passes itself */ } };
  return {
    pass(request) {
      const id = randomUUID();
      let answerGate!: (answer: HousekeepingGate) => void, answerAfter!: (answer: HousekeepingAfter) => void;
      const gate = new Promise<HousekeepingGate>(done => { answerGate = done; });
      const after = new Promise<HousekeepingAfter>(done => { answerAfter = done; });
      joined.pending.set(id, { gate: answerGate, after: answerAfter, gated: false });
      send({ type: "pass", id, ...request });
      return { gate, after, stop: () => { if (joined.pending.has(id)) send({ type: "stopping", id }); } };
    },
    tick(flags) {
      const id = randomUUID();
      const done = new Promise<HousekeepingTick>(answer => joined.ticks.set(id, answer));
      send({ type: "tick", id, flags });
      return { done, stop: () => { if (joined.ticks.has(id)) send({ type: "stopping", id }); } };
    },
    stopSweep(loop) { if (joined.worker !== null) send({ type: "stop-sweep", loop }); },
    async release() {
      if (released) return;
      released = true;
      joined.members--;
      if (joined.members > 0) return;
      if (shared.get(key) === joined) shared.delete(key);
      const worker = joined.worker;
      if (worker === null) return;
      // Everything sent before (each loop's stop-sweep: the sweep's result and retry are saved in its stop) is handled
      // before the thread ends: messages are taken in order, so its answer to this one comes after them. Bounded.
      const id = randomUUID();
      await new Promise<void>(done => {
        const timer = setTimeout(done, RELEASE_DRAIN_MS);
        joined.pongs.set(id, () => { clearTimeout(timer); done(); });
        try { worker.postMessage({ type: "ping", id } satisfies ToHousekeeper); } catch { clearTimeout(timer); done(); }
      });
      lost(joined, "the housekeeping thread was stopped");
      await worker.terminate();
    },
  };
}

/** How long the last loop's release waits for the thread to take what was sent before it. */
const RELEASE_DRAIN_MS = 5_000;

/** Git may exit in the foreground process group before the control thread
 * handles the same signal. Let pending signal and worker messages run first. */
export async function cancelledGitRead(signal: NodeJS.Signals | undefined, shuttingDown: () => boolean): Promise<boolean> {
  if (signal !== "SIGINT" && signal !== "SIGTERM") return false;
  if (!shuttingDown()) await new Promise<void>(done => setImmediate(() => setImmediate(done)));
  return shuttingDown();
}
