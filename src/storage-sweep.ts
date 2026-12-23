/**
 * The storage sweep: the plane cleans up after itself without anyone running a command. About once a day, when nothing
 * is running or waiting (storage-sweep-schedule.ts: one service takes it, the cursor moves in the same transaction),
 * it removes test temp folders nothing touched for a day (test-temp.ts), stops orphans Toolroll left running (orphan-sweep.ts), removes finished checkouts the cleanup
 * setting lets go (and, once, every finished task's checkout left behind before the rule counted archived, merged and superseded results) and idle ones past the idle limit (checkout-cleanup.ts), keeps the current, previous and newest staged runtimes (staged-runtimes.ts)
 * and removes shared dependency installs no checkout has used for a week (shared-deps.ts).
 *
 * Nothing live work uses goes (`liveWork`): while a run is open, a lease current or a checkout in use, each removal
 * and each signal first asks again whether that work uses the folder, and when its processes can't be read nothing
 * goes. Every scan and removal runs in a separate child: synchronous disk work must never delay the worker's lease
 * heartbeats (a lease lasts a minute). On Oct 12 the sweep starved those heartbeats and three builds ended interrupted half a second
 * after it finished. Once a run has ended, the next sweep removes what
 * it no longer uses.
 *
 * The everyday work stays where it happens: suites remove their own temp roots and processes, a run's processes stop
 * when it ends and a finished checkout goes on the worker's next pass. This is the net for what slipped through.
 *
 * The last part is rows, not disk: test results and flaky-test observations past their 180 days (check history).
 *
 * What each sweep did is saved (the latest few) and in the ledger: `toolroll storage` and Settings → Storage show it.
 * A clean-up by hand (`storage clean --yes`) is saved the same way. A part that failed, or had more than one pass
 * takes, brings the next sweep forward to an hour later; it still waits for nothing to be running.
 * `TOOLROLL_STORAGE_SWEEP=off` turns the automatic sweep off (the unit tests do, so a test never sweeps the machine
 * it runs on).
 */
import { realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { pruneCheckResults } from "./check-facts.js";
import { cleanCheckouts, cleanFinishedOnce, finishedOnceDone, onceFileFor, SWEEP_CHECKOUT_BUDGET_MS } from "./checkout-cleanup.js";
import { bytesWords, diskBytes, diskBytesCached, GIB, storageSizes, storageSizesFile, volumeFreeBytes } from "./storage.js";
import { pruneCiObservations } from "./flaky-ci.js";
import { pruneObservations } from "./flaky.js";
import { durationWords, locateProcesses, sweepOrphans, ownerRunning, type Located } from "./orphan-sweep.js";
import { processCensus, type ProcessRow } from "./run-closeout.js";
import { linkedKey, pruneUnusedShared, sharedDepsRoot, sharedUse, SHARED_UNUSED_MS } from "./shared-deps.js";
import { pruneStagedRuntimes, runtimesInUse, runtimeScriptPaths, stagePlan } from "./staged-runtimes.js";
import { checkoutLowDiskGb, localWitnessSql, type Store } from "./store.js";
import { processesInStrict } from "./stop-proof.js";
import { removeStaleTestTemp } from "./test-temp.js";
import { worktreeProcessOccupancy, type WorktreePool } from "./worktree.js";
import { evictWarmPool, WARM_SLOT_MAX_IDLE_MS } from "./warm-pool.js";
import { pruneStaleCheckoutResources } from "./checkout-resources.js";
import { runSweepChild, type SweepCompletion, type SweepExecutor } from "./storage-sweep-process.js";

export const SWEEP_CURSOR = "storage-sweep";
export const SWEEP_EVERY_MS = 86_400_000;
/** A sweep that failed somewhere, or left work for later, runs again this soon. */
export const RETRY_MS = 60 * 60_000;
/** Sweeps kept. */
const KEEP = 30;
/** Test temp folders one sweep removes at most (Oct 4 found 107,418). */
const TEMP_MAX = 20_000;
/** Paths saved per part, for the disclosure. */
const ITEMS_MAX = 20;

type SweepKind = "test temp" | "orphans" | "finished checkouts" | "checkouts" | "runtimes" | "dependencies" | "check history";
export type SweepPart = { kind: SweepKind; count: number; bytes: number; failed: number; more?: boolean; problem?: string; items: string[] };
export type SweepRecord = { at: string; source: "automatic" | "manual"; actor: string; parts: SweepPart[] };

export type SweepDeps = {
  databaseFile: string;
  pool: WorktreePool | null;
  tempRoots: readonly string[];
  actor?: string;
  /** Parent lifecycle only; never sent to the child. */
  owner?: object;
  census?: () => ProcessRow[];
  locate?: (pids: readonly number[]) => Map<number, Located>;
  inUse?: () => string[];
  scripts?: (pids: readonly number[]) => string[];
  graceMs?: number;
  /** Which processes run from inside each path. */
  cwds?: (paths: readonly string[]) => Map<string, number[]>;
  /** Free bytes on the checkouts volume (async fs.statfs by default; test seam). */
  freeBytes?: () => Promise<number | null>;
  /** True when the housekeeping thread measured free disk space below threshold via async fs.statfs. */
  lowDisk?: boolean;
};

export function storageSweepOff(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env["TOOLROLL_STORAGE_SWEEP"] ?? "").trim().toLowerCase() === "off";
}

