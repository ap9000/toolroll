/**
 * Off-loop TS Dispatch, Review Beat, Reconcile & ACP Check Worker (Slices 1–3).
 *
 * Runs dedicated `worker_thread`s per worker process (one for dispatch, one for review beats/reconcile) so:
 * 1. Full single-task dispatch policy (`tickCommand --task-ref <n>`) runs completely off the worker
 *    control loop (fixing `launch` event-loop freezes while preserving 100% of live policy: fallback
 *    selection, attestation, policy, budget, release-check quiet, mode rail, claim, worktree, spawn).
 * 2. Landed-branch deletion runs natively in Rust (`toolroll-engine` `/v1/housekeeping/landed/delete-branch`,
 *    serialized with claims via Rust `Scheduler` landing holds, OS `CheckoutLock`, and durable
 *    `housekeeping_cursor('landing_hold:<task_ref>')`).
 * 3. `reviewBeat` (`expireOverdueDecisions`, `reviewSlots.start`, `syncAssignmentHandoffs`,
 *    `finishGreenResults`) and reconcile/housekeeping RPC calls run off the worker control loop on
 *    the review lane, so neither blocks the worker loop or queues dispatches behind them;
 *    `acp-checks` (they claim) run on the dispatch thread.
 * 4. Shares `ownedCountsBuffer()` and `liveProvidersBuffer()` so `endAfterExitProof` sees every
 *    provider child spawned inside this thread accurately, and `hardStop()` terminates them all.
 */
import { randomUUID } from "node:crypto";
import { MessageChannel, Worker, type MessagePort } from "node:worker_threads";
import { liveProvidersBuffer, ownedCountsBuffer } from "./exec.js";
import { branchTasks, type BranchDeletionResult, type LandedBranchDeletion } from "./landed-cleanup.js";
import { withoutLeadTokenEnv } from "./names.js";
import { bridgeEngineToPort, type EngineChannel } from "./engine-launch.js";
import type { Store } from "./store.js";

export type DispatchWorkerSetup = {
  databaseFile: string;
  evidenceRoot: string;
  telegramTokenFile: string;
  engineActive: boolean;
  engine?: EngineChannel;
};

export type DispatchWorkerStart = Omit<DispatchWorkerSetup, "engine"> & {
  owned: SharedArrayBuffer;
  liveProviders: SharedArrayBuffer;
  /** Slot 0 = global stop-all flag (0/1); slots 1..1023 = live per-dispatch pause flag (0/1). */
  admissionState: SharedArrayBuffer;
  /** Bridged `EngineChannel` port sharing the parent worker's `OwnEngine` socketpair FD. */
  enginePort?: MessagePort;
};

type ReconcileGateResult = { ok: true; lines: string[] } | { ok: false; lines: string[]; error: string | null; busy: boolean };
type ReconcileAfterResult = { ok: true } | { ok: false; stopped: boolean; busy: boolean; error: string };

export type ToDispatchWorker =
  | { type: "dispatch"; id: string; taskRef: number; repo: string; flags: [string, string | true][]; pauseSlot: number }
  | { type: "review-beat"; id: string; runner: string; token: string; repos: string[]; watchIncarnation: string }
  | { type: "drain-reviews"; id: string; repos?: string[]; stop?: boolean }
  | { type: "acp-checks"; id: string; flags: [string, string | true][] }
  | { type: "reconcile-pass"; id: string; repo: string; flags: [string, string | true][]; json: boolean; service: boolean; tempRoots?: readonly string[] }
  | { type: "housekeeping-tick"; id: string; flags: [string, string | true][] }
  | { type: "stopping"; id: string }
  | { type: "stop-all" }
  | { type: "hard-stop" };

export type FromDispatchWorker =
  | { type: "dispatched"; id: string; code: number; lines: string[] }
  | { type: "review-done"; id: string; finished: string[]; logs: string[]; error?: string; busy?: boolean }
  | { type: "reviews-drained"; id: string }
  | { type: "acp-done"; id: string; code: number; lines: string[] }
  | ({ type: "reconcile-gate"; id: string } & ReconcileGateResult)
  | ({ type: "reconcile-after"; id: string } & ReconcileAfterResult)
  | { type: "housekeeping-tick-done"; id: string; code: number; lines: string[] }
  | { type: "log"; line: string };

