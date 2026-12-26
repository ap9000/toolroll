/**
 * Work snapshots (work-snapshots.ts): the rules that keep one page visit's worker read honest — keyed by every input it
 * read, never handed to another reader or scope, at most one revision behind (and only briefly), never past its clock
 * boundary or its age, one job for concurrent requests and never more than two per key however fast the revision moves.
 * The read itself is a stand-in here; fast-reads-snapshots.slow.test.ts serves real pages through a real worker.
 */
import { afterEach, expect, test, vi } from "vitest";
import { LAGGED_MS, MAX_KEYS, SNAPSHOT_MAX_AGE_MS, snapshotKey, WorkSnapshots, type SnapshotJob, type WorkSnapshot } from "./work-snapshots.js";

const T0 = Date.parse("2026-11-02T15:00:00.000Z");
let revision = 1, placement = 0, clock = T0, boundary = T0 + 60_000;
const opened: WorkSnapshots[] = [];
afterEach(() => { for (const one of opened.splice(0)) one.close(); revision = 1; placement = 0; clock = T0; boundary = T0 + 60_000; });

type Pending = { job: SnapshotJob; resolve: (snapshot: WorkSnapshot) => void; reject: (error: Error) => void; revision: number; placement: number };
/** A worker stand-in: each job reads the revision as it starts and answers when the test says. */
function world(watchMs = 0) {
  const pending: Pending[] = [];
  const snapshots = new WorkSnapshots({ current: () => `v1:${revision}`, expiresAt: () => boundary, placement: () => `p${placement}` }, () => new Date(clock),
    job => new Promise((resolve, reject) => pending.push({ job, resolve, reject, revision, placement })), { watchMs });
  opened.push(snapshots);
  const answer = (one: Pending, tag = "") => one.resolve({ revision: `v1:${one.revision}`, expiresAt: boundary, now: one.job.now, placement: `p${one.placement}`, keys: [],
    counts: [], summary: [], pages: [{ tag: `${one.job.chrome?.actor}:${one.revision}${tag}` } as never] });
  return { snapshots, pending, answer };
}
const job = (actor = "alex", repos: string[] | null = null): SnapshotJob => ({ now: new Date(clock).toISOString(),
  chrome: { access: { principal: "operator", repos, includeUnplaced: true, viewer: actor }, actor, projects: [{ path: "/p", name: "p" }], evidenceRoot: null },
  pages: [{ access: { principal: "operator", repos, includeUnplaced: true, viewer: actor }, options: { view: "needs-you", limit: 40 } }] });
const tag = (snapshot: WorkSnapshot | null) => snapshot === null ? null : (snapshot.pages[0] as unknown as { tag: string }).tag;
const settle = () => new Promise(resolve => setImmediate(resolve));

test("the key spells every input: reader, access, sidebar, evidence root and pages", () => {
  const base = job();
  const keys = new Set([base, job("robin"), job("alex", ["/p"]), { ...base, chrome: { ...base.chrome!, projects: [] } },
    { ...base, chrome: { ...base.chrome!, evidenceRoot: "/e" } }, { ...base, pages: [] }, { ...base, chrome: null }].map(snapshotKey));
  expect(keys.size).toBe(7);
  // The same reader in another project order is the same key; the instant it was asked is not part of it.
  expect(snapshotKey({ ...job("alex", ["/b", "/a"]), now: "x" })).toBe(snapshotKey(job("alex", ["/a", "/b"])));
});

test("concurrent requests share one job; another reader or scope never receives it", async () => {
  const { snapshots, pending, answer } = world();
  const asks = [snapshots.take(job()), snapshots.take(job()), snapshots.take(job())];
  const other = snapshots.take(job("robin")), narrowed = snapshots.take(job("alex", ["/p"]));
  expect(pending).toHaveLength(3);
  for (const one of pending) answer(one);
  expect((await Promise.all(asks)).map(tag)).toEqual(["alex:1", "alex:1", "alex:1"]);
  expect(tag(await other)).toBe("robin:1");
  expect(tag(await narrowed)).toBe("alex:1");
  expect(pending.map(one => one.job.chrome?.access.repos)).toEqual([null, null, ["/p"]]);
  // Kept: the next visit at the same revision takes it without a job.
  expect(tag(await snapshots.take(job()))).toBe("alex:1");
  expect(pending).toHaveLength(3);
});