export function sweepFailure(at: string, actor: string, withPool: boolean, reason: Exclude<SweepCompletion, { ok: true }>["reason"]): SweepRecord {
  const problem = reason === "timeout" ? "The sweep process exceeded its time limit; some cleanup may have completed. Cleanup will retry later."
    : reason === "stopped" ? "The sweep process was stopped; some cleanup may have completed. Cleanup will retry later."
    : "The sweep process did not return a valid result; some cleanup may have completed.";
  return { at, source: "automatic", actor, parts: sweepKinds(withPool).map(kind => ({ kind, count: 0, bytes: 0, failed: 0, items: [], problem })) };
}

/**
 * What live work uses now. Live work: an open run, a current (unexpired, unreleased) lease, or a checkout leased, held
 * by a process or whose task has either. It uses its checkouts, the shared install each links, and every folder its
 * open runs' processes (with their groups and what they started) run from. `where` says where the given processes run
 * from, or null when that can't be read: then `blind`, and everything stays. With nothing live, nothing is read from the OS.
 */
type LiveWork = { live: boolean; paths: string[]; blind: boolean };

function liveWork(store: Store, depsRoot: string, now: Date, where: (pids: readonly number[]) => string[] | null): LiveWork {
  const db = store.handle;
  const tasks = new Set<number>();
  const paths: string[] = [];
  for (const row of db.prepare("SELECT task_ref, worktree FROM run WHERE finished_at IS NULL").all()) {
    tasks.add(Number(row["task_ref"]));
    if (typeof row["worktree"] === "string" && row["worktree"] !== "") paths.push(row["worktree"]);
  }
  for (const row of db.prepare("SELECT task_ref FROM claim WHERE released_at IS NULL AND expires_at > ?").all(now.toISOString())) tasks.add(Number(row["task_ref"]));
  const pids = new Set<number>();
  for (const row of store.listWorktrees()) {
    let held: ReturnType<typeof worktreeProcessOccupancy>;
    try { held = worktreeProcessOccupancy(row.path); } catch { held = { held: true, by: 0 }; }
    if (row.releasedAt !== null && row.runner === null && !held.held && (row.taskRef === null || !tasks.has(row.taskRef))) continue;
    paths.push(row.path);
    if (held.held && held.by > 1) pids.add(held.by);
  }
  if (tasks.size === 0 && paths.length === 0) return { live: false, paths: [], blind: false };
  const local = localWitnessSql(db, "p");
  const witnessed = db.prepare(`SELECT p.pid AS pid FROM run_process p JOIN run r ON r.id = p.run
    WHERE r.finished_at IS NULL AND p.exited_at IS NULL AND p.pid IS NOT NULL AND ${local.sql}`).all(...local.params);
  for (const row of witnessed) pids.add(Number(row["pid"]));
  const from = pids.size === 0 ? [] : where([...pids].sort((a, b) => a - b));
  if (from === null) return { live: true, paths, blind: true };
  paths.push(...from);
  // A checkout (or a run's folder inside one) links its node_modules to a shared install: that install is in use.
  for (const path of [...paths]) {
    for (let at = resolve(path), hops = 0; hops < 32; at = dirname(at), hops++) {
      const key = linkedKey(at, depsRoot);
      if (key !== null) { paths.push(join(depsRoot, key)); break; }
      if (dirname(at) === at) break;
    }
  }
  return { live: true, paths, blind: false };
}