export type DispatchCandidate = {
  taskRef: number;
  taskId: string;
  repo: string;
  dispatchRole: string;
  providerKey: string;
  authKey: string;
};

type PopResponse = {
  candidate: DispatchCandidate | null;
  nextWakeMs: number;
  admissionOpen: boolean;
  updatePaused: boolean;
};

export type DispatchWorkerHandle = {
  dispatch: (req: { taskRef: number; repo: string; flags: [string, string | true][] }) => {
    done: Promise<{ code: number; lines: string[] }>;
    stop: () => void;
    setPaused: (paused: boolean) => void;
  };
  reviewBeat: (req: { runner: string; token: string; repos: string[]; watchIncarnation: string }) => Promise<{
    finished: string[];
    logs: string[];
    error?: string;
    busy?: boolean;
  }>;
  drainReviews: (repos?: readonly string[], stop?: boolean) => Promise<void>;
  acpChecks: (flags: [string, string | true][]) => Promise<{ code: number; lines: string[] }>;
  reconcilePass: (req: { repo: string; flags: [string, string | true][]; json: boolean; service: boolean; tempRoots?: readonly string[] }) => {
    gate: Promise<ReconcileGateResult>;
    after: Promise<ReconcileAfterResult>;
    stop: () => void;
  };
  housekeepingTick: (flags: [string, string | true][]) => {
    done: Promise<{ code: number; lines: string[] }>;
    stop: () => void;
  };
  stopAll: () => void;
  hardStop: () => void;
  close: () => Promise<void>;
};

const ADMISSION_SLOTS = 1024;