test("one revision behind is taken briefly (a newer one is read meanwhile); two behind, an old one or one past its boundary never", async () => {
  const { snapshots, pending, answer } = world();
  const first = snapshots.take(job()); answer(pending[0]!); await first;
  revision = 2;
  expect(tag(await snapshots.take(job()))).toBe("alex:1");
  expect(pending).toHaveLength(2); // the current one, read for the next visit
  expect(pending[1]!.revision).toBe(2);
  // Two behind: wait for a job at least one behind (the running one, started at 2).
  revision = 3;
  const waiting = snapshots.take(job());
  await settle();
  expect(pending).toHaveLength(2);
  answer(pending[1]!);
  expect(tag(await waiting)).toBe("alex:2");
  // One behind but older than LAGGED_MS: a new job.
  clock += LAGGED_MS + 1;
  const late = snapshots.take(job());
  await settle();
  expect(pending).toHaveLength(3);
  answer(pending[2]!);
  expect(tag(await late)).toBe("alex:3");
  // At its own revision, but older than SNAPSHOT_MAX_AGE_MS: a new job.
  clock += SNAPSHOT_MAX_AGE_MS + 1;
  const aged = snapshots.take(job());
  await settle();
  expect(pending).toHaveLength(4);
  boundary = clock + 10;
  answer(pending[3]!);
  expect(tag(await aged)).toBe("alex:3");
  expect(tag(await snapshots.take(job()))).toBe("alex:3");
  // Past its clock boundary (a lease or hold ending): a new job, even at the same revision.
  clock = boundary;
  const past = snapshots.take(job());
  await settle();
  expect(pending).toHaveLength(5);
  pending[4]!.resolve({ ...{ revision: "v1:3", now: new Date(clock).toISOString(), placement: "p0", keys: [], counts: [], summary: [] }, expiresAt: clock + 1000, pages: [{ tag: "alex:3:after" } as never] });
  expect(tag(await past)).toBe("alex:3:after");
});

test("a revision moving fast never piles up jobs: at most two per key, and a request waits for the newest it may take", async () => {
  const { snapshots, pending, answer } = world();
  const asks: Promise<WorkSnapshot | null>[] = [];
  for (let i = 0; i < 20; i++) { revision++; asks.push(snapshots.take(job())); await settle(); }
  expect(pending.length).toBeLessThanOrEqual(2);
  // Answer each job as it starts, watching that never more than two run, until every request is answered.
  let answered = 0, settledAll = false;
  void Promise.all(asks).then(() => { settledAll = true; });
  for (let turn = 0; turn < 100 && !settledAll; turn++) {
    expect(pending.length - answered).toBeLessThanOrEqual(2);
    while (answered < pending.length) answer(pending[answered++]!);
    await settle();
  }
  const got = await Promise.all(asks);
  // Each request either received a snapshot read at its own revision or one before, or read for itself (null).
  got.forEach(snapshot => {
    if (snapshot !== null) expect(revision - Number(/:(\d+)$/.exec(tag(snapshot)!)![1])).toBeLessThanOrEqual(1);
  });
  expect(got.filter(one => one !== null).length).toBeGreaterThan(0);
});

test("a job that failed answers null (the page reads for itself) and is not kept", async () => {
  const { snapshots, pending, answer } = world();
  const failed = snapshots.take(job());
  pending[0]!.reject(new Error("worker gone"));
  expect(await failed).toBeNull();
  const next = snapshots.take(job());
  expect(pending).toHaveLength(2);
  answer(pending[1]!);
  expect(tag(await next)).toBe("alex:1");
});