/** Where the processes run from, with their groups and every process under them; null when that can't be read. */
function processFolders(pids: readonly number[], census: () => ProcessRow[], locate: (pids: readonly number[]) => Map<number, Located>, scripts: (pids: readonly number[]) => string[]): string[] | null {
  try {
    const rows = census();
    const take = new Set(rows.filter(row => pids.includes(row.pid) || pids.includes(row.pgid)).map(row => row.pid));
    for (let grew = true; grew;) {
      grew = false;
      for (const row of rows) if (!take.has(row.pid) && take.has(row.ppid) && row.ppid > 1) { take.add(row.pid); grew = true; }
    }
    if (take.size === 0) return [];
    const located = locate([...take]);
    for (const pid of take) {
      if (located.get(pid)?.cwd !== undefined) continue;
      // A vanished process is fine. An unreadable live working folder is not evidence that it uses nothing.
      try { process.kill(pid, 0); return null; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") return null; }
    }
    return [...[...located.values()].flatMap(one => [one.cwd, one.exe]).filter((one): one is string => one !== undefined && one !== ""), ...scripts([...take])];
  } catch { return null; }
}

const forms = (path: string): string[] => {
  const out = [resolve(path)];
  try { out.push(realpathSync(path)); } catch { /* gone */ }
  return out;
};

/**
 * Whether live work uses `path`, asked again at every call, including process children. A cached process look
 * cannot protect a child launched between the pre-rename and post-rename guards. All this work is in the child.
 */
export function liveUse(store: Store, deps: SweepDeps, now: () => Date): (path: string) => boolean {
  const census = deps.census ?? (() => processCensus());
  const locate = deps.locate ?? locateProcesses;
  const where = (pids: readonly number[]) => processFolders(pids, census, locate, deps.scripts ?? (pids => runtimeScriptPaths(dirname(deps.databaseFile), pids)));
  return path => {
    const work = liveWork(store, sharedDepsRoot(deps.databaseFile), now(), where);
    if (!work.live) return false;
    if (work.blind) return true;
    const outer = forms(path);
    return work.paths.some(one => forms(one).some(inner => outer.some(base => inner === base || inner.startsWith(base + sep))));
  };
}

const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));

const capped = (items: readonly string[]) => items.slice(0, ITEMS_MAX);
const failure = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Parent side: no filesystem/process scans here. The executor seam is for deterministic unit tests only. */
export async function sweepStorage(store: Store, deps: SweepDeps, now: () => Date, execute: SweepExecutor = runSweepChild): Promise<SweepRecord> {
  const at = now().toISOString();
  const actor = deps.actor ?? "worker";
  const externalCheckpointer = deps.databaseFile !== ":memory:" && store.databaseFile() !== null && store.databaseFile() !== ":memory:" && !store.localCheckpointerActive();
  let record: SweepRecord;
  try {
    record = await execute({
      version: 1,
      databaseFile: deps.databaseFile,
      poolRoot: deps.pool?.root ?? null,
      tempRoots: [...deps.tempRoots],
      actor,
      at,
      ...(externalCheckpointer ? { disableCheckpointer: true } : {}),
    });
  } catch {
    // Never save child stdout, argv or exception text: those may contain private process inputs.
    record = sweepFailure(at, actor, deps.pool !== null, "failed");
  }
  return saveSweep(store, record);
}

function sweepKinds(withPool: boolean): SweepKind[] {
  return ["test temp", "orphans", ...(withPool ? ["checkouts" as const] : []), "runtimes", "dependencies", "check history"];
}