export function startDispatchWorker(
  setup: DispatchWorkerSetup,
  onLog?: (line: string) => void,
): DispatchWorkerHandle {
  const admissionState = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * ADMISSION_SLOTS);
  const admissionView = new Int32Array(admissionState);
  const freePauseSlots: number[] = [];
  for (let i = ADMISSION_SLOTS - 1; i >= 1; i--) freePauseSlots.push(i);

  const { engine: parentEngine, ...cloneableSetup } = setup;
  const baseWorkerData = {
    ...cloneableSetup,
    owned: ownedCountsBuffer(),
    liveProviders: liveProvidersBuffer(),
    admissionState,
  } satisfies DispatchWorkerStart;

  const dispatches = new Map<string, (res: { code: number; lines: string[] }) => void>();
  const reviews = new Map<string, (res: { finished: string[]; logs: string[]; error?: string; busy?: boolean }) => void>();
  const reviewDrains = new Map<string, () => void>();
  const acps = new Map<string, (res: { code: number; lines: string[] }) => void>();
  const reconciles = new Map<string, { gate: (res: ReconcileGateResult) => void; after: (res: ReconcileAfterResult) => void; gated: boolean }>();
  const hkTicks = new Map<string, (res: { code: number; lines: string[] }) => void>();

  // Two threads of the same module: `dispatch` takes claims and ACP checks; `review` runs review beats and
  // thin TS reconcile/housekeeping coordination (delegating heavy DB/git/backup/sweep work to Rust), so long
  // housekeeping or review passes never queue a dispatch behind them and never block the worker control loop.
  type Lane = "dispatch" | "review";
  const workers: Record<Lane, Worker | null> = { dispatch: null, review: null };
  const engineBridges: Record<Lane, (() => void) | null> = { dispatch: null, review: null };
  let closing = false;
  let closed = false;

  const closeBridge = (lane: Lane): void => {
    const close = engineBridges[lane];
    engineBridges[lane] = null;
    close?.();
  };

  const failPending = (why: string, lane: Lane | null = null): void => {
    if (lane !== "review") {
      for (const [id, done] of dispatches) { done({ code: 1, lines: [JSON.stringify({ ok: false, error: why })] }); dispatches.delete(id); }
      for (const [id, done] of acps) { done({ code: 1, lines: [JSON.stringify({ ok: false, error: why })] }); acps.delete(id); }
    }
    if (lane !== "dispatch") {
      for (const [id, done] of reviews) { done({ finished: [], logs: [], error: why, busy: false }); reviews.delete(id); }
      for (const [id, done] of reviewDrains) { done(); reviewDrains.delete(id); }
      for (const [id, one] of reconciles) {
        if (!one.gated) one.gate({ ok: false, lines: [], error: why, busy: false });
        one.after({ ok: false, stopped: false, busy: false, error: why });
        reconciles.delete(id);
      }
      for (const [id, done] of hkTicks) { done({ code: 1, lines: [JSON.stringify({ ok: false, error: why })] }); hkTicks.delete(id); }
    }
  };

  const ensureWorker = (lane: Lane): Worker => {
    const existing = workers[lane];
    if (existing !== null) return existing;
    closeBridge(lane);
    let workerData: DispatchWorkerStart = baseWorkerData;
    const transferList: MessagePort[] = [];
    if (parentEngine !== undefined) {
      const { port1, port2 } = new MessageChannel();
      engineBridges[lane] = bridgeEngineToPort(parentEngine, port1);
      workerData = { ...baseWorkerData, enginePort: port2 };
      transferList.push(port2);
    }
    const spawned = import.meta.url.endsWith(".ts")
      ? new Worker(
          `import('tsx/esm/api').then(tsx => { tsx.register(); return import(${JSON.stringify(new URL("./dispatch-worker-thread.ts", import.meta.url).href)}); });`,
          { workerData, transferList, env: withoutLeadTokenEnv(process.env), eval: true },
        )
      : new Worker(new URL("./dispatch-worker-thread.js", import.meta.url), {
          workerData,
          transferList,
          env: withoutLeadTokenEnv(process.env),
        });
    workers[lane] = spawned;
    spawned.on("message", (msg: FromDispatchWorker) => {
      if (msg.type === "log") { onLog?.(msg.line); return; }
      if (msg.type === "dispatched") { dispatches.get(msg.id)?.({ code: msg.code, lines: msg.lines }); dispatches.delete(msg.id); return; }
      if (msg.type === "review-done") {
        reviews.get(msg.id)?.({
          finished: msg.finished,
          logs: msg.logs,
          ...(msg.error === undefined ? {} : { error: msg.error }),
          ...(msg.busy === undefined ? {} : { busy: msg.busy }),
        });
        reviews.delete(msg.id);
        return;
      }
      if (msg.type === "reviews-drained") { reviewDrains.get(msg.id)?.(); reviewDrains.delete(msg.id); return; }
      if (msg.type === "acp-done") { acps.get(msg.id)?.({ code: msg.code, lines: msg.lines }); acps.delete(msg.id); return; }
      if (msg.type === "housekeeping-tick-done") { hkTicks.get(msg.id)?.({ code: msg.code, lines: msg.lines }); hkTicks.delete(msg.id); return; }
      if (msg.type === "reconcile-gate") {
        const one = reconciles.get(msg.id);
        if (one === undefined) return;
        one.gated = true;
        const { type: _t, id: _i, ...answer } = msg;
        one.gate(answer as ReconcileGateResult);
        if (!answer.ok) {
          one.after({ ok: false, stopped: false, busy: answer.busy, error: answer.error ?? "the gate failed" });
          reconciles.delete(msg.id);
        }
        return;
      }
      if (msg.type === "reconcile-after") {
        const one = reconciles.get(msg.id);
        if (one === undefined) return;
        const { type: _t, id: _i, ...answer } = msg;
        one.after(answer as ReconcileAfterResult);
        reconciles.delete(msg.id);
      }
    });
    spawned.on("error", err => {
      if (workers[lane] === spawned) {
        workers[lane] = null;
        closeBridge(lane);
        failPending(`${lane} thread error: ${err instanceof Error ? err.message : String(err)}`, lane);
      }
    });
    spawned.on("exit", code => {
      if (workers[lane] === spawned) {
        workers[lane] = null;
        closeBridge(lane);
        if (!closed) failPending(`${lane} thread exited (${code})`, lane);
        else if (lane === "review") {
          for (const [id, done] of reviewDrains) { done(); reviewDrains.delete(id); }
        }
      }
    });
    return spawned;
  };

  const send = (msg: ToDispatchWorker, lane: Lane = "dispatch"): void => {
    if (closed) return;
    try { ensureWorker(lane).postMessage(msg); } catch { /* ended */ }
  };
  const everyThread = (msg: ToDispatchWorker): void => {
    for (const one of Object.values(workers)) {
      if (one !== null) try { one.postMessage(msg); } catch { /* gone */ }
    }
  };
  const drainReviewsOnThread = (repos?: readonly string[], stop = false): Promise<void> => {
    const revWorker = workers.review;
    if (closed || revWorker === null) return Promise.resolve();
    const id = randomUUID();
    return new Promise<void>(resolve => {
      reviewDrains.set(id, resolve);
      try {
        revWorker.postMessage({
          type: "drain-reviews",
          id,
          ...(repos === undefined ? {} : { repos: [...repos] }),
          ...(stop ? { stop: true } : {}),
        } satisfies ToDispatchWorker);
      } catch {
        reviewDrains.delete(id);
        resolve();
      }
    });
  };

  return {
    dispatch(req) {
      const id = randomUUID();
      if (closing || closed) return { done: Promise.resolve({ code: 1, lines: [] }), stop: () => {}, setPaused: () => {} };
      const pauseSlot = freePauseSlots.pop() ?? 0;
      if (pauseSlot > 0) Atomics.store(admissionView, pauseSlot, 0);
      let stoppedLocally = false;
      const done = new Promise<{ code: number; lines: string[] }>(resolve => {
        dispatches.set(id, res => {
          if (pauseSlot > 0) {
            Atomics.store(admissionView, pauseSlot, 0);
            freePauseSlots.push(pauseSlot);
          }
          resolve(res);
        });
        send({ type: "dispatch", id, taskRef: req.taskRef, repo: req.repo, flags: req.flags, pauseSlot });
      });
      return {
        done,
        stop: () => {
          stoppedLocally = true;
          if (pauseSlot > 0) Atomics.store(admissionView, pauseSlot, 1);
          send({ type: "stopping", id });
        },
        setPaused: paused => {
          if (pauseSlot > 0) Atomics.store(admissionView, pauseSlot, stoppedLocally || paused ? 1 : 0);
        },
      };
    },
    reviewBeat(req) {
      const id = randomUUID();
      if (closing || closed) return Promise.resolve({ finished: [], logs: [] });
      return new Promise(resolve => {
        reviews.set(id, resolve);
        send({ type: "review-beat", id, ...req }, "review");
      });
    },
    drainReviews(repos, stop) {
      return drainReviewsOnThread(repos, stop === true);
    },
    acpChecks(flags) {
      const id = randomUUID();
      if (closing || closed) return Promise.resolve({ code: 0, lines: [] });
      return new Promise(resolve => {
        acps.set(id, resolve);
        send({ type: "acp-checks", id, flags });
      });
    },
    reconcilePass(req) {
      const id = randomUUID();
      if (closing || closed) {
        return {
          gate: Promise.resolve({ ok: false, lines: [], error: "dispatch worker closed", busy: false }),
          after: Promise.resolve({ ok: false, stopped: true, busy: false, error: "dispatch worker closed" }),
          stop: () => {},
        };
      }
      let resolveGate!: (res: ReconcileGateResult) => void;
      let resolveAfter!: (res: ReconcileAfterResult) => void;
      const gate = new Promise<ReconcileGateResult>(r => { resolveGate = r; });
      const after = new Promise<ReconcileAfterResult>(r => { resolveAfter = r; });
      reconciles.set(id, { gate: resolveGate, after: resolveAfter, gated: false });
      send({ type: "reconcile-pass", id, ...req }, "review");
      return {
        gate,
        after,
        stop: () => { if (reconciles.has(id)) send({ type: "stopping", id }, "review"); },
      };
    },
    housekeepingTick(flags) {
      const id = randomUUID();
      if (closing || closed) return { done: Promise.resolve({ code: 0, lines: [] }), stop: () => {} };
      const done = new Promise<{ code: number; lines: string[] }>(resolve => {
        hkTicks.set(id, resolve);
        send({ type: "housekeeping-tick", id, flags }, "review");
      });
      return {
        done,
        stop: () => { if (hkTicks.has(id)) send({ type: "stopping", id }, "review"); },
      };
    },
    stopAll() {
      Atomics.store(admissionView, 0, 1);
      everyThread({ type: "stop-all" });
    },
    hardStop() {
      Atomics.store(admissionView, 0, 1);
      everyThread({ type: "hard-stop" });
    },
    async close() {
      if (closed) return;
      closing = true;
      Atomics.store(admissionView, 0, 1);
      // Wait for any admitted reviews on the review thread to settle or hand off before terminating it (Codex HIGH e).
      if (workers.review !== null) {
        await drainReviewsOnThread(undefined, true);
      }
      closed = true;
      failPending("dispatch worker stopped");
      closeBridge("dispatch");
      closeBridge("review");
      const running = Object.values(workers).filter((one): one is Worker => one !== null);
      workers.dispatch = null;
      workers.review = null;
      await Promise.all(running.map(one => one.terminate().catch(() => 0)));
    },
  };
}

