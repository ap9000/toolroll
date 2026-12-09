/**
 * The daily storage sweep: one worker takes each day, every part runs whatever another did, a failure brings the next
 * sweep forward, and what it did is saved for `toolroll storage` and Settings → Storage. All sweep logic executes in
 * Rust (`toolroll-engine sweep`); unit tests keep it off unless a test turns it on.
 */
import { afterAll, afterEach, beforeEach, expect, test } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageChannel } from "node:worker_threads";
import { openStore, type Store } from "./store.js";
import { register } from "./runner.js";
import { liveProvidersBuffer, ownedCountsBuffer, run } from "./exec.js";
import { hostDispatchWorker, runOperate } from "./operate.js";
import { resolveEngineBinary } from "./engine-launch.js";
import type { FromDispatchWorker } from "./dispatch-worker.js";
import { WorktreePool } from "./worktree.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FormToken } from "./browser/ui/index.js";
import { SettingsAreaPageView } from "./browser/views/settings-pages-view.js";
import { buildStorageSections } from "./server/settings.js";
import type { CheckoutPlan } from "./checkout-cleanup.js";
import { COMPLETION_ACTION } from "./result-completion.js";
import { linkInto, sharedCopies } from "./shared-deps.js";
import { lastSweep, nextSweepAt, RETRY_MS, saveSweep, executeSweep, sweepStorage, sweepWords, SWEEP_EVERY_MS, type SweepDeps, type SweepPart, type SweepRecord } from "./storage-sweep.js";
import { idleStorageSweep, type SweepSchedule } from "./storage-sweep-schedule.js";
import { registerRunner } from "../test/tick-kit.js";

const dailyStorageSweep = (store: Store, deps: SweepDeps, now: () => Date, owner: object = {}) =>
  idleStorageSweep(store, { owner, ...deps }, now);

const DAY = 86_400_000;
let dir: string, file: string, store: Store, temp: string;
const before = process.env["TOOLROLL_STORAGE_SWEEP"];
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-sweep-")));
  file = join(dir, "orders.db");
  temp = join(dir, "tmp");
  mkdirSync(temp);
  store = openStore(file);
  // On for these tests: they sweep only their own folders.
  delete process.env["TOOLROLL_STORAGE_SWEEP"];
});
const spawned: number[] = [];
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const pid of spawned.splice(0)) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  if (before === undefined) delete process.env["TOOLROLL_STORAGE_SWEEP"]; else process.env["TOOLROLL_STORAGE_SWEEP"] = before;
  try { store.close(); } catch { /* closed by the test */ }
  rmSync(dir, { recursive: true, force: true });
});

/** A repository on `main` with one empty commit, copied from one made per file rather than two git spawns per use. */
let mainTemplate: string | null = null;
async function initMain(into: string): Promise<void> {
  if (mainTemplate === null) {
    const made = mkdtempSync(join(tmpdir(), "so-sweep-main-"));
    for (const args of [["init", "-q", "-b", "main"], ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "first"]]) await run("git", args, { cwd: made });
    mainTemplate = made;
  }
  cpSync(mainTemplate, into, { recursive: true });
}
afterAll(() => { if (mainTemplate !== null) rmSync(mainTemplate, { recursive: true, force: true }); });

/** Leftover test folders: `stale` untouched for two days, one fresh, one not a test's. */
function leftovers(stale: number): string[] {
  const old = new Date(Date.now() - 2 * DAY);
  const made: string[] = [];
  for (let at = 0; at < stale; at++) {
    const path = join(temp, `so-route-cli-${at}`);
    mkdirSync(path);
    writeFileSync(join(path, "db.sqlite"), "x");
    utimesSync(join(path, "db.sqlite"), old, old);
    utimesSync(path, old, old);
    made.push(path);
  }
  mkdirSync(join(temp, "no-wt-fresh"));
  mkdirSync(join(temp, "someone-elses"));
  utimesSync(join(temp, "someone-elses"), old, old);
  return made;
}

const deps = (more: Partial<SweepDeps> = {}): SweepDeps => ({ databaseFile: file, pool: null, tempRoots: [temp], ...more });