/** Child side (also a focused unit-test seam): every scan and removal, without saving the parent's result. */
export async function executeSweep(store: Store, deps: SweepDeps, now: () => Date): Promise<SweepRecord> {
  const actor = deps.actor ?? "worker";
  const read = deps.census ?? (() => processCensus());
  const parts: SweepPart[] = [];
  const spare = liveUse(store, deps, now);
  const part = async (kind: SweepKind, work: () => Promise<Omit<SweepPart, "kind">>) => {
    await nextTurn();
    try { parts.push({ kind, ...await work() }); } catch (error) { parts.push({ kind, count: 0, bytes: 0, failed: 0, problem: failure(error), items: [] }); }
  };

  await part("test temp", async () => {
    // A root whose owner still runs stays, however old it looks; with no process list, every owned root stays.
    let alive: (owner: { pid: number; startedAt: number }) => boolean = () => true;
    try { alive = ownerRunning(read()); } catch { /* owned roots stay */ }
    const done = await removeStaleTestTemp(deps.tempRoots, now(), { ownerAlive: alive, max: TEMP_MAX, spare });
    return { count: done.removed.length, bytes: 0, failed: done.failed.length, ...(done.more ? { more: true } : {}), items: capped(done.removed) };
  });

  await part("orphans", async () => {
    const done = await sweepOrphans(store, now, {
      actor, pool: deps.pool, tempRoots: deps.tempRoots, census: read, spare,
      ...(deps.locate === undefined ? {} : { locate: deps.locate }), ...(deps.graceMs === undefined ? {} : { graceMs: deps.graceMs }),
    });
    return {
      count: done.stopped.length, bytes: 0, failed: 0, ...(done.failed.length === 0 ? {} : { problem: done.failed.join("; ") }),
      items: capped(done.stopped.map(one => `${one.name} (${one.pid}), ${durationWords(one.ranMs)}, in ${one.where}`)),
    };
  });

  const cacheFile = deps.databaseFile === ":memory:" ? null : storageSizesFile(deps.databaseFile);
  if (deps.pool !== null) {
    if (cacheFile !== null) storageSizes.loadFrom(cacheFile);
    const pool = deps.pool;
    const occupied = (path: string) => { try { return (deps.cwds ?? processesInStrict)([path]).size > 0; } catch { return true; } };
    // Once: the finished tasks' checkouts left behind before archived, merged and superseded results counted as
    // finished, all of them (no AUTO_MAX), from a preview saved first; its full inventory is a file beside the database.
    // Skipped (automatic cleanup off), it saves only why; with nothing removed it adds no part; done, it never runs again.
    if (!finishedOnceDone(store)) {
      await nextTurn();
      try {
        const once = await cleanFinishedOnce(store, pool, now, { actor, spare, occupied, file: onceFileFor(deps.databaseFile) });
        if (once.removed.length > 0 || once.failed > 0) parts.push({ kind: "finished checkouts", count: once.removed.length, bytes: once.freed, failed: once.failed, items: capped(once.removed.map(one => one.path)) });
      } catch (error) { parts.push({ kind: "finished checkouts", count: 0, bytes: 0, failed: 0, problem: failure(error), items: [] }); }
    }
    await part("checkouts", async () => {
      // Idle, recorded/cancelled plan, superseded, and low-disk folders go here only: nothing records a person's shell or editor in one, so the OS is asked. Unreadable keeps it.
      const lowDiskGb = checkoutLowDiskGb(store);
      const lowDisk = lowDiskGb > 0 ? { thresholdBytes: lowDiskGb * GIB, freeBytes: deps.freeBytes ?? (() => volumeFreeBytes(pool.root)) } : undefined;
      await evictWarmPool(pool, now(), { maxAgeMs: WARM_SLOT_MAX_IDLE_MS, spare, occupied });
      await pruneStaleCheckoutResources(pool.root, { isOccupied: path => worktreeProcessOccupancy(path).held || occupied(path) });
      const done = await cleanCheckouts(store, pool, now, { manual: false, actor, spare, idle: { occupied }, ...(lowDisk === undefined ? {} : { lowDisk }), budgetMs: SWEEP_CHECKOUT_BUDGET_MS });
      return { count: done.removed.length, bytes: done.freed, failed: done.kept.filter(one => one.why === "git refused").length, ...(done.more ? { more: true } : {}), items: capped(done.removed.map(one => one.path)) };
    });
  }

  const stateDir = dirname(deps.databaseFile);
  if (deps.pool !== null && cacheFile !== null) {
    try {
      await diskBytesCached(store.listWorktrees().map(one => one.path), { cache: storageSizes, budgetMs: 60_000 });
      storageSizes.saveTo(cacheFile);
    } catch { /* best-effort cache refresh */ }
  }
  await part("runtimes", async () => {
    const inUse = deps.inUse ?? (() => runtimesInUse([], undefined, undefined, stateDir));
    const plan = stagePlan(stateDir, inUse(), now());
    const sizes = diskBytes(plan.go.map(one => one.path));
    const done = pruneStagedRuntimes(stateDir, now(), { inUse, spare });
    return {
      count: done.removed.length, bytes: done.removed.reduce((sum, path) => sum + (sizes.get(path) ?? 0), 0), failed: done.failed.length,
      ...(done.refused === null ? {} : { problem: `kept every staged runtime: ${done.refused}` }), items: capped(done.removed),
    };
  });

  await part("dependencies", async () => {
    const root = sharedDepsRoot(deps.databaseFile);
    const checkouts = () => store.listWorktrees().map(row => ({ path: row.path, repo: row.repo }));
    const candidates = sharedUse(root, checkouts()).filter(one => one.checkouts.length === 0 && now().getTime() - Date.parse(one.usedAt) > SHARED_UNUSED_MS);
    const sizes = diskBytes(candidates.map(one => one.dir));
    const done = await pruneUnusedShared(root, checkouts, now(), SHARED_UNUSED_MS, { spare });
    return { count: done.removed.length, bytes: done.removed.reduce((sum, one) => sum + (sizes.get(one.dir) ?? 0), 0), failed: done.failed.length, items: capped(done.removed.map(one => one.dir)) };
  });

  // Learning rows past their retention (docs/plans/learning-loops.md): the only DELETE on them. A lesson note's tallies
  // are written with each check and never pruned, so what they say doesn't change here.
  await part("check history", async () => {
    // A batch of PRUNE_BATCH rows per transaction, never the whole backlog in one (each transaction holds every other
    // process's writes behind it, and this child runs under the background I/O policy).
    let count = 0;
    for (const prune of [pruneCheckResults, pruneObservations, pruneCiObservations]) {
      for (;;) {
        const removed = store.transact(() => prune(store, now(), PRUNE_BATCH));
        count += removed;
        if (removed === 0) break;
        await nextTurn();
      }
    }
    return { count, bytes: 0, failed: 0, items: [] };
  });

  return { at: now().toISOString(), source: "automatic", actor, parts };
}