export type RepoDispatchHooks = {
  repo: string;
  canonicalRepo: string;
  canAdmit: () => boolean;
  getFlags: () => [string, string | true][];
  onBuilt: (taskId: string) => void;
  onBroke: (lines: string[]) => void;
  /** Optional in-process dispatcher when test seams prevent using a worker_thread. */
  inProcessDispatch?: (taskRef: number, flags: [string, string | true][]) => Promise<{ code: number; lines: string[] }>;
};

function parseDispatchedOutcome(lines: readonly string[], exitCode: number): { outcome: "completed" | "skipped" | "failed"; reason?: string } {
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i]?.trim();
    if (!raw || !raw.startsWith("{")) continue;
    try {
      const env = JSON.parse(raw) as { dispatched?: { outcome?: string; reason?: string }[]; error?: string };
      if (Array.isArray(env.dispatched) && env.dispatched.length > 0) {
        const first = env.dispatched[0]!;
        if (first.outcome === "skipped") return { outcome: "skipped", ...(first.reason === undefined ? {} : { reason: first.reason }) };
        if (first.outcome === "failed") return { outcome: "failed", ...(first.reason === undefined ? {} : { reason: first.reason }) };
        return { outcome: "completed" };
      }
    } catch { /* ignore non-JSON progress lines */ }
  }
  return exitCode === 0 ? { outcome: "skipped", reason: "empty" } : { outcome: "failed", reason: "exit" };
}