test("once a day, one worker takes the sweep; it removes stale test temp folders by itself and saves what it did", async () => {
  const stale = leftovers(3);
  const t0 = new Date();
  const first = await dailyStorageSweep(store, deps(), () => t0);
  expect(first).not.toBeNull();
  expect(first!.parts.find(one => one.kind === "test temp")).toMatchObject({ count: 3, failed: 0 });
  for (const path of stale) expect(existsSync(path)).toBe(false);
  expect(readdirSync(temp).sort()).toEqual(["no-wt-fresh", "someone-elses"]);
  // The same day: nobody's to take.
  expect(await dailyStorageSweep(store, deps(), () => new Date(t0.getTime() + DAY - 1))).toBeNull();
  expect(nextSweepAt(store)).toBe(new Date(t0.getTime() + SWEEP_EVERY_MS).toISOString());
  // Saved, and in the ledger.
  expect(lastSweep(store)).toMatchObject({ at: t0.toISOString(), source: "automatic", actor: "worker" });
  expect(sweepWords(lastSweep(store)!.parts)).toBe("Removed 3 test temp folders.");
  expect(store.actionLedger({ repos: null }).find(one => one.action === "storage sweep")).toMatchObject({ outcome: "removed", source: "policy", detail: "Removed 3 test temp folders." });
  // The next day it runs again; nothing due is said so (the fresh folder was touched that day).
  const nextDay = new Date(t0.getTime() + DAY);
  utimesSync(join(temp, "no-wt-fresh"), nextDay, nextDay);
  const next = await dailyStorageSweep(store, deps(), () => nextDay);
  expect(sweepWords(next!.parts)).toBe("Nothing was due.");
});

test("two workers on the same database: exactly one sweeps the day", async () => {
  leftovers(1);
  const other = openStore(file);
  try {
    const at = new Date();
    const both = await Promise.all([dailyStorageSweep(store, deps(), () => at, {}), dailyStorageSweep(other, deps(), () => at, {})]);
    expect(both.filter(one => one !== null)).toHaveLength(1);
    expect(store.handle.prepare("SELECT COUNT(*) AS n FROM storage_sweep").get()!["n"]).toBe(1);
  } finally { other.close(); }
});

test("turned off, the worker never sweeps", async () => {
  const stale = leftovers(1);
  process.env["TOOLROLL_STORAGE_SWEEP"] = "off";
  expect(await dailyStorageSweep(store, deps(), () => new Date())).toBeNull();
  expect(existsSync(stale[0]!)).toBe(true);
  expect(nextSweepAt(store)).toBeNull();
});

test("a part that fails is said, the others still run, and the next sweep comes an hour later", async () => {
  const stale = leftovers(1);
  const staged = stages(["browser-only", 10]);
  expect(existsSync(staged)).toBe(true);
  const at = new Date();
  const swept = await dailyStorageSweep(store, deps(), () => at);
  expect(swept!.parts.find(one => one.kind === "runtimes")).toMatchObject({
    count: 0,
    problem: "kept every staged runtime: no staged runtime is in use, so which one runs now is unknown",
  });
  expect(existsSync(stale[0]!)).toBe(false);
  expect(sweepWords(swept!.parts)).toBe("Removed 1 test temp folder. Couldn't check staged runtimes.");
  expect(store.actionLedger({ repos: null }).find(one => one.action === "storage sweep")).toMatchObject({ outcome: "partial" });
  expect(await dailyStorageSweep(store, deps(), () => new Date(at.getTime() + RETRY_MS - 1))).toBeNull();
  expect(await dailyStorageSweep(store, deps(), () => new Date(at.getTime() + RETRY_MS))).not.toBeNull();
});

test("extra staged runtimes are swept; with no runtime in use, every runtime stays and the sweep says why", async () => {
  const staged = join(dir, "staged-upgrades");
  for (const [name, age] of [["browser-0", 12], ["browser-a", 9], ["browser-b", 5], ["browser-c", 1]] as const) {
    mkdirSync(join(staged, name, "runtime", "dist"), { recursive: true });
    writeFileSync(join(staged, name, "runtime", "dist", "cli.js"), "// cli\n");
    const when = new Date(Date.now() - age * DAY).toISOString();
    writeFileSync(join(staged, name, "deployment.json"), JSON.stringify({ phase: "deployed", deployedAt: when }));
  }
  const emptyHome = join(dir, "empty-home");
  mkdirSync(emptyHome, { recursive: true });
  const refused = await executeSweep(store, deps({ home: emptyHome, pathEnv: "/usr/bin:/bin" }), () => new Date());
  expect(refused.parts.find(one => one.kind === "runtimes")).toMatchObject({ count: 0, problem: "kept every staged runtime: no staged runtime is in use, so which one runs now is unknown" });
  // Point ~/.local/bin/toolroll at browser-b so Rust's fresh discovery identifies browser-b as live.
  mkdirSync(join(emptyHome, ".local", "bin"), { recursive: true });
  symlinkSync(join(staged, "browser-b", "runtime", "dist", "cli.js"), join(emptyHome, ".local", "bin", "toolroll"));
  const swept = await executeSweep(store, deps({ home: emptyHome, pathEnv: "/usr/bin:/bin" }), () => new Date());
  // browser-b runs, browser-a was before it, browser-c is the newest.
  expect(swept.parts.find(one => one.kind === "runtimes")).toMatchObject({ count: 1, failed: 0, items: [join(realpathSync(staged), "browser-0")] });
  expect(readdirSync(staged).sort()).toEqual(["browser-a", "browser-b", "browser-c"]);
});

