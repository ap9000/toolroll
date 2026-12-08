/**
 * Experiment (db-lock lab, not product code): the processes the harness starts against a COPY of the live database.
 *   console  — the console's real lead follow beat (runLeadFollowPass every 5 s, setInterval as startMaintenance does),
 *              0.9.150's version or the per-root-transaction fix (LAB_CONSOLE=0150|fixed).
 *   worker   — the worker's control loop shape for ~12 projects on one event loop: lease beats (15 s, briefly), a
 *              housekeeping tick per project (writerFree, then synchronous transactions around real projection reads),
 *              a reconcile pass per project (transactions plus a yielding folder walk), and dispatch (a task arrives,
 *              the loop claims it). LAB_WORKER picks how the worker writes: sync (0.9.150), async (A), thread (C), ipc (D).
 *   writer   — LAB_WORKER=ipc: the one process that performs the worker's writes.
 * Every process reports JSON lines on stdout; the harness (harness.ts) collects them.
 */
import { readdirSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { briefly, isDatabaseBusy, openStore, shortWriterWait, type Store } from "../../src/store.js";
import { loopSlicer, writerFree, WRITER_WAIT_MS } from "../../src/loop-yield.js";
import { assignmentOf } from "../../src/assignment.js";
import { ReadExecutor } from "../../src/read-executor.js";
import { diagnoseTaskDispatch } from "../../src/dispatch.js";
import { checkoutPlan, checkoutPlanForDatabase } from "../../src/checkout-cleanup.js";
import { WorktreePool } from "../../src/worktree.js";
import { pruneCheckResults } from "../../src/check-facts.js";
import { pruneObservations } from "../../src/flaky.js";
import { pruneCiObservations } from "../../src/flaky-ci.js";
import { execFile, execFileSync } from "node:child_process";
import { setPriority } from "node:os";

const SWEEP_NICE = 15;
function enterSweepBackground(): void {
  try { setPriority(SWEEP_NICE); } catch { /* ignore */ }
  if (process.platform === "darwin") {
    try { execFileSync("/usr/sbin/taskpolicy", ["-b", "-p", String(process.pid)], { stdio: "ignore" }); } catch { /* ignore */ }
  }
}
function foregroundWrites<T>(body: () => T): T {
  if (process.platform !== "darwin") return body();
  try { execFileSync("/usr/sbin/taskpolicy", ["-B", "-p", String(process.pid)], { stdio: "ignore" }); } catch { /* ignore */ }
  try { return body(); } finally {
    try { execFileSync("/usr/sbin/taskpolicy", ["-b", "-p", String(process.pid)], { stdio: "ignore" }); } catch { /* ignore */ }
  }
}

const env = process.env;
const role = isMainThread ? process.argv[2] : (workerData as { role: string }).role;
const dbFile = isMainThread ? process.argv[3]! : (workerData as { db: string }).db;
const runMs = Number(env.LAB_RUN_MS ?? 180_000);
const projects = Number(env.LAB_PROJECTS ?? 12);
/** LAB_PHASES=1 (the acceptance run): cold-restart burst, idle, active, retention, by share of the run from LAB_T0. */
const t0 = Number(env.LAB_T0 ?? Date.now());
function phase(): "cold" | "idle" | "active" | "retention" | "steady" {
  if (env.LAB_PHASES !== "1") return "steady";
  const share = (Date.now() - t0) / runMs;
  return share < 0.1 ? "cold" : share < 0.4 ? "idle" : share < 0.9 ? "active" : "retention";
}
const lagMeter = () => {
  const gaps: number[] = [];
  let last = performance.now();
  const timer = setInterval(() => { const now = performance.now(); gaps.push(now - last - 10); last = now; }, 10);
  return { stop: () => { clearInterval(timer); gaps.sort((a, b) => a - b); return { max: Math.round(gaps.at(-1) ?? 0), p99: Math.round(gaps[Math.floor(gaps.length * 0.99)] ?? 0), over1s: gaps.filter(g => g > 1_000).length }; } };
};
const say = (event: Record<string, unknown>): void => {
  const line = JSON.stringify({ role, ...event });
  if (isMainThread) process.stdout.write(`${line}\n`); else parentPort!.postMessage(line);
};

function open(): Store {
  const store = openStore(dbFile);
  if (env.LAB_TUNE === "normal") store.raw().exec("PRAGMA synchronous = NORMAL");
  store.raw().exec("CREATE TABLE IF NOT EXISTS lab_write (id INTEGER PRIMARY KEY, project INTEGER, kind TEXT, at TEXT)");
  return store;
}

// ---- console -------------------------------------------------------------------------------------------------------

async function consoleRole(): Promise<void> {
  const store = open();
  const repos = (JSON.parse(readFileSync(join(dbFile, "..", "repos.json"), "utf8")) as { repos: string[] }).repos;
  const evidenceRoot = join(dbFile, "..", "evidence");
  const { runLeadFollowPass } = env.LAB_CONSOLE === "fixed" ? await import("../../src/lead-follow.js") : env.LAB_CONSOLE === "b2" ? await import("./lead-follow-b2.js") : await import("./lead-follow-0150.js");
  // Holds, as the harness measures them: BEGIN IMMEDIATE acquired → COMMIT/ROLLBACK, per outer transaction.
  const original = store.transact.bind(store);
  let depth = 0;
  store.transact = (<T>(body: () => T): T => {
    if (depth > 0) return original(body);
    let began = 0;
    depth++;
    try { return original(() => { began = performance.now(); return body(); }); }
    finally {
      depth--;
      if (began > 0) {
        const held = performance.now() - began;
        // Who held it: the first frames outside the store, for any hold over 100 ms.
        say(held > 100 ? { hold: held, by: (new Error().stack ?? "").split("\n").slice(2, 9).map(line => line.trim().replace(/^at /, "").replace(/\(.*\/(src|scripts)\//, "($1/")).join(" < ") } : { hold: held });
      }
    }
  }) as Store["transact"];
  // The console's read workers (serve.ts ReadExecutor): the fixed lead follow projects there, as the live console does.
  const reads = env.LAB_CONSOLE === "fixed" ? new ReadExecutor(dbFile, Number(env.LAB_READ_WORKERS ?? 2)) : null;
  // The console's background checks plan the checkouts (serve.ts checkoutPlan, every 30 min; here every LAB_PLAN_MS) on
  // its own loop: the fixture's checkouts, through the real pool.
  const planEvery = Number(env.LAB_PLAN_MS ?? 300_000);
  let planning = false;
  const plan = async () => {
    if (planning || env.LAB_FIXTURE_POOL === undefined) return;
    planning = true;
    const started = performance.now();
    try {
      if (env.LAB_CONSOLE === "fixed") await checkoutPlanForDatabase(dbFile, env.LAB_FIXTURE_POOL, new Date(), { manual: true });
      else await checkoutPlan(store, new WorktreePool(store, { root: env.LAB_FIXTURE_POOL }), new Date(), { manual: true });
      say({ plan: performance.now() - started });
    }
    catch (error) { say({ error: `plan: ${String(error)}` }); } finally { planning = false; }
  };
  const planTimer = setInterval(() => void plan(), planEvery);
  setTimeout(() => void plan(), 20_000).unref();
  let running = false;
  const beat = async () => {
    if (running) return;
    running = true;
    try {
      // On the live service something always moved in 5 s (the worker writes constantly): the scan runs every beat.
      store.transact(() => store.raw().exec("UPDATE wake SET seq = seq + 1 WHERE id = 1"));
      const started = performance.now();
      await runLeadFollowPass({ store, repos: () => repos, evidenceRoot, provider: () => null, ...(reads === null ? {} : { observe: (job: never) => reads.leadObservations(job) }) });
      say({ pass: performance.now() - started });
    } catch (error) { say({ error: String(error) }); } finally { running = false; }
  };
  const lag = lagMeter();
  const timer = setInterval(() => void beat(), 5_000);
  await new Promise(done => setTimeout(done, runMs));
  clearInterval(timer);
  clearInterval(planTimer);
  while (running) await new Promise(done => setTimeout(done, 50));
  say({ consoleLag: lag.stop() });
  await reads?.close();
  store.close();
}

// ---- worker --------------------------------------------------------------------------------------------------------

type Write = (project: number, kind: string, body: (store: Store) => void) => Promise<void>;

/** How long the loop waited for the write lock, summed (the worker's lock wait total). */
let lockWaitMs = 0;

/** 0.9.150: a synchronous transaction, waiting at busy_timeout (15 s) with the event loop stopped. */
function syncWriter(store: Store): Write {
  return async (project, kind, body) => {
    const at = performance.now();
    let began = 0;
    store.transact(() => { began = performance.now(); lockWaitMs += began - at; body(store); insert(store, project, kind); });
    maxHoldMs = Math.max(maxHoldMs, performance.now() - began);
  };
}

/** The longest this process held the write lock in one of its transactions (sync writers). */
let maxHoldMs = 0;

/** A: the write lock is taken without waiting (busy_timeout 0) and, while another process holds it, waited for
 * asynchronously (a poll every 25 ms). The body then runs synchronously on a lock already held: same transaction, same
 * decisions, only the wait is off the loop. */
function asyncWriter(store: Store): Write {
  return async (project, kind, body) => {
    const at = performance.now();
    for (;;) {
      try {
        briefly(store, () => store.transact(() => { lockWaitMs += performance.now() - at; body(store); insert(store, project, kind); }), 0);
        return;
      } catch (error) {
        if (!isDatabaseBusy(error)) throw error;
        await new Promise(done => setTimeout(done, 25));
      }
    }
  };
}

/** A done right ("async2"): one waiter per process (a local queue, so a dozen loops don't each poll and each spend a
 * synchronous slice at the lock: the herd that kept plain "async" stalling), the lock looked at with no wait
 * (writerFree: busy_timeout 0, every 25 ms), then the transaction begun at once. Only a race lost in that instant
 * waits synchronously, for one slice (store.ts WRITE_WAIT_SLICE_MS, 100 ms). */
function asyncWriter2(store: Store): Write {
  let queue: Promise<void> = Promise.resolve();
  return (project, kind, body) => {
    const turn = queue.then(async () => {
      const at = performance.now();
      for (;;) {
        await writerFree(store, 60_000);
        try {
          briefly(store, () => store.transact(() => { lockWaitMs += performance.now() - at; body(store); insert(store, project, kind); }), 0);
          return;
        } catch (error) { if (!isDatabaseBusy(error)) throw error; }
      }
    });
    queue = turn.catch(() => {});
    return turn;
  };
}

function insert(store: Store, project: number, kind: string): void {
  store.raw().prepare("INSERT INTO lab_write (project, kind, at) VALUES (?, ?, ?)").run(project, kind, new Date().toISOString());
}

/** Real projection reads, the synchronous work a housekeeping or reconcile transaction does. */
function projector(store: Store): (store: Store) => void {
  const tasks = (store.raw().prepare("SELECT external_id FROM task_ref WHERE backend='built-in' ORDER BY id DESC LIMIT 200").all() as { external_id: string }[]).map(one => one.external_id);
  let next = 0;
  return inner => { const id = tasks[next++ % tasks.length]!; assignmentOf(inner, id, new Date(), { principal: "operator", repos: null } as never); };
}

/** The folder walk reconcile's slimming / teardown does (lstat + readdir), yielding every 20 ms as 0.9.150 does. */
async function walk(root: string, budget: number): Promise<number> {
  const slice = loopSlicer();
  const stack = [root];
  let seen = 0;
  while (stack.length > 0 && seen < budget) {
    const dir = stack.pop()!;
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      const path = join(dir, name);
      try { if (lstatSync(path).isDirectory()) stack.push(path); } catch { /* gone */ }
      seen++;
      await slice();
    }
  }
  return seen;
}

/** Housekeeping and reconcile for one project: the heavy part (in a thread for C). */
async function housekeeping(store: Store, write: Write, project: number, until: number, gate: boolean, parts: "all" | "ticks" | "reconcile" = "all"): Promise<void> {
  const project_ = projector(store);
  const walkRoot = env.LAB_WALK ?? join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "node_modules");
  // The acceptance run's cold-restart burst: every project's reconcile at once, as after a restart.
  let nextReconcile = env.LAB_PHASES === "1" ? Date.now() : Date.now() + 5_000 + project * 2_000;
  let retained = false;
  // With the fixture: the real teardown inspection of the next checkout (gitView's .git walks over 650 worktrees, the
  // nested-repository walk of its node_modules, git status), as landed work, cleanup and slimming do.
  const fixture = env.LAB_FIXTURE_POOL;
  const paths = fixture === undefined ? [] : store.listWorktrees().map(one => one.path);
  const pool = fixture === undefined ? null : new WorktreePool(store, { root: fixture });
  let nextPath = project * 50;
  const inspect = pool === null || paths.length === 0 ? null : async () => { await pool.inspect(paths[nextPath++ % paths.length]!); };
  while (Date.now() < until) {
    if (parts !== "ticks" && phase() === "retention" && !retained && project === 0) {
      retained = true;
      // The daily retention sweep: one transaction removing up to 2,000 rows (retention.ts sweepRetention).
      await write(project, "retention", inner => {
        const insert = inner.raw().prepare("INSERT INTO lab_write (project, kind, at) VALUES (?, 'old', '2000-01-01')");
        for (let i = 0; i < 2_000; i++) insert.run(project);
        inner.raw().prepare("DELETE FROM lab_write WHERE kind = 'old'").run();
      });
    }
    // The tick: writerFree first (0.9.150), then a run of synchronous transactions around projection reads.
    if (parts !== "reconcile" && (!gate || await writerFree(store, WRITER_WAIT_MS))) {
      // Live, the worker held the lock 1-3% of the time (F_GETLK poll): its projection reads run before its short
      // transactions, so here too the read comes first and the transaction itself is a small write.
      const writes = phase() === "idle" ? 1 : Number(env.LAB_TICK_WRITES ?? 6);
      for (let i = 0; i < writes; i++) { project_(store); await write(project, "tick", () => {}); }
    }
    if (parts !== "ticks" && Date.now() >= nextReconcile) {
      nextReconcile = Date.now() + Number(env.LAB_RECONCILE_MS ?? 60_000);
      if (!gate || await writerFree(store, WRITER_WAIT_MS)) {
        for (let i = 0; i < Number(env.LAB_RECONCILE_WRITES ?? 20); i++) {
          project_(store);
          await write(project, "reconcile", () => {});
          if (i % 5 === 4) await (inspect === null ? walk(walkRoot, 2_000) : inspect());
        }
      }
    }
    await new Promise(done => setTimeout(done, Number(env.LAB_TICK_MS ?? 3_000) + Math.random() * 1_000));
  }
}

async function workerRole(): Promise<void> {
  const mode = env.LAB_WORKER ?? "sync";
  const store = open();
  // The build: the control loop's connection waits at most 250 ms at the write lock (store.ts shortWriterWait).
  if (mode === "thread") shortWriterWait(store);
  let write: Write;
  let writer: ReturnType<typeof fork> | null = null;
  if (mode === "ipc") {
    // D: one writer process performs the worker's writes; the loop awaits its answer.
    writer = fork(fileURLToPath(import.meta.url), ["writer", dbFile], { execArgv: ["--import", "tsx"], stdio: ["ignore", "inherit", "inherit", "ipc"] });
    const pending = new Map<number, () => void>();
    let seq = 0;
    writer.on("message", (message: { id: number }) => { pending.get(message.id)?.(); pending.delete(message.id); });
    write = (project, kind) => new Promise<void>(done => { const id = ++seq; pending.set(id, done); writer!.send({ id, project, kind }); });
  } else write = mode === "async2" || mode === "thread-async2" ? asyncWriter2(store) : mode === "async" || mode === "thread-async" ? asyncWriter(store) : syncWriter(store);

  // Event-loop stalls: a 10 ms timer's lateness.
  const stalls: number[] = [];
  let last = performance.now();
  const tick = setInterval(() => { const now = performance.now(); stalls.push(now - last - 10); last = now; }, 10);
  const until = Date.now() + runMs;

  // Lease beats: every project renews every 15 s with briefly() (500 ms) as the watch does; a busy beat retries soon.
  const beats: Promise<void>[] = [];
  let busyBeats = 0, lateRenewals = 0;
  for (let p = 0; p < projects; p++) beats.push((async () => {
    await new Promise(done => setTimeout(done, p * 1_000));
    let renewedAt = Date.now();
    while (Date.now() < until) {
      // A renewal more than a beat late (the watch's "renewal late by …"): the lease is 15 s beats, so over 30 s apart.
      if (Date.now() - renewedAt > 30_000) lateRenewals++;
      try {
        if (mode.includes("async")) await write(p, "lease", () => {});
        else if (mode === "ipc") await write(p, "lease", () => {});
        else briefly(store, () => store.transact(() => insert(store, p, "lease")));
        renewedAt = Date.now();
      } catch (error) { if (isDatabaseBusy(error)) busyBeats++; else throw error; }
      await new Promise(done => setTimeout(done, 15_000));
    }
  })());

  // Dispatch: a task arrives every ~10 s on a random project; the loop reads admission's facts and claims it.
  const latencies: number[] = [];
  const claims = (async () => {
    while (Date.now() < until) {
      await new Promise(done => setTimeout(done, 8_000 + Math.random() * 4_000));
      if (phase() === "idle") continue;
      const arrived = performance.now();
      await new Promise(done => setImmediate(done));
      // The claim reads first and re-proves inside its transaction with indexed reads (claim.ts acquire's fences).
      // Admission's own reads (dispatch.ts): the ready set and each candidate's dispatch diagnosis.
      try {
        const now = new Date();
        for (const ref of store.listReady(now).slice(0, 3)) diagnoseTaskDispatch(store, ref.externalId, now);
        await write(Math.floor(Math.random() * projects), "claim", inner => { inner.raw().prepare("SELECT COUNT(*) AS n FROM claim WHERE released_at IS NULL").get(); });
        latencies.push(performance.now() - arrived);
      }
      catch (error) { if (!isDatabaseBusy(error)) throw error; latencies.push(performance.now() - arrived); }
    }
  })();

  // Housekeeping: in this loop (sync, async, ipc) or in a thread with its own connection (C).
  const heavy: Promise<void>[] = [];
  let threadWait = 0, threadHold = 0;
  // "split" is the build: reconcile passes on the housekeeping thread(s), the housekeeping tick still on this loop.
  if (mode === "split") for (let p = 0; p < projects; p++) heavy.push(housekeeping(store, write, p, until, true, "ticks"));
  if (mode.startsWith("thread") || mode === "split") {
    for (let p = 0; p < projects; p++) heavy.push(new Promise<void>((done, fail) => {
      // tsx's loader is registered in the thread itself (a thread doesn't inherit `--import tsx`).
      const boot = `import("tsx/esm/api").then(api => { api.register(); return import(${JSON.stringify(import.meta.url)}); })`;
      const thread = new Worker(boot, { eval: true, workerData: { role: "housekeeper", db: dbFile, project: p, parts: mode === "split" ? "reconcile" : "all" }, env: { ...env, LAB_RUN_MS: String(until - Date.now()) } });
      thread.on("message", (line: string) => { const event = JSON.parse(line) as { lockWaitMs?: number; maxHoldMs?: number }; threadWait += event.lockWaitMs ?? 0; threadHold = Math.max(threadHold, event.maxHoldMs ?? 0); });
      thread.on("error", fail);
      thread.on("exit", () => done());
    }));
  } else {
    for (let p = 0; p < projects; p++) heavy.push(housekeeping(store, write, p, until, mode === "sync"));
  }
  await Promise.all([...beats, claims, ...heavy]);
  clearInterval(tick);
  writer?.send({ stop: true });
  stalls.sort((a, b) => a - b);
  latencies.sort((a, b) => a - b);
  const q = (list: number[], p: number) => Math.round(list[Math.min(list.length - 1, Math.floor(list.length * p))] ?? 0);
  say({ result: true, mode, maxStallMs: Math.round(stalls.at(-1) ?? 0), p99StallMs: q(stalls, 0.99), stallsOver1s: stalls.filter(s => s > 1_000).length,
    lockWaitMs: Math.round(lockWaitMs + threadWait), dispatchP50Ms: q(latencies, 0.5), dispatchP95Ms: q(latencies, 0.95), dispatchMaxMs: q(latencies, 1), claims: latencies.length, busyBeats,
    lateRenewals, restarts: stalls.filter(s => s >= 60_000).length, workerMaxHoldMs: Math.round(Math.max(maxHoldMs, threadHold)) });
  store.close();
}

/** C: one project's housekeeping in a thread with its own connection (sync writes there: they stall only this thread). */
async function housekeeperRole(): Promise<void> {
  const store = open();
  const project = (workerData as { project: number }).project;
  await housekeeping(store, env.LAB_WORKER === "thread-async2" ? asyncWriter2(store) : env.LAB_WORKER === "thread-async" ? asyncWriter(store) : syncWriter(store), project, Date.now() + runMs, env.LAB_WORKER === "thread" || env.LAB_WORKER === "split",
    (workerData as { parts?: "all" | "reconcile" }).parts ?? "all");
  say({ lockWaitMs, maxHoldMs });
  store.close();
}

/** D: performs writes in order, one at a time, for the worker. */
async function writerRole(): Promise<void> {
  const store = open();
  const project_ = projector(store);
  process.on("message", (message: { id?: number; project?: number; kind?: string; stop?: boolean }) => {
    if (message.stop === true) { store.close(); process.exit(0); }
    try { if (message.kind === "claim") store.transact(() => { project_(store); insert(store, message.project!, message.kind!); }); else store.transact(() => insert(store, message.project!, message.kind!)); } catch { /* busy past 15 s: answered anyway */ }
    process.send?.({ id: message.id });
  });
}

/** The storage sweep child's stand-in: the real background policy (taskpolicy -b on its own pid, nice 10) and the sweep's
 * database passes (check history pruning, a forget per removed checkout) plus its du scans of the fixture's checkouts,
 * every LAB_SWEEP_MS. The real child's orphan part is left out: on this machine it could signal live processes. */
async function sweepRole(): Promise<void> {
  try { setPriority(process.pid, SWEEP_NICE); } catch { /* default priority */ }
  const background = enterSweepBackground();
  const store = open();
  if (env.LAB_SWEEP_FOREGROUND !== "0") foregroundWrites(store);
  const holds: number[] = [];
  const until = Date.now() + runMs;
  while (Date.now() < until) {
    const fixture = env.LAB_FIXTURE_POOL;
    if (fixture !== undefined) await new Promise<void>(done => execFile("du", ["-sk", fixture], () => done()));
    let began = 0;
    store.transact(() => { began = performance.now(); pruneCheckResults(store, new Date()); pruneObservations(store, new Date()); pruneCiObservations(store, new Date()); });
    holds.push(performance.now() - began);
    for (let i = 0; i < 20; i++) { store.transact(() => { began = performance.now(); insert(store, -1, "sweep forget"); }); holds.push(performance.now() - began); }
    await new Promise(done => setTimeout(done, Number(env.LAB_SWEEP_MS ?? 60_000)));
  }
  holds.sort((a, b) => a - b);
  say({ sweep: true, background, holdMaxMs: Math.round(holds.at(-1) ?? 0) });
  store.close();
}

if (role === "console") await consoleRole();
else if (role === "sweep") await sweepRole();
else if (role === "worker") await workerRole();
else if (role === "housekeeper") await housekeeperRole();
else if (role === "writer") await writerRole();
else throw new Error(`unknown role ${role}`);
if (role !== "writer" && isMainThread) process.exit(0);