/**
 * Coordinates Rust `toolroll-engine` scheduling (`POST /v1/dispatch/{pop,report,poke}`,
 * `POST /v1/landing-holds/{acquire,release}`, pushed `dispatch.ready` events) with the single
 * off-loop TS `DispatchWorker` (or in-process seams in unit tests) across all repos of one worker.
 */
export class DispatchCoordinator {
  private readonly runner: string;
  private readonly engine: EngineChannel;
  private readonly store: Store;
  private readonly worker: DispatchWorkerHandle | null;
  private readonly repos = new Map<string, RepoDispatchHooks>();
  private readonly canonicalToKey = new Map<string, string>();
  private readonly inFlight = new Set<Promise<void>>();
  private readonly inFlightByRepo = new Map<string, Set<Promise<void>>>();
  private readonly activeDispatches = new Set<{ repo: string; setPaused: (paused: boolean) => void; stop: () => void }>();
  private admissionSyncTimer: ReturnType<typeof setInterval> | null = null;
  private unsubEvent: (() => void) | null = null;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private pumping = false;
  private pumpAgain = false;
  private stopped = false;

  constructor(args: {
    runner: string;
    engine: EngineChannel;
    store: Store;
    worker: DispatchWorkerHandle | null;
  }) {
    this.runner = args.runner;
    this.engine = args.engine;
    this.store = args.store;
    this.worker = args.worker;
    this.unsubEvent = this.engine.onEvent(ev => {
      if (ev.event === "dispatch.ready") this.poke();
    });
  }

  registerRepo(hooks: RepoDispatchHooks): () => void {
    this.repos.set(hooks.repo, hooks);
    this.canonicalToKey.set(hooks.canonicalRepo, hooks.repo);
    this.syncAdmission(hooks.repo);
    this.poke();
    return () => {
      if (this.repos.get(hooks.repo) === hooks) this.repos.delete(hooks.repo);
      if (this.canonicalToKey.get(hooks.canonicalRepo) === hooks.repo) this.canonicalToKey.delete(hooks.canonicalRepo);
      this.syncAdmission(hooks.repo);
    };
  }

  /** Mirror the coordinator's live `canAdmit()` (custody + reconciliation + stop/pause) into every active
   * off-loop dispatch immediately via shared atomic memory (Codex HIGH a). */
  syncAdmission(repo?: string): void {
    for (const active of this.activeDispatches) {
      if (repo !== undefined && active.repo !== repo) continue;
      const hooks = this.resolveHooks(active.repo);
      const paused = this.stopped || hooks === undefined || !hooks.canAdmit();
      active.setPaused(paused);
    }
  }

