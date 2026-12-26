/**
 * Dedicated interactive read lane (read-executor.ts): interactive page/thread reads never wait behind slow or
 * saturated background scans (ledger-chain, lead-observations, sweeps). Uses a real worker-thread SQLite barrier
 * (SharedArrayBuffer + Atomics.wait) instead of wall-clock sleeps so non-stalling progress is causally proved.
 */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import type { StatementSync } from "node:sqlite";
import { openStore, type Store } from "./store.js";
import { defaultReadWorkers, ReadExecutor, ReadQueueFull } from "./read-executor.js";
import { WorkSnapshots, type SnapshotJob } from "./work-snapshots.js";
import { prepareWorkspaceRevision } from "./workspace-revision.js";
import { workCountsByProject, workIndexPage } from "./work-index.js";
import { projectSummaryOf } from "./console-chrome.js";

// SharedArrayBuffer layout (Int32Array[5]):
// 0: arm barrier on ledger-chain query (1 = hold)
// 1: count of workers currently paused at the ledger-chain barrier
// 2: count of completed interactive work-index SQL queries inside workers
// 3: count of ledger-chain queries started inside workers
// 4: count of selected Page task projections
const probe = vi.hoisted(() => ({
  ctrl: new Int32Array(new SharedArrayBuffer(20)),
  install(sqlite: typeof import("node:sqlite"), ctrl: Int32Array) {
    const proto = sqlite.StatementSync.prototype;
    const original = Reflect.get(proto, "all") as (...args: unknown[]) => unknown;
    Reflect.set(proto, "all", function (this: StatementSync, ...args: unknown[]) {
      const sql = this.sourceSQL;
      if (sql.includes("json_each($refs) pick")) Atomics.add(ctrl, 4, 1);
      if (sql.includes("SELECT through, hash FROM ledger_checkpoint ORDER BY id")) {
        Atomics.add(ctrl, 3, 1);
        if (Atomics.load(ctrl, 0) === 1) {
          Atomics.add(ctrl, 1, 1);
          Atomics.notify(ctrl, 1);
          Atomics.wait(ctrl, 0, 1);
          Atomics.sub(ctrl, 1, 1);
        }
      } else if (/ranked AS MATERIALIZED/i.test(sql)) {
        Atomics.add(ctrl, 2, 1);
      }
      return Reflect.apply(original, this, args);
    });
  },
}));

vi.mock("node:worker_threads", async importOriginal => {
  const threads = await importOriginal<typeof import("node:worker_threads")>();
  return {
    ...threads,
    Worker: class extends threads.Worker {
      constructor(file: string | URL, options?: import("node:worker_threads").WorkerOptions) {
        if (typeof file === "string" && options?.eval && file.includes("read-executor-worker.ts")) {
          const setup = `({${probe.install.toString()}}).install(require("node:sqlite"), require("node:worker_threads").workerData.laneProbe);`;
          super(setup + file, { ...options, workerData: { ...options.workerData, laneProbe: probe.ctrl } });
        } else {
          super(file, options);
        }
      }
    },
  };
});

const stamp = "2026-10-07T10:00:00.000Z";
const now = new Date("2026-10-07T12:00:00.000Z");
const access = { principal: "operator" as const, repos: null, includeUnplaced: true };

let dir: string, file: string, project: string, store: Store;

function armBarrier(): void {
  Atomics.store(probe.ctrl, 0, 1);
}

function releaseBarrier(): void {
  Atomics.store(probe.ctrl, 0, 0);
  Atomics.notify(probe.ctrl, 0);
}

async function waitForBlockedBackground(expected = 1): Promise<void> {
  while (Atomics.load(probe.ctrl, 1) < expected) {
    const current = Atomics.load(probe.ctrl, 1);
    if (current >= expected) return;
    await Atomics.waitAsync(probe.ctrl, 1, current).value;
  }
}