test("a one-shot reconcile neither claims nor loses the sweep; the service's own pass sweeps it, and toolroll storage shows what, when and why", async () => {
  const repo = join(dir, "repo");
  await initMain(repo);
  store.close();
  const token = registerRunner(file, "builder-1", repo, new Date());
  const stale = leftovers(2);
  let done = false;
  const options = { databaseFile: file, evidenceRoot: join(dir, "evidence"), tempRoots: [temp], shouldStop: () => done };
  let lines: string[] = [];
  const cli = async (command: string, argv: string[]) => { lines = []; const code = await runOperate(command, argv, line => { lines.push(line); }, options); return { code, out: lines.join("\n") }; };
  const empty = await cli("storage", []);
  expect(empty.out).toContain("Not swept yet.");
  expect(empty.out).toContain("Automatic sweep: waiting: no Toolroll service running.");
  // A one-shot reconcile exits before a background sweep would finish: it leaves the sweep, unclaimed, to the service.
  const pass = await cli("reconcile", ["--repo", repo, "--pool", join(dir, "worktrees"), "--json"]);
  expect(pass.code).toBe(0);
  expect(JSON.parse(pass.out).storageSweep).toBeNull();
  store = openStore(file);
  expect(store.serviceCursor("storage-sweep")).toBe(0);
  expect(lastSweep(store)).toBeNull();
  store.close();
  for (const path of stale) expect(existsSync(path)).toBe(true);
  // The long-lived service's pass claims it on the Rust engine and saves what it did; stop once the sweep is saved.
  const observer = openStore(file);
  options.shouldStop = () => {
    if (!done && lastSweep(observer) !== null) done = true;
    return done;
  };
  let watch: { code: number; out: string };
  try {
    watch = await cli("watch", ["--runner", "builder-1", "--token", token, "--repo", repo, "--pool", join(dir, "worktrees"),
      "--tick-every", "3600000", "--bridge-every", "3600000", "--reconcile-every", "25", "--json"]);
  } finally {
    observer.close();
  }
  expect(watch.code, watch.out).toBe(0);
  store = openStore(file);
  expect(lastSweep(store)?.parts.find(one => one.kind === "test temp")).toMatchObject({ count: 2 });
  store.close();
  for (const path of stale) expect(existsSync(path)).toBe(false);
  const shown = await cli("storage", []);
  expect(shown.out).toMatch(/Last swept .+ automatically: Removed 2 test temp folders\./);
  // The service has stopped, so the next sweep says what it waits for.
  expect(shown.out).toContain("Automatic sweep: waiting: no Toolroll service running.");
  expect(shown.out).toContain(`  ${stale[0]}`);
  const json = JSON.parse((await cli("storage", ["--json"])).out) as { sweep: { last: { source: string; parts: SweepPart[] }; schedule: SweepSchedule } };
  expect(json.sweep.last.source).toBe("automatic");
  expect(json.sweep.last.parts.map(one => one.kind)).toEqual(["test temp", "orphans", "checkouts", "runtimes", "dependencies", "check history"]);
  expect(json.sweep.schedule).toMatchObject({ state: "no-service", busy: null });
  expect(Date.parse(json.sweep.schedule.nextAt!)).toBeGreaterThan(Date.now());
  // A later one-shot pass doesn't sweep again either.
  const again = JSON.parse((await cli("reconcile", ["--repo", repo, "--pool", join(dir, "worktrees"), "--json"])).out) as { storageSweep: unknown };
  expect(again.storageSweep).toBeNull();
  store = openStore(file);
});