  private ensureAdmissionSync(): void {
    if (this.admissionSyncTimer !== null || this.activeDispatches.size === 0) return;
    this.admissionSyncTimer = setInterval(() => {
      if (this.activeDispatches.size === 0) {
        if (this.admissionSyncTimer !== null) { clearInterval(this.admissionSyncTimer); this.admissionSyncTimer = null; }
        return;
      }
      this.syncAdmission();
    }, 25);
    this.admissionSyncTimer.unref?.();
  }

  /** Trigger an immediate pop pass against the Rust engine (coalesced). */
  poke(): void {
    if (this.stopped) return;
    if (this.wakeTimer !== null) { clearTimeout(this.wakeTimer); this.wakeTimer = null; }
    if (this.pumping) { this.pumpAgain = true; return; }
    void this.pump();
  }

  /** Ask Rust to drain `engine_dirty` right now and then pump. */
  async syncAndPoke(): Promise<void> {
    if (this.stopped) return;
    try { await this.engine.request("POST", "/v1/dispatch/poke", {}, 5_000); } catch { /* pop retries */ }
    this.poke();
  }

  /**
   * Delete a landed branch serialized with claims via Rust's `/v1/housekeeping/landed/delete-branch`
   * (or when a test supplies `fallbackDelete`, holding Rust's `/v1/landing-holds/{acquire,release}`).
   */
  async deleteBranch(item: LandedBranchDeletion, fallbackDelete?: (item: LandedBranchDeletion) => Promise<BranchDeletionResult>): Promise<BranchDeletionResult> {
    if (fallbackDelete === undefined) {
      try {
        const res = await this.engine.request<BranchDeletionResult>(
          "POST",
          "/v1/housekeeping/landed/delete-branch",
          { item, now: new Date().toISOString() },
          60_000,
        );
        if (res.status === 200) return res.body;
        return { outcome: "waits", why: `engine delete-branch failed (${res.status})` };
      } catch {
        return { outcome: "waits", why: "engine delete-branch failed" };
      }
    }
    let taskRefs: number[] = [];
    try { taskRefs = branchTasks(this.store, item); } catch { taskRefs = []; }
    let acquired = false;
    if (taskRefs.length > 0) {
      try {
        const res = await this.engine.request("POST", "/v1/landing-holds/acquire", { taskRefs }, 5_000);
        acquired = res.status === 200;
      } catch {
        return { outcome: "waits", why: "engine landing hold could not be acquired" };
      }
      if (!acquired) return { outcome: "waits", why: "engine landing hold refused" };
    }
    try {
      return await fallbackDelete(item);
    } finally {
      if (acquired && taskRefs.length > 0) {
        try { await this.engine.request("POST", "/v1/landing-holds/release", { taskRefs }, 5_000); } catch { /* cleared on disconnect */ }
      }
    }
  }

  stopAdmission(): void {
    this.stopped = true;
    if (this.wakeTimer !== null) { clearTimeout(this.wakeTimer); this.wakeTimer = null; }
    this.syncAdmission();
    this.worker?.stopAll();
    for (const active of this.activeDispatches) active.stop();
  }

  hardStop(): void {
    this.worker?.hardStop();
  }