beforeEach(() => {
  probe.ctrl.fill(0);
  dir = realpathSync(mkdtempSync(join(tmpdir(), "toolroll-read-lanes-")));
  file = join(dir, "orders.db");
  project = join(dir, "project");
  mkdirSync(project);
  store = openStore(file);
  store.transact(() => {
    store.handle.prepare("INSERT INTO project(path,name,added_at,last_opened_at) VALUES(?,?,?,?)").run(project, "Lane project", stamp, stamp);
    const task = store.handle.prepare("INSERT INTO task(id,title,state,created_at,updated_at) VALUES(?,?,?,?,?)");
    const ref = store.handle.prepare("INSERT INTO task_ref(backend,external_id,repo) VALUES('built-in',?,?)");
    for (let i = 0; i < 40; i++) {
      task.run(`lane-task-${i}`, `Lane task ${i}`, i < 5 ? "done" : "queued", stamp, stamp);
      ref.run(`lane-task-${i}`, project);
    }
  });
  store.sealLedger();
});

afterEach(() => {
  releaseBarrier();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("worker pool allocates dedicated interactive workers while preserving background capacity", () => {
  expect(defaultReadWorkers()).toBeGreaterThanOrEqual(2);
  const cases: [number, number, number][] = [
    [1, 0, 1],
    [2, 1, 1],
    [3, 2, 1],
    [4, 2, 2],
    [8, 2, 6],
  ];
  for (const [total, interactive, background] of cases) {
    const reads = new ReadExecutor(file, total);
    expect(reads.size).toBe(total);
    expect(reads.interactiveWorkers).toBe(interactive);
    expect(reads.backgroundWorkers).toBe(background);
    expect(reads.interactiveWorkers + reads.backgroundWorkers).toBe(total);
  }
});

test("interactive page and thread reads never stall behind a blocked and queued background scan", async () => {
  const reads = new ReadExecutor(file, 3);
  const identity = store.openedFileIdentity!;
  const projects = [{ path: project, name: "Lane project" }];
  try {
    // Pre-warm interactive workers so latency measures pure scheduling and read execution, not thread boot.
    await Promise.all([
      reads.workIndexPage(now, access, { limit: 10 }),
      reads.workCounts(now, access),
    ]);

    armBarrier();
    let backgroundDone = 0;
    const backgroundJobs = [
      reads.verifyLedger(identity, now.toISOString()).then(r => { backgroundDone++; return r; }),
      reads.verifyLedger(identity, now.toISOString()).then(r => { backgroundDone++; return r; }),
      reads.verifyLedger(identity, now.toISOString()).then(r => { backgroundDone++; return r; }),
      reads.snapshot({ now: now.toISOString(), chrome: null, pages: [{ access, options: { limit: 10 } }] }, undefined, "background").then(r => { backgroundDone++; return r; }),
    ];
    await waitForBlockedBackground(1);
    // Only the single background worker runs a background scan; the 2 dedicated interactive workers stay free.
    expect(Atomics.load(probe.ctrl, 3)).toBe(1);
    expect(backgroundDone).toBe(0);

    // Run a burst of interactive reads while the background worker is completely stuck inside SQLite.
    const started = performance.now();
    const [page1, page2, counts, summary, snap] = await Promise.all([
      reads.workIndexPage(now, access, { view: "all", limit: 15 }),
      reads.workIndexPage(now, access, { view: "completed", limit: 15 }),
      reads.workCounts(now, { ...access, viewer: "alex" }),
      reads.projectSummary(now, { ...access, viewer: "alex" }, "alex", projects, undefined),
      reads.snapshot({ now: now.toISOString(), chrome: null, pages: [{ access, options: { limit: 20 } }] }),
    ]);
    const elapsedMs = performance.now() - started;

    // Causal proof: every interactive read finished BEFORE any background job could unblock.
    expect(backgroundDone).toBe(0);
    expect(Atomics.load(probe.ctrl, 1)).toBe(1);
    expect(page1).toEqual(workIndexPage(store, now, access, { view: "all", limit: 15 }));
    expect(page2).toEqual(workIndexPage(store, now, access, { view: "completed", limit: 15 }));
    expect(counts).toEqual(workCountsByProject(store, now, { ...access, viewer: "alex" }));
    expect(summary).toEqual(projectSummaryOf(store, now, { ...access, viewer: "alex" }, "alex", projects, undefined));
    expect(snap.pages).toHaveLength(1);
    // Sanity perf check: burst of 5 interactive reads on warm workers stays fast while background is blocked.
    expect(elapsedMs).toBeLessThan(5_000);

    releaseBarrier();
    const bgResults = await Promise.all(backgroundJobs);
    expect(backgroundDone).toBe(4);
    expect(bgResults[0]).toMatchObject({ ok: true });
  } finally {
    releaseBarrier();
    await reads.close();
  }
});

test("a saturated background queue rejects excess background work without affecting interactive reads", async () => {
  const reads = new ReadExecutor(file, 2);
  const identity = store.openedFileIdentity!;
  try {
    armBarrier();
    const runningBg = reads.verifyLedger(identity, now.toISOString());
    await waitForBlockedBackground(1);

    // Fill the background queue to READ_QUEUE_MAX (1,000) using abortable background snapshot sweeps.
    const stop = new AbortController();
    const bgQueue = Array.from({ length: 1_000 }, () =>
      reads.snapshot({ now: now.toISOString(), chrome: null, pages: [] }, stop.signal, "background").catch((err: unknown) => err),
    );
    // The 1,001st background job hits ReadQueueFull.
    await expect(reads.verifyLedger(identity, now.toISOString())).rejects.toBeInstanceOf(ReadQueueFull);

    // Meanwhile, interactive reads have their own queue and dedicated worker: they succeed immediately.
    const page = await reads.workIndexPage(now, access, { limit: 10 });
    expect(page.totals.all).toBe(40);
    expect(Atomics.load(probe.ctrl, 1)).toBe(1);

    stop.abort();
    await Promise.all(bgQueue);
    releaseBarrier();
    expect(await runningBg).toMatchObject({ ok: true });
  } finally {
    releaseBarrier();
    await reads.close();
  }
});

test("Page refreshes share only the same in-flight selection, viewer, project and revision", async () => {
  const reads = new ReadExecutor(file, 1);
  const selection = { viewer: "reader", repo: project, root: dir, id: "lane-task-6", digest: "a" };
  const read = (change: Partial<typeof selection> = {}, signal?: AbortSignal) => {
    const { viewer, repo, root, id, digest } = { ...selection, ...change };
    return reads.pageTaskStatus(now, [id], repo, viewer, root, signal, digest);
  };
  try {
    const stop = new AbortController();
    const first = read({}, stop.signal).catch(error => error);
    const pair = Promise.all([read(), read()]);
    stop.abort();
    const others = [read({ viewer: "other" }), read({ root: file }), read({ id: "lane-task-7" }), read({ digest: "b" })];
    const outside = read({ repo: dir });
    store.handle.prepare("UPDATE task SET state='failed' WHERE id='lane-task-6'").run();
    const changed = read();
    const [a, b] = await pair;
    expect(a.size).toBe(1);
    a.clear();
    expect(b.size).toBe(1);
    expect((await outside).size).toBe(0);
    await Promise.all(others);
    expect((await changed).get("lane-task-6")).toBe("Failed");
    expect.soft(Atomics.load(probe.ctrl, 4)).toBe(6);
    expect.soft(await first).toMatchObject({ message: "The request ended." });
    await read();
    expect(Atomics.load(probe.ctrl, 4)).toBe(7);
  } finally { await reads.close(); }
});

test("Page waiters are bounded and the last disconnect removes queued work ahead of Work", async () => {
  const reads = new ReadExecutor(file, 1);
  try {
    // Keep the only slot occupied until after the synchronous burst and cancellations.
    reads.warm(now);
    const read = (signal?: AbortSignal) => reads.pageTaskStatus(now, ["lane-task-6"], project, null, dir, signal);
    const stops = Array.from({ length: 32 }, () => new AbortController());
    const waiting = stops.map(stop => read(stop.signal).catch(error => error));
    const excess = read(stops[0]!.signal).catch(error => error);
    const work = reads.workIndexPage(now, access, { limit: 10 });
    for (const stop of stops) stop.abort();
    const ended = read(stops[0]!.signal).catch(error => error);
    expect((await work).totals.all).toBe(40);
    expect.soft(Atomics.load(probe.ctrl, 4)).toBe(0);
    expect.soft(await excess).toBeInstanceOf(ReadQueueFull);
    for (const result of await Promise.all([...waiting, ended])) expect(result).toMatchObject({ message: "The request ended." });
    expect((await read()).size).toBe(1);
  } finally { await reads.close(); }
});

test("on a single-worker pool, queued interactive reads jump ahead of queued background scans", async () => {
  const reads = new ReadExecutor(file, 1);
  const identity = store.openedFileIdentity!;
  try {
    armBarrier();
    const firstBg = reads.verifyLedger(identity, now.toISOString());
    await waitForBlockedBackground(1);

    const order: string[] = [];
    // Enqueue a background scan FIRST, then an interactive read SECOND.
    const secondBg = reads.verifyLedger(identity, now.toISOString()).then(r => { order.push("background"); return r; });
    const interactive = reads.snapshot({ now: now.toISOString(), chrome: null, pages: [{ access, options: { limit: 5 } }] })
      .then(r => { order.push("interactive"); return r; });

    // Releasing the barrier lets the single worker finish firstBg; the interactive job must dispatch before secondBg.
    releaseBarrier();
    await Promise.all([firstBg, secondBg, interactive]);
    expect(order).toEqual(["interactive", "background"]);
  } finally {
    releaseBarrier();
    await reads.close();
  }
});

test("background reads complete promptly under sustained interactive load on a two-worker pool", async () => {
  const reads = new ReadExecutor(file, 2);
  const identity = store.openedFileIdentity!;
  const snapJob: SnapshotJob = { now: now.toISOString(), chrome: null, pages: [{ access, options: { limit: 5 } }] };
  try {
    // Saturate both workers (dedicated + shared) with uncached interactive snapshots and keep refilling so
    // #interactiveQueue stays non-empty continuously while background verifyLedger jobs are queued.
    let interactiveCompleted = 0;
    let backgroundCompleted = 0;
    let stopRefill = false;
    const inflightInteractive = new Set<Promise<void>>();
    const enqueueInteractive = () => {
      if (stopRefill || interactiveCompleted + inflightInteractive.size >= 60) return;
      const p = reads.snapshot(snapJob).then(() => {
        interactiveCompleted++;
        inflightInteractive.delete(p);
        if (!stopRefill && backgroundCompleted < 3) enqueueInteractive();
      });
      inflightInteractive.add(p);
    };
    // Queue 8 interactive jobs immediately so both dedicated and shared slots stay continuously loaded.
    for (let i = 0; i < 8; i++) enqueueInteractive();

    const bgJobs = [
      reads.verifyLedger(identity, now.toISOString()).then(r => { backgroundCompleted++; return r; }),
      reads.verifyLedger(identity, now.toISOString()).then(r => { backgroundCompleted++; return r; }),
      reads.verifyLedger(identity, now.toISOString()).then(r => { backgroundCompleted++; return r; }),
    ];

    const bgResults = await Promise.all(bgJobs);
    stopRefill = true;
    await Promise.all([...inflightInteractive]);

    expect(backgroundCompleted).toBe(3);
    for (const res of bgResults) expect(res).toMatchObject({ ok: true });
    // Causal proof: background completed promptly (not starved across 60 interactive completions).
    expect(interactiveCompleted).toBeLessThan(60);
  } finally {
    await reads.close();
  }
});

test("on a single-worker pool, bounded fairness ensures queued background work completes under sustained interactive load", async () => {
  const reads = new ReadExecutor(file, 1);
  const identity = store.openedFileIdentity!;
  const snapJob: SnapshotJob = { now: now.toISOString(), chrome: null, pages: [{ access, options: { limit: 5 } }] };
  try {
    armBarrier();
    const blocker = reads.verifyLedger(identity, now.toISOString());
    await waitForBlockedBackground(1);

    const order: string[] = [];
    // Queue 2 background jobs and 10 interactive jobs while the sole worker is blocked.
    const bg1 = reads.verifyLedger(identity, now.toISOString()).then(r => { order.push("bg1"); return r; });
    const bg2 = reads.verifyLedger(identity, now.toISOString()).then(r => { order.push("bg2"); return r; });
    const interactives = Array.from({ length: 10 }, (_, i) =>
      reads.snapshot(snapJob).then(r => { order.push(`int${i}`); return r; }),
    );

    releaseBarrier();
    await Promise.all([blocker, bg1, bg2, ...interactives]);

    const bg1At = order.indexOf("bg1");
    const bg2At = order.indexOf("bg2");
    // Interactive still jumps ahead initially, but background runs within the bounded burst (<= 4 interactive jobs per turn).
    expect(bg1At).toBeGreaterThan(0);
    expect(bg1At).toBeLessThanOrEqual(4);
    expect(bg2At - bg1At - 1).toBeLessThanOrEqual(4);
  } finally {
    releaseBarrier();
    await reads.close();
  }
});

test("real WorkSnapshots promotes a queued background refresh so interactive page opens never stall behind blocked scans", async () => {
  const reads = new ReadExecutor(file, 2);
  const identity = store.openedFileIdentity!;
  const revision = prepareWorkspaceRevision(store);
  const snapshots = new WorkSnapshots(
    revision,
    () => now,
    job => reads.snapshot(job),
    { readBackground: (job, signal) => reads.snapshotBackground(job, signal), watchMs: 0 },
  );
  const snapJob: SnapshotJob = { now: now.toISOString(), chrome: null, pages: [{ access, options: { limit: 10 } }] };
  try {
    // 1. Warm the initial snapshot on the interactive lane.
    const first = await snapshots.take(snapJob);
    expect(first).not.toBeNull();
    const rev1 = first!.revision;

    // 2. Block the sole shared/background worker inside SQLite on a ledger scan.
    armBarrier();
    let ledgerDone = 0;
    const ledger = reads.verifyLedger(identity, now.toISOString()).then(r => { ledgerDone++; return r; });
    await waitForBlockedBackground(1);

    // 3. One committed write moves workspace revision by 1: take() returns the lagged rev-1 snapshot and queues a
    // proactive background refresh behind the blocked ledger scan.
    store.handle.prepare("UPDATE task SET title = 'Updated 1' WHERE id = 'lane-task-0'").run();
    const rev2 = revision.current();
    expect(rev2).not.toBe(rev1);
    const lagged = await snapshots.take(snapJob);
    expect(lagged?.revision).toBe(rev1);
    expect(ledgerDone).toBe(0);

    // 4. Another committed write moves revision 2 ahead of rev1: an interactive take() can no longer accept rev1
    // and must promote the queued background refresh onto the idle dedicated interactive worker.
    store.handle.prepare("UPDATE task SET title = 'Updated 2' WHERE id = 'lane-task-0'").run();
    const rev3 = revision.current();
    expect(rev3).not.toBe(rev2);
    const foreground = await snapshots.take(snapJob);
    expect(foreground).not.toBeNull();
    expect(foreground!.revision).toBe(rev3);
    // Causal proof: foreground completed with the current revision while the background ledger scan stayed blocked.
    expect(ledgerDone).toBe(0);
    expect(Atomics.load(probe.ctrl, 1)).toBe(1);

    releaseBarrier();
    expect(await ledger).toMatchObject({ ok: true });
    expect(ledgerDone).toBe(1);
  } finally {
    snapshots.close();
    releaseBarrier();
    await reads.close();
  }
});