/** Save what a sweep or a clean-up by hand did (the latest few are kept), with one ledger entry saying it. */
export function saveSweep(store: Store, record: SweepRecord): SweepRecord {
  store.transact(() => {
    store.handle.prepare("INSERT INTO storage_sweep (at, source, actor, result) VALUES (?, ?, ?, ?)").run(record.at, record.source, record.actor, JSON.stringify(record.parts));
    store.handle.prepare("DELETE FROM storage_sweep WHERE id NOT IN (SELECT id FROM storage_sweep ORDER BY id DESC LIMIT ?)").run(KEEP);
  });
  const did = record.parts.some(one => one.count > 0);
  const failed = record.parts.some(one => one.failed > 0 || one.problem !== undefined);
  store.recordAction({ at: record.at, actor: record.actor, repo: null, taskId: null, runId: null, action: "storage sweep",
    outcome: failed ? "partial" : did ? "removed" : "nothing due", source: record.source === "automatic" ? "policy" : "request", detail: sweepWords(record.parts) });
  return record;
}

function parseParts(text: string): SweepPart[] {
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed.filter((one): one is SweepPart => typeof one === "object" && one !== null && typeof (one as SweepPart).kind === "string") : [];
  } catch { return []; }
}

/** The latest sweep (of `source`, or either), or null when there has been none. */
export function lastSweep(store: Store, source?: SweepRecord["source"]): SweepRecord | null {
  const row = store.handle.prepare(`SELECT at, source, actor, result FROM storage_sweep${source === undefined ? "" : " WHERE source = ?"} ORDER BY id DESC LIMIT 1`)
    .get(...(source === undefined ? [] : [source]));
  if (row === undefined) return null;
  return { at: String(row["at"]), source: row["source"] === "manual" ? "manual" : "automatic", actor: String(row["actor"]), parts: parseParts(String(row["result"])) };
}