  async waitForInFlight(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  async waitForRepo(repo: string): Promise<void> {
    for (;;) {
      const set = this.inFlightByRepo.get(repo);
      if (set === undefined || set.size === 0) return;
      await Promise.allSettled([...set]);
    }
  }

  async close(): Promise<void> {
    this.stopAdmission();
    if (this.admissionSyncTimer !== null) { clearInterval(this.admissionSyncTimer); this.admissionSyncTimer = null; }
    this.unsubEvent?.();
    this.unsubEvent = null;
    await this.waitForInFlight();
  }

  private scheduleWake(ms: number): void {
    if (this.stopped) return;
    if (this.wakeTimer !== null) clearTimeout(this.wakeTimer);
    const delay = Math.max(100, Math.min(5_000, Math.floor(ms)));
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      this.poke();
    }, delay);
    this.wakeTimer.unref?.();
  }

  private resolveHooks(repo: string): RepoDispatchHooks | undefined {
    const direct = this.repos.get(repo);
    if (direct !== undefined) return direct;
    const mapped = this.canonicalToKey.get(repo);
    return mapped === undefined ? undefined : this.repos.get(mapped);
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.stopped) return;
    this.pumping = true;
    try {
      do {
        this.pumpAgain = false;
        let nextWakeMs = 5_000;
        for (let burst = 0; burst < 64 && !this.stopped; burst++) {
          const admittedRepos: string[] = [];
          const seen = new Set<string>();
          for (const hooks of this.repos.values()) {
            if (!hooks.canAdmit()) continue;
            if (!seen.has(hooks.canonicalRepo)) { seen.add(hooks.canonicalRepo); admittedRepos.push(hooks.canonicalRepo); }
            if (!seen.has(hooks.repo)) { seen.add(hooks.repo); admittedRepos.push(hooks.repo); }
          }
          if (admittedRepos.length === 0) {
            nextWakeMs = 500;
            break;
          }
          let res: { status: number; body: PopResponse };
          try {
            res = await this.engine.request<PopResponse>("POST", "/v1/dispatch/pop", {
              runner: this.runner,
              repos: admittedRepos,
            }, 10_000);
          } catch {
            nextWakeMs = 1_000;
            break;
          }
          if (res.status !== 200 || res.body === null || typeof res.body !== "object") {
            nextWakeMs = 1_000;
            break;
          }
          nextWakeMs = typeof res.body.nextWakeMs === "number" ? res.body.nextWakeMs : 2_000;
          const cand = res.body.candidate;
          if (cand === null || cand === undefined) break;
          this.launchCandidate(cand);
        }
        if (!this.pumpAgain && !this.stopped) this.scheduleWake(nextWakeMs);
      } while (this.pumpAgain && !this.stopped);
    } finally {
      this.pumping = false;
    }
  }

  private launchCandidate(cand: DispatchCandidate): void {
    const hooks = this.resolveHooks(cand.repo);
    if (hooks === undefined || !hooks.canAdmit()) {
      void this.engine.request("POST", "/v1/dispatch/report", {
        runner: this.runner,
        taskRef: cand.taskRef,
        outcome: "skipped",
        reason: "paused",
        retryAfterMs: 1_000,
      }, 5_000).catch(() => {});
      return;
    }
    const flags = hooks.getFlags();
    const runPromise = (async () => {
      let result: { code: number; lines: string[] };
      let activeEntry: { repo: string; setPaused: (paused: boolean) => void; stop: () => void } | null = null;
      try {
        if (this.worker !== null) {
          const handle = this.worker.dispatch({ taskRef: cand.taskRef, repo: hooks.repo, flags });
          activeEntry = { repo: hooks.repo, setPaused: handle.setPaused, stop: handle.stop };
          this.activeDispatches.add(activeEntry);
          this.ensureAdmissionSync();
          handle.setPaused(this.stopped || !hooks.canAdmit());
          result = await handle.done;
        } else if (hooks.inProcessDispatch !== undefined) {
          result = await hooks.inProcessDispatch(cand.taskRef, flags);
        } else {
          result = { code: 1, lines: [] };
        }
      } catch (err) {
        result = { code: 1, lines: [JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) })] };
      } finally {
        if (activeEntry !== null) {
          this.activeDispatches.delete(activeEntry);
          if (this.activeDispatches.size === 0 && this.admissionSyncTimer !== null) {
            clearInterval(this.admissionSyncTimer);
            this.admissionSyncTimer = null;
          }
        }
      }

      const parsed = parseDispatchedOutcome(result.lines, result.code);
      try {
        await this.engine.request("POST", "/v1/dispatch/report", {
          runner: this.runner,
          taskRef: cand.taskRef,
          outcome: parsed.outcome,
          ...(parsed.reason === undefined ? {} : { reason: parsed.reason }),
        }, 5_000);
      } catch { /* pending TTL expires cleanly if engine disconnected */ }

      if (parsed.outcome === "completed") hooks.onBuilt(cand.taskId);
      else if (parsed.outcome === "failed") hooks.onBroke(result.lines);
    })().finally(() => {
      this.inFlight.delete(runPromise);
      const repoSet = this.inFlightByRepo.get(hooks.repo);
      if (repoSet !== undefined) {
        repoSet.delete(runPromise);
        if (repoSet.size === 0) this.inFlightByRepo.delete(hooks.repo);
      }
      if (!this.stopped) this.poke();
    });
    this.inFlight.add(runPromise);
    let repoSet = this.inFlightByRepo.get(hooks.repo);
    if (repoSet === undefined) { repoSet = new Set(); this.inFlightByRepo.set(hooks.repo, repoSet); }
    repoSet.add(runPromise);
  }
}