test("a job that finished after the revision moved on by more than one is not pinned: the request waits for a newer one", async () => {
  const { snapshots, pending, answer } = world();
  const waiting = snapshots.take(job());
  revision = 5;
  answer(pending[0]!);
  await settle();
  expect(pending.map(one => one.revision)).toEqual([1, 5]);
  answer(pending[1]!);
  expect(tag(await waiting)).toBe("alex:5");
});

test("a read receipt never starts a speculative Work job or advances a saved answer", async () => {
  vi.useFakeTimers();
  try {
    const jobs: string[] = [];
    const snapshots = new WorkSnapshots({ current: () => `v1:${revision}`, expiresAt: () => boundary }, () => new Date(clock),
      async one => {
        jobs.push(`v1:${revision}`);
        return { revision: `v1:${revision}`, expiresAt: boundary, now: one.now, placement: "p0", keys: [], counts: [], summary: [], pages: [] };
      }, { onlyReceipts: (from, to) => from === 1 && to === 4 });
    opened.push(snapshots);
    await snapshots.take(job());
    revision = 4;
    await vi.advanceTimersByTimeAsync(100);
    expect(jobs).toEqual(["v1:1"]);
    expect((await snapshots.take(job(), true))?.revision).toBe("v1:4");
    revision++;
    await vi.advanceTimersByTimeAsync(100);
    expect(jobs).toEqual(["v1:1", "v1:4", "v1:5"]);
  } finally { vi.useRealTimers(); }
});

test("a key asked for recently is read again on a worker when the revision moves, once per revision", async () => {
  const { snapshots, pending, answer } = world(5);
  const first = snapshots.take(job()); answer(pending[0]!); await first;
  revision = 2;
  for (let look = 0; look < 400 && pending.length < 2; look++) await new Promise(resolve => setTimeout(resolve, 5)); // guard: bound poll interval; the job the watch starts is the fact waited on
  expect(pending.map(one => one.revision)).toEqual([1, 2]);
  await new Promise(resolve => setTimeout(resolve, 50)); // guard: bound ten looks of the watch, none of which may start another job
  expect(pending).toHaveLength(2);
  answer(pending[1]!);
  await settle();
  // The next visit takes it at once, at its own revision.
  expect(tag(await snapshots.take(job()))).toBe("alex:2");
  expect(pending).toHaveLength(2);
});