/** When the next automatic sweep is due, or null when it is off. */
export function nextSweepAt(store: Store): string | null {
  if (storageSweepOff()) return null;
  const last = store.serviceCursor(SWEEP_CURSOR);
  return last === 0 ? null : new Date(last + SWEEP_EVERY_MS).toISOString();
}

const NOUNS: Record<SweepKind, [string, string]> = {
  "test temp": ["test temp folder", "test temp folders"],
  orphans: ["leftover process", "leftover processes"],
  "finished checkouts": ["finished task folder (one-time clean-up)", "finished task folders (one-time clean-up)"],
  checkouts: ["task folder", "task folders"],
  runtimes: ["staged runtime", "staged runtimes"],
  dependencies: ["unused dependency install", "unused dependency installs"],
  "check history": ["old test result", "old test results"],
};

/** What a part looks at, for "Couldn't check …". */
const CHECKED: Record<SweepKind, string> = { "test temp": "test temp folders", orphans: "processes", "finished checkouts": "finished task folders", checkouts: "task folders", runtimes: "staged runtimes", dependencies: "dependency installs", "check history": "old test results" };

function partWords(one: Pick<SweepPart, "kind" | "count">): string {
  return `${one.count.toLocaleString("en-US")} ${NOUNS[one.kind][one.count === 1 ? 0 : 1]}`;
}

function list(items: readonly string[]): string {
  return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** "Removed 120 test temp folders and 2 task folders, about 1.2 GB. Stopped 1 leftover process. 3 couldn't be removed." */
export function sweepWords(parts: readonly SweepPart[]): string {
  const removed = parts.filter(one => one.kind !== "orphans" && one.count > 0);
  const stopped = parts.find(one => one.kind === "orphans" && one.count > 0);
  const bytes = removed.reduce((sum, one) => sum + one.bytes, 0);
  const failed = parts.reduce((sum, one) => sum + one.failed, 0);
  const problems = parts.filter(one => one.problem !== undefined).map(one => one.kind);
  const said = [
    ...(removed.length === 0 ? [] : [`Removed ${list(removed.map(partWords))}${bytes > 0 ? `, about ${bytesWords(bytes)}` : ""}.`]),
    ...(stopped === undefined ? [] : [`Stopped ${partWords(stopped)}.`]),
    ...(failed === 0 ? [] : [`${failed} couldn't be removed.`]),
    ...(problems.length === 0 ? [] : [`Couldn't check ${list(problems.map(kind => CHECKED[kind]))}.`]),
  ];
  return said.length === 0 ? "Nothing was due." : said.join(" ");
}

/** The details a disclosure shows: each part's paths, problems and what's left for later, one line each. */
export function sweepDetails(parts: readonly SweepPart[]): string[] {
  const lines: string[] = [];
  for (const one of parts) {
    if (one.problem !== undefined) lines.push(`${NOUNS[one.kind][1][0]!.toUpperCase()}${NOUNS[one.kind][1].slice(1)}: ${one.problem}`);
    if (one.more === true) lines.push(`More ${NOUNS[one.kind][1]} are left for the next sweep.`);
    for (const item of one.items) lines.push(item);
    if (one.items.length > 0 && one.count > one.items.length) lines.push(`… and ${(one.count - one.items.length).toLocaleString("en-US")} more ${NOUNS[one.kind][1]}`);
  }
  return lines;
}

/** Rows one check-history pruning transaction removes at most. */
const PRUNE_BATCH = 500;