/** Deploys' stages, `[name, age in days]`, each finished. */
function stages(...made: [string, number][]): string {
  const staged = join(dir, "staged-upgrades");
  for (const [name, age] of made) {
    mkdirSync(join(staged, name, "runtime", "dist"), { recursive: true });
    writeFileSync(join(staged, name, "runtime", "dist", "cli.js"), "setInterval(() => {}, 1000);\n");
    writeFileSync(join(staged, name, "deployment.json"), JSON.stringify({ phase: "deployed", deployedAt: new Date(Date.now() - age * DAY).toISOString() }));
  }
  return staged;
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** Spawn a genuine orphan (`ppid === 1`) working in `cwd` by double-forking through a short-lived node helper. */
function spawnOrphanSleeper(cwd: string): number {
  const out = execFileSync(
    process.execPath,
    ["-e", "const { spawn } = require('node:child_process'); const c = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' }); process.stdout.write(String(c.pid)); c.unref();"],
    { cwd, encoding: "utf8" },
  ).trim();
  const pid = Number(out);
  spawned.push(pid);
  return pid;
}

/**
 * Oct 10 and Oct 12: the daily sweep ran while builds ran, and they ended (interrupted) the moment it finished. A run
 * here uses one of each thing the sweep removes: a stale-looking test temp folder its process works in, which links a
 * shared dependency install unused for a week; an extra staged runtime its process runs from; and its checkout, with a
 * leftover server in it. While the run is open nothing of it goes and nothing stops; once only its lease stands, the
 * checkout and the server stay; once that is let go too, the next sweep removes and stops all of it.
 */
test("a Rust storage sweep while a build runs leaves everything the build uses; the next sweep after it ends removes it", async () => {
  const repo = join(dir, "repo");
  await initMain(repo);
  register(store, { name: "builder-1", host: "test", now: new Date() });
  const pool = new WorktreePool(store, { root: join(dir, "worktrees") });
  const old = new Date(Date.now() - 2 * DAY);
  // The build: its task, its leased checkout, its open run and its lease.
  store.createTask({ id: "live", title: "live" }, old);
  const ref = store.refFor("built-in", "live").id;
  store.placeTask(ref, repo);
  const leased = await pool.lease({ repo, branch: "toolroll/live", base: "main", runner: "builder-1", taskRef: ref, now: old });
  if (!leased.ok) throw new Error(leased.message);
  const checkout = leased.worktree.path;
  const runId = store.startRun({ taskRef: ref, leaseId: "l-live", runner: "builder-1", branch: "toolroll/live", worktree: checkout,
    route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" }, now: old });
  store.handle.prepare("INSERT INTO claim (lease_id, task_ref, lease_generation, runner, acquired_at, expires_at, heartbeat_at) VALUES ('l-live', ?, 1, 'builder-1', ?, ?, ?)")
    .run(ref, old.toISOString(), new Date(Date.now() + DAY).toISOString(), old.toISOString());
  // A shared install nobody linked for a week, linked from the folder the build's process works in.
  const depsDir = join(dir, "deps", "a".repeat(24));
  mkdirSync(join(depsDir, "node_modules", "left-pad"), { recursive: true });
  writeFileSync(join(depsDir, "ready.json"), JSON.stringify({ version: 1, repo, key: "a".repeat(24), lock: "x", node: "v22", setup: "s", tree: null, createdAt: old.toISOString() }));
  const work = join(temp, "so-build-work");
  mkdirSync(work);
  expect(linkInto(work, join(depsDir, "node_modules"))).toBe("link");
  const weekAgo = new Date(Date.now() - 8 * DAY);
  utimesSync(join(depsDir, "ready.json"), weekAgo, weekAgo);
  for (const one of [join(work, "node_modules"), work]) utimesSync(one, old, old);
  // Stages: browser-b runs the service (via ~/.local/bin/toolroll), browser-a was before it, browser-c is newest: browser-0 is extra.
  const staged = stages(["browser-0", 12], ["browser-a", 9], ["browser-b", 5], ["browser-c", 1]);
  const extraStage = join(realpathSync(staged), "browser-0");
  // The build's own witnessed process works in `work` and executes `extraStage`'s entry script;
  // a real orphan (`ppid === 1`) is left running in `checkout`.
  const buildChild = spawn(process.execPath, [join(extraStage, "runtime", "dist", "cli.js")], { cwd: work, detached: true, stdio: "ignore" });
  const build = buildChild.pid!;
  spawned.push(build);
  store.recordRunProcess(runId, build, new Date());
  const server = spawnOrphanSleeper(checkout);
  const home = join(dir, "synthetic-home");
  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  symlinkSync(join(staged, "browser-b", "runtime", "dist", "cli.js"), join(home, ".local", "bin", "toolroll"));
  const counts = (record: { parts: SweepPart[] }) => Object.fromEntries(record.parts.map(one => [one.kind, one.count]));
  const sweep = () => sweepStorage(store, { databaseFile: file, pool, tempRoots: [temp], actor: "test-operator", home, pathEnv: "/usr/bin:/bin", graceMs: 500 }, () => new Date());

  const during = await sweep();
  expect(counts(during)).toEqual({ "test temp": 0, orphans: 0, checkouts: 0, runtimes: 0, dependencies: 0, "check history": 0 });
  expect(during.parts.filter(one => one.failed > 0 || one.problem !== undefined)).toEqual([]);
  expect([work, depsDir, extraStage, checkout].map(existsSync)).toEqual([true, true, true, true]);
  expect([alive(build), alive(server)]).toEqual([true, true]);
  expect(store.getRun(runId)!.outcome).toBeNull();

  // The run ends and its task is complete; its lease still stands.
  const releasedAt = new Date(Date.now() + 5_000);
  store.finishRun(runId, { outcome: "built", now: releasedAt });
  process.kill(build, "SIGTERM");
  await expect.poll(() => alive(build)).toBe(false);
  expect((await pool.release(checkout, releasedAt)).ok).toBe(true);
  store.setTaskState("live", "done", releasedAt);
  store.recordAction({ at: releasedAt.toISOString(), actor: "operator:alex", repo, taskId: "live", runId, action: COMPLETION_ACTION, outcome: "a".repeat(64), source: "work" });
  const leaseOnly = await sweep();
  expect(counts(leaseOnly)).toEqual({ "test temp": 1, orphans: 0, checkouts: 0, runtimes: 1, dependencies: 1, "check history": 0 });
  expect([work, depsDir, extraStage, checkout].map(existsSync)).toEqual([false, false, false, true]);
  expect(alive(server)).toBe(true);

  // The lease is let go: the next sweep stops the orphan server and removes the checkout.
  store.handle.prepare("UPDATE claim SET released_at = ?, released_by = 'released' WHERE lease_id = 'l-live'").run(releasedAt.toISOString());
  const after = await sweep();
  expect(counts(after)).toMatchObject({ orphans: 1, checkouts: 1 });
  expect(existsSync(checkout)).toBe(false);
  expect(alive(server)).toBe(false);
  expect(sharedCopies(join(dir, "deps"))).toEqual([]);
  expect(lastSweep(store)).toMatchObject({ actor: "test-operator", parts: after.parts });
});

test("the runtime the CLI links point to stays, on PATH or not; another extra runtime still goes", async () => {
  const staged = stages(["browser-cli", 20], ["browser-0", 12], ["browser-a", 9], ["browser-b", 5], ["browser-c", 1]);
  const home = join(dir, "home");
  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  symlinkSync(join(staged, "browser-cli", "runtime", "dist", "cli.js"), join(home, ".local", "bin", "toolroll"));
  mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(
    join(home, "Library", "LaunchAgents", "com.toolroll.worker.plist"),
    `<plist><array><string>${join(staged, "browser-b", "runtime", "dist", "cli.js")}</string></array></plist>`,
  );
  // The worker's PATH (launchd's) doesn't have the link folder on it; Rust discovers both the LaunchAgent and ~/.local/bin/toolroll.
  const swept = await executeSweep(store, { databaseFile: file, pool: null, tempRoots: [temp], home, pathEnv: "/usr/bin:/bin" }, () => new Date());
  expect(swept.parts.find(one => one.kind === "runtimes")).toMatchObject({ count: 1, failed: 0, items: [join(realpathSync(staged), "browser-0")] });
  expect(readdirSync(staged).sort()).toEqual(["browser-a", "browser-b", "browser-c", "browser-cli"]);
});

test("a request supplying a narrower pathEnv or different home cannot hide a CLI runtime linked from a custom PATH dir", async () => {
  const staged = stages(["browser-custom-path", 20], ["browser-dead", 12], ["browser-a", 9], ["browser-b", 5], ["browser-c", 1]);
  const customBin = join(dir, "custom-bin");
  mkdirSync(customBin, { recursive: true });
  symlinkSync(join(staged, "browser-custom-path", "runtime", "dist", "cli.js"), join(customBin, "toolroll"));
  const callerHome = join(dir, "caller-home");
  mkdirSync(join(callerHome, ".local", "bin"), { recursive: true });
  symlinkSync(join(staged, "browser-b", "runtime", "dist", "cli.js"), join(callerHome, ".local", "bin", "toolroll"));

  const prevPath = process.env["PATH"];
  process.env["PATH"] = `${customBin}:${prevPath ?? "/usr/bin:/bin"}`;
  try {
    const swept = await executeSweep(store, { databaseFile: file, pool: null, tempRoots: [temp], home: callerHome, pathEnv: "/usr/bin:/bin" }, () => new Date());
    expect(swept.parts.find(one => one.kind === "runtimes")).toMatchObject({ count: 1, failed: 0, items: [join(realpathSync(staged), "browser-dead")] });
    expect(readdirSync(staged).sort()).toEqual(["browser-a", "browser-b", "browser-c", "browser-custom-path"]);
  } finally {
    if (prevPath === undefined) delete process.env["PATH"]; else process.env["PATH"] = prevPath;
  }
});

const plan = (more: Partial<CheckoutPlan> = {}): CheckoutPlan => ({ at: new Date().toISOString(), cleanup: "finished", idle: "14d", idleCount: 0, idleBytes: 0, manual: true, go: [], stay: [], count: 0, totalBytes: 0, freeBytes: 0, waitingReview: 0, withChanges: 0, ...more });
const part = (kind: SweepPart["kind"], count: number, more: Partial<SweepPart> = {}): SweepPart => ({ kind, count, bytes: 0, failed: 0, items: [], ...more });

test("Settings → Storage renders its sweep state hook, the swept paths, and honest failure text", () => {
  const view = (last?: { last: SweepRecord | null; off: boolean; schedule?: SweepSchedule }) => renderToStaticMarkup(
    createElement(
      FormToken.Provider,
      { value: "c".repeat(64) },
      createElement(SettingsAreaPageView, {
        view: {
          kind: "settings-area",
          group: "system",
          title: "Storage",
          lead: "Task folders on this computer, and cleaning them up.",
          back: "/settings/system",
          said: null,
          problem: null,
          jump: [],
          askedSection: null,
          sections: buildStorageSections(
            plan(),
            last ?? { last: null, off: true },
            { completed: 0, checkouts: 0, branches: 0, waiting: [] },
            "now",
          ),
        },
      }),
    ),
  );
  const schedule = (state: SweepSchedule["state"], more: Partial<SweepSchedule> = {}): SweepSchedule => ({ state, lastAt: null, nextAt: null, busy: null, ...more });
  const never = view({ last: null, off: false, schedule: schedule("no-service") });
  expect(never).toContain("Automatic sweep: waiting: no Toolroll service running.");
  const at = "2026-10-04T03:12:00.000Z";
  const normal = view({ last: { at, source: "automatic", actor: "worker", parts: [part("test temp", 104_990, { items: ["/tmp/so-route-cli-1"] }), part("orphans", 1, { items: ["node (4123), 4 days, in /state/worktrees/site/build-1"] }), part("checkouts", 2, { bytes: 600 * 1024 ** 2 })] }, off: false });
  expect(normal).toContain("node (4123), 4 days, in /state/worktrees/site/build-1");
  expect(normal).not.toContain('class="k-notice"');
  const failed = view({ last: { at, source: "automatic", actor: "worker", parts: [part("test temp", 3, { failed: 2 }), part("orphans", 0, { problem: "working folders couldn't be read: lsof could not list working folders" })] }, off: false });
  expect(failed).toContain('<p class="k-notice" role="alert">');
  expect(failed).toMatch(/Removed 3 test temp folders\. 2 couldn(?:'|&#x27;|&#39;)t be removed\. Couldn(?:'|&#x27;|&#39;)t check processes\./);
  expect(failed).toMatch(/Leftover processes: working folders couldn(?:'|&#x27;|&#39;)t be read/);
  expect(view(undefined)).toContain("Not swept yet.");
});

test("the last automatic sweep is never a manual cleanup", () => {
  saveSweep(store, { at: new Date().toISOString(), source: "manual", actor: "alex", parts: [part("checkouts", 0)] });
  expect(lastSweep(store, "automatic")).toBeNull();
  expect(lastSweep(store)).toMatchObject({ source: "manual", actor: "alex" });
});

test("fallback reconciliation without an active engine client returns immediately after launching a slow CLI sweep", async () => {
  const repo = join(dir, "repo");
  await initMain(repo);
  const realEngine = resolveEngineBinary();
  if (realEngine === null) throw new Error("toolroll-engine binary missing");

  const startedFile = join(dir, "sweep-starts.log");
  const sleeperPidFile = join(dir, "sweep-sleeper.pid");
  const wrapper = join(dir, "slow-engine-wrapper.sh");
  writeFileSync(
    wrapper,
    `#!/bin/sh
if [ "$1" = "sweep" ] && [ "$2" = "idle" ]; then
  echo "started" >> "${startedFile}"
  sleep 6 &
  spid=$!
  echo "$spid" > "${sleeperPidFile}"
  wait "$spid"
  echo "null"
  exit 0
fi
exec "${realEngine}" "$@"
`,
    "utf8",
  );
  chmodSync(wrapper, 0o755);

  const prevBin = process.env["TOOLROLL_ENGINE_BIN"];
  process.env["TOOLROLL_ENGINE_BIN"] = wrapper;
  const channel = new MessageChannel();
  hostDispatchWorker(channel.port2, {
    databaseFile: file,
    evidenceRoot: join(dir, "evidence"),
    telegramTokenFile: join(dir, "telegram.token"),
    engineActive: false,
    owned: ownedCountsBuffer(),
    liveProviders: liveProvidersBuffer(),
    admissionState: new SharedArrayBuffer(4096),
  });

  const waitMessage = (id: string, kind: "reconcile-gate" | "reconcile-after", limitMs: number): Promise<FromDispatchWorker> =>
    new Promise((resolveMsg, rejectMsg) => {
      const timer = setTimeout(() => { // guard: bound fail-fast ceiling so a blocking reconcile-after fails without hanging
        channel.port1.off("message", onMsg);
        rejectMsg(new Error(`timed out after ${limitMs}ms waiting for ${kind} (${id})`));
      }, limitMs);
      const onMsg = (msg: FromDispatchWorker) => {
        if (msg.type === kind && msg.id === id) {
          clearTimeout(timer);
          channel.port1.off("message", onMsg);
          resolveMsg(msg);
        }
      };
      channel.port1.on("message", onMsg);
    });

  try {
    const pass1Start = Date.now();
    const after1Promise = waitMessage("r1", "reconcile-after", 2_500);
    channel.port1.postMessage({
      type: "reconcile-pass",
      id: "r1",
      repo,
      flags: [["repo", repo], ["pool", join(dir, "worktrees")], ["json", true]],
      json: true,
      service: true,
      tempRoots: [temp],
    });
    const after1 = await after1Promise;
    expect(after1).toMatchObject({ type: "reconcile-after", id: "r1", ok: true });
    expect(Date.now() - pass1Start).toBeLessThan(2_500);

    // Wait briefly for the background CLI sweep wrapper to record its launch, then run pass 2:
    // pass 2 must also finish promptly and must NOT launch a duplicate overlapping sweep.
    await expect.poll(() => existsSync(startedFile)).toBe(true);
    const after2Promise = waitMessage("r2", "reconcile-after", 2_500);
    channel.port1.postMessage({
      type: "reconcile-pass",
      id: "r2",
      repo,
      flags: [["repo", repo], ["pool", join(dir, "worktrees")], ["json", true]],
      json: true,
      service: true,
      tempRoots: [temp],
    });
    const after2 = await after2Promise;
    expect(after2).toMatchObject({ type: "reconcile-after", id: "r2", ok: true });
    expect(readFileSync(startedFile, "utf8").trim().split("\n")).toHaveLength(1);
  } finally {
    channel.port1.postMessage({ type: "hard-stop" });
    channel.port1.close();
    channel.port2.close();
    if (prevBin === undefined) delete process.env["TOOLROLL_ENGINE_BIN"];
    else process.env["TOOLROLL_ENGINE_BIN"] = prevBin;
    if (existsSync(sleeperPidFile)) {
      const spid = Number(readFileSync(sleeperPidFile, "utf8").trim());
      if (Number.isInteger(spid) && spid > 1) {
        try { process.kill(spid, "SIGKILL"); } catch { /* already gone */ }
      }
    }
  }
});