test("on a worker's read-only connection, one visit's chrome and pages build the projection exactly once", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { openStore, openStoreReadOnly } = await import("./store.js");
  const { seedWireWorld, WIRE_NOW } = await import("../test/wire-world.js");
  const { readSnapshot } = await import("./work-snapshots.js");
  const root = mkdtempSync(join(tmpdir(), "so-snapshot-once-"));
  try {
    const writer = openStore(join(root, "orders.db"));
    const world = seedWireWorld(writer, root, { tasks: 60 });
    writer.close();
    const reader = openStoreReadOnly(join(root, "orders.db"))!;
    reader.handle.exec("PRAGMA temp_store=MEMORY");
    const statements: string[] = [];
    const db = reader.handle as unknown as { prepare(sql: string): unknown };
    const prepare = db.prepare.bind(db);
    db.prepare = (sql: string) => { statements.push(sql); return prepare(sql); };
    const access = { principal: "operator" as const, repos: null, includeUnplaced: true, viewer: "alex" };
    const snapshot = readSnapshot(reader, { now: WIRE_NOW.toISOString(), chrome: { access, actor: "alex", projects: world.repos.map(path => ({ path, name: path })), evidenceRoot: world.evidenceRoot },
      pages: [{ access, options: { view: "needs-you", limit: 40, root: world.evidenceRoot } }, { access, options: { view: "running", limit: 6, root: world.evidenceRoot } }, { kind: "states", access, options: {} }] });
    expect(snapshot.pages.every(page => page !== null)).toBe(true);
    expect(snapshot.counts).not.toBeNull();
    // The projection is materialized once (a temp table) and every read reads that copy, never the projection again.
    expect(statements.filter(sql => sql.startsWith("CREATE TEMP TABLE"))).toHaveLength(1);
    expect(statements.filter(sql => !sql.startsWith("CREATE TEMP TABLE") && sql.includes("lineage(ref_id,root_ref,depth)"))).toEqual([]);
    reader.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 120_000);

test("each address of one reader is its own snapshot (its own pages); another reader's never serves it", async () => {
  const { snapshots, pending, answer } = world();
  const home = job(), chat: SnapshotJob = { ...job(), pages: [{ access: home.pages[0]!.access, options: { view: "all", limit: 100 } }] };
  const first = snapshots.take(home); answer(pending[0]!); await first;
  const second = snapshots.take(chat);
  expect(pending).toHaveLength(2);
  expect(pending[1]!.job.pages.map(one => one.options.view)).toEqual(["all"]);
  answer(pending[1]!);
  expect((await second)?.keys).toHaveLength(1);
  const robin = snapshots.take({ ...home, chrome: { ...home.chrome!, actor: "robin" } });
  expect(pending).toHaveLength(3);
  answer(pending[2]!);
  expect(tag(await robin)).toBe("robin:1");
});

test("a full cache never drops a key whose jobs still run: revisiting it joins them, never a third job", async () => {
  const { snapshots, pending, answer } = world();
  const first = snapshots.take(job("k0"));
  revision = 3;
  const second = snapshots.take(job("k0"));
  await settle();
  expect(pending.filter(one => one.job.chrome?.actor === "k0")).toHaveLength(2);
  // Fill the cache past its size with other readers, each answered at once.
  for (let i = 1; i <= MAX_KEYS; i++) { const ask = snapshots.take(job(`k${i}`)); answer(pending.at(-1)!); await ask; }
  // k0 again, at a newer revision: its two running jobs still count; no third starts.
  revision = 9;
  const third = snapshots.take(job("k0"));
  await settle();
  expect(pending.filter(one => one.job.chrome?.actor === "k0")).toHaveLength(2);
  expect(await third).toBeNull();
  void first; void second;
});

test("completed lists share the snapshot capacity and never take a running job's slot", async () => {
  const { snapshots, pending, answer } = world();
  const list = { ...job(), work: { kind: "list" } as never };
  const visit = () => snapshots.beginList(list, ["alex"], () => 1)!;
  const result: WorkSnapshot = { revision: "v1:1", placement: "p0", expiresAt: boundary, reuseUntil: boundary,
    now: list.now, keys: [], counts: [], summary: [], pages: [], work: { kind: "list" } as never };
  const active = Array.from({ length: MAX_KEYS }, (_, i) => snapshots.take(job(String(i))));
  visit().keep?.(result);
  expect(visit().hit).toBeUndefined();
  for (const one of pending) answer(one);
  await Promise.all(active);
  visit().keep?.(result);
  expect(visit().hit).toEqual(result);
  expect(visit().hit).not.toBe(result);
  revision++;
  expect(visit().hit).toBeUndefined();
  expect(pending).toHaveLength(MAX_KEYS);
});

test("one revision behind is never taken once a task moved between projects (the placement revision moved)", async () => {
  const { snapshots, pending, answer } = world();
  const first = snapshots.take(job("pat", ["/a"])); answer(pending[0]!); await first;
  // A task moves from /a to /b: the workspace revision and the placement revision both move.
  revision = 2; placement = 1;
  const after = snapshots.take(job("pat", ["/a"]));
  await settle();
  expect(pending).toHaveLength(2);
  answer(pending[1]!);
  expect(tag(await after)).toBe("pat:2");
  // An ordinary write (no placement change): one behind is taken again.
  revision = 3;
  expect(tag(await snapshots.take(job("pat", ["/a"])))).toBe("pat:2");
});

test("Result waits for the exact revision even when the sidebar could take one behind", async () => {
  const { snapshots, pending, answer } = world();
  const first = snapshots.take(job(), true);
  revision++;
  answer(pending[0]!);
  await settle();
  expect(pending).toHaveLength(2);
  answer(pending[1]!);
  expect(tag(await first)).toBe("alex:2");
  expect(tag(await snapshots.take(job(), true))).toBe("alex:2");
  expect(pending).toHaveLength(2);
});

test("interactive take() promotes a queued background refresh instead of waiting on a background lane", async () => {
  const fgPending: Pending[] = [];
  const bgPending: (Pending & { promoted: boolean; signal: AbortSignal })[] = [];
  const snapshots = new WorkSnapshots(
    { current: () => `v1:${revision}`, expiresAt: () => boundary, placement: () => `p${placement}` },
    () => new Date(clock),
    one => new Promise((resolve, reject) => fgPending.push({ job: one, resolve, reject, revision, placement })),
    {
      watchMs: 0,
      readBackground: (one, signal) => {
        let entry!: Pending & { promoted: boolean; signal: AbortSignal };
        const promise = new Promise<WorkSnapshot>((resolve, reject) => {
          entry = { job: one, resolve, reject, revision, placement, promoted: false, signal };
          bgPending.push(entry);
        });
        return { promise, promote: () => { entry.promoted = true; return true; } };
      },
    },
  );
  opened.push(snapshots);
  const answer = (one: Pending, tagValue = "") => one.resolve({
    revision: `v1:${one.revision}`, expiresAt: boundary, now: one.job.now, placement: `p${one.placement}`,
    keys: [], counts: [], summary: [], pages: [{ tag: `${one.job.chrome?.actor}:${one.revision}${tagValue}` } as never],
  });

  const first = snapshots.take(job());
  answer(fgPending[0]!);
  expect(tag(await first)).toBe("alex:1");

  // One revision behind returns lagged rev 1 and triggers a proactive background refresh at rev 2.
  revision = 2;
  expect(tag(await snapshots.take(job()))).toBe("alex:1");
  expect(bgPending).toHaveLength(1);
  expect(bgPending[0]!.promoted).toBe(false);

  // Foreground take() at rev 3 promotes the background flight in-place instead of starting a duplicate job.
  revision = 3;
  const foreground = snapshots.take(job());
  await settle();
  expect(bgPending[0]!.promoted).toBe(true);
  expect(fgPending).toHaveLength(1);
  answer(bgPending[0]!);
  expect(tag(await foreground)).toBe("alex:2");
});

test("when a background refresh cannot be promoted, interactive take() cancels it and starts a bounded interactive flight", async () => {
  const fgPending: Pending[] = [];
  const bgPending: (Pending & { signal: AbortSignal })[] = [];
  const snapshots = new WorkSnapshots(
    { current: () => `v1:${revision}`, expiresAt: () => boundary, placement: () => `p${placement}` },
    () => new Date(clock),
    one => new Promise((resolve, reject) => fgPending.push({ job: one, resolve, reject, revision, placement })),
    {
      watchMs: 0,
      readBackground: (one, signal) => ({
        promise: new Promise<WorkSnapshot>((resolve, reject) => {
          bgPending.push({ job: one, resolve, reject, revision, placement, signal });
        }),
        promote: () => false,
      }),
    },
  );
  opened.push(snapshots);
  const answer = (one: Pending) => one.resolve({
    revision: `v1:${one.revision}`, expiresAt: boundary, now: one.job.now, placement: `p${one.placement}`,
    keys: [], counts: [], summary: [], pages: [{ tag: `${one.job.chrome?.actor}:${one.revision}` } as never],
  });

  const first = snapshots.take(job());
  answer(fgPending[0]!);
  await first;

  revision = 2;
  expect(tag(await snapshots.take(job()))).toBe("alex:1");
  expect(bgPending).toHaveLength(1);
  expect(bgPending[0]!.signal.aborted).toBe(false);

  // Foreground take() at rev 3 sees promote() === false: aborts the stuck background flight and starts an interactive one.
  revision = 3;
  const foreground = snapshots.take(job());
  await settle();
  expect(bgPending[0]!.signal.aborted).toBe(true);
  expect(fgPending).toHaveLength(2);
  // Resolving only the interactive flight (background stays unsettled) completes the foreground request immediately.
  answer(fgPending[1]!);
  expect(tag(await foreground)).toBe("alex:3");
});
