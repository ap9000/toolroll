#!/usr/bin/env node
/**
 * The shadow run: an UNPUBLISHED build's worker role against this computer's real setup, before anything is released.
 *
 *   node scripts/shadow-run.mjs --build <worktree> --minutes N [--out <dir>] [--runner <name>] [--keep]
 *   node scripts/shadow-run.mjs --summarise <log>         the same block summary for any log (the live service.log)
 *
 * <worktree> is a checkout with `npm run build` done (dist/) and node_modules (a symlink to a shared one is fine).
 * The live database is found the way Toolroll finds it (TOOLROLL_DB, else the config folder), or --live-db names it.
 *
 * What it does:
 *   1. copies the live database through a READ-ONLY connection (sqlite3 `?mode=ro` + `.backup`) into a throwaway folder
 *      (--out, default the temp folder), with the saved project list and per-project concurrency beside it;
 *   2. inside the fence below, the candidate's own store opens the copy (its migrations run on the copy only) and takes
 *      over the live builder's name there exactly as a restarted `up` would (registerRunnerIfIdle, its holder treated as
 *      gone), bound to the same projects the live builder serves;
 *   3. starts `dist/up-role-child.js worker` inside the fence and hands it the start message `up` would (IPC): the real
 *      watch/worker code path, every real project's loop and build lane, on the real repositories, for N minutes;
 *   4. records each `event loop blocked for Xs (labels)` line the worker logs (the live worker's own monitor,
 *      loop-lag.ts) and summarises them: count, max, total, blocked seconds per minute, per label;
 *   5. stops the worker (the parent's stop, then its own process group, proven gone) and deletes the copy (--keep
 *      keeps it). The log and summary.json stay in the throwaway folder.
 *
 * The fence (macOS Seatbelt, the deploy check's approach: scripts/deploy-check.mjs, docs/plans/release-from-main.md C):
 *   - writes ONLY inside the throwaway folder (and /dev/null, /dev/tty, /dev/fd): the real repositories, the live
 *     config folder and database stay untouched (a git write, a new checkout or a cleanup there fails, as it should);
 *   - no network at all (no Telegram, no phone relay, no console, no agent API); Unix sockets only inside the folder;
 *   - reads: the throwaway folder, the build and its dependencies, node, the OS and git's toolchain, the real
 *     repositories and the live builder's checkouts folder; the person's secret folders and the live database are not
 *     readable at all (the copy is the only database the candidate can open);
 *   - no signal to any process outside the fence's own;
 *   - a throwaway HOME/XDG/TMPDIR and a PATH of approved tools only (isolated-env.mjs): no agent CLI, no credentials,
 *     so an agent launch fails at once instead of doing work; no port is opened (the worker role serves none).
 * Accident-proofing for a build the owner chose to try, not a sandbox against hostile code (AGENTS.md).
 * Only processes this script started are stopped: the worker's own process group, by its pid.
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SECRET_FOLDERS, SYSTEM_READS, fenced, stopGroup } from "./deploy-check.mjs";
import { assertIsolated, isolatedEnvironment } from "./isolated-env.mjs";

const sbString = value => `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const realOr = path => { try { return realpathSync(path); } catch { return null; } };
const ancestorsOf = path => { const out = []; for (let dir = dirname(path); ; dir = dirname(dir)) { out.push(dir); if (dir === dirname(dir)) return out; } };

/** `event loop blocked for 12.3s (a: launch, b: tick)` → { seconds, labels }, or null. */
export function parseBlock(line) {
  const match = /event loop blocked for (\d+(?:\.\d+)?)s \(([^)]*)\)/.exec(line);
  if (match === null) return null;
  return { seconds: Number(match[1]), labels: match[2] === "idle" ? ["idle"] : match[2].split(", ").map(one => one.trim()).filter(one => one !== "") };
}

/** The blocks' summary over `minutes`: count, max, total, per minute, and per label (a block counts for every label it
 * names; `byKind` folds the project away: "launch", "tick", "reconcile:gate"). */
export function summarise(blocks, minutes) {
  const total = blocks.reduce((sum, one) => sum + one.seconds, 0);
  const byLabel = {}, byKind = {};
  for (const block of blocks) {
    const kinds = new Set();
    for (const label of block.labels) {
      const kind = label.includes(": ") ? label.slice(label.indexOf(": ") + 2) : label;
      kinds.add(kind);
      const one = (byLabel[label] ??= { count: 0, seconds: 0, max: 0 });
      one.count += 1; one.seconds += block.seconds; one.max = Math.max(one.max, block.seconds);
    }
    for (const kind of kinds) {
      const one = (byKind[kind] ??= { count: 0, seconds: 0, max: 0 });
      one.count += 1; one.seconds += block.seconds; one.max = Math.max(one.max, block.seconds);
    }
  }
  const round = value => Math.round(value * 10) / 10;
  const tidy = table => Object.fromEntries(Object.entries(table).sort((a, b) => b[1].seconds - a[1].seconds).map(([key, one]) => [key, { count: one.count, seconds: round(one.seconds), max: one.max }]));
  return {
    minutes: round(minutes), count: blocks.length, max: blocks.reduce((most, one) => Math.max(most, one.seconds), 0), totalSeconds: round(total),
    blockedSecondsPerMinute: minutes > 0 ? round(total / minutes) : null, over5s: blocks.filter(one => one.seconds > 5).length,
    byKind: tidy(byKind), byLabel: tidy(byLabel),
  };
}

export function formatSummary(summary) {
  const lines = [
    `event loop blocks: ${summary.count} in ${summary.minutes} min (${summary.over5s} over 5 s); max ${summary.max}s; total ${summary.totalSeconds}s blocked = ${summary.blockedSecondsPerMinute ?? "?"} s per minute`,
    "by kind (a block counts for each kind it names):",
    ...Object.entries(summary.byKind).map(([kind, one]) => `  ${kind.padEnd(20)} ${String(one.count).padStart(4)} blocks  ${String(one.seconds).padStart(7)}s  max ${one.max}s`),
  ];
  return lines.join("\n");
}

/** The Seatbelt profile the shadow's processes run under (see the header). */
export function shadowFenceProfile({ root, checkout, repos, liveReads = [], liveDatabase, home = homedir(), node = process.execPath, toolchain = [] }) {
  const realRoot = realpathSync(root);
  const out = realpathSync(checkout);
  const ownCode = [out];
  const deps = realOr(join(out, "node_modules"));
  if (deps !== null && deps !== join(out, "node_modules")) ownCode.push(deps);
  const realRepos = repos.map(realOr).filter(one => one !== null);
  const realLive = liveReads.map(realOr).filter(one => one !== null);
  // Readable even inside a secret folder: the build (a release worktree may live there) and the live builder's checkouts.
  const inSecret = [...ownCode, ...realLive];
  const reads = [realRoot, ...SYSTEM_READS, dirname(dirname(realpathSync(node))), ...toolchain, ...realRepos, ...ownCode, ...realLive];
  const liveDb = realOr(liveDatabase) ?? liveDatabase;
  if (liveDb.includes('"')) throw new Error("the live database's path has a double quote; the fence can't name it");
  return [
    "(version 1)",
    "(allow default)",
    "(deny signal (target others))",
    "(deny file-read-data)",
    `(allow file-read-data ${[...new Set(reads)].map(one => `(subpath ${sbString(one)})`).join(" ")} (literal "/"))`,
    `(deny file-read-data file-read* ${SECRET_FOLDERS.map(one => `(subpath ${sbString(join(home, one))})`).join(" ")})`,
    `(allow file-read-data file-read* ${inSecret.map(one => `(subpath ${sbString(one)})`).join(" ")})`,
    `(allow file-read-metadata ${[...new Set(inSecret.flatMap(ancestorsOf))].map(one => `(literal ${sbString(one)})`).join(" ")})`,
    // The live database and its sidecars: never opened from inside, whatever path a default resolves to. Seatbelt asks
    // an operation's own rules (file-read-data) before its family's (file-read*), so each deny names both.
    `(deny file-read-data file-read* file-write* (regex #"^${liveDb.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"))`,
    "(deny file-write*)",
    `(allow file-write* (subpath ${sbString(realRoot)}) (literal "/dev/null") (literal "/dev/tty") (regex #"^/dev/fd/") (literal "/dev/dtracehelper"))`,
    "(deny network*)",
    `(allow network* (local unix-socket (subpath ${sbString(realRoot)})) (remote unix-socket (subpath ${sbString(realRoot)})))`,
    "",
  ].join("\n");
}

/** The candidate's store opens the copy (migrating it) and takes over the builder's name there, as a restarted `up`. */
const SETUP_SCRIPT = `
const [dist, file, runner, reposJson] = process.argv.slice(-4);
const { pathToFileURL } = await import("node:url");
const { join } = await import("node:path");
const { hostname } = await import("node:os");
const load = name => import(pathToFileURL(join(dist, name)).href);
const store = await load("store.js"), runnerMod = await load("runner.js"), version = await load("version.js"), up = await load("up-processes.js");
const opened = store.openStore(file);
try {
  const repos = JSON.parse(reposJson);
  const answer = runnerMod.registerRunnerIfIdle(opened, { name: runner, host: hostname(), repos, now: new Date(),
    previousGone: () => ({ gone: true, detail: "shadow run: the copy's builder is replaced by the candidate" }) });
  if (!answer.ok) { process.stdout.write(JSON.stringify({ ok: false, detail: answer.detail }) + "\\n"); process.exit(1); }
  process.stdout.write(JSON.stringify({ ok: true, token: answer.token, recovered: answer.recoveredRuns,
    build: up.buildIdentity(version.PACKAGE_VERSION, join(dist, "operate.js")), schema: store.SCHEMA_VERSION }) + "\\n");
} finally { opened.close(); }
`;

function parseArgs(argv) {
  const out = { minutes: 5, keep: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = () => { const next = argv[i + 1]; if (next === undefined) throw new Error(`${flag} needs a value`); i += 1; return next; };
    if (flag === "--build") out.build = value();
    else if (flag === "--minutes") out.minutes = Number(value());
    else if (flag === "--out") out.out = value();
    else if (flag === "--runner") out.runner = value();
    else if (flag === "--live-db") out.liveDb = value();
    else if (flag === "--summarise" || flag === "--summarize") out.summarise = value();
    else if (flag === "--keep") out.keep = true;
    else throw new Error(`unknown argument ${flag}`);
  }
  return out;
}

/** The live database's path: --live-db, else the candidate's own rule (TOOLROLL_DB, else the config folder). */
async function liveDatabaseOf(dist, given) {
  if (given !== undefined) return resolve(given);
  const store = await import(pathToFileURL(join(dist, "store.js")).href);
  return store.databasePath(process.env, homedir());
}

/** Git's toolchain on macOS (/usr/bin/git is a shim into the selected developer folder). */
function gitToolchain() {
  const found = [];
  const selected = spawnSync("/usr/bin/xcode-select", ["-p"], { encoding: "utf8" });
  // The whole app bundle: xcrun loads frameworks from beside the developer folder (Xcode.app/Contents/SharedFrameworks).
  if (selected.status === 0 && selected.stdout.trim() !== "") found.push(selected.stdout.trim().replace(/\/Contents\/Developer\/?$/, ""));
  for (const one of ["/Library/Developer/CommandLineTools", "/private/var/db/xcode_select_link"]) if (existsSync(one)) found.push(one);
  return found.map(realOr).filter(one => one !== null);
}

async function shadowRun(options) {
  const say = line => console.log(`shadow: ${line}`);
  if (process.platform !== "darwin") throw new Error("the shadow run's fence needs macOS (sandbox-exec)");
  if (!options.build) throw new Error("usage: shadow-run.mjs --build <worktree> --minutes N");
  if (!(options.minutes > 0)) throw new Error("--minutes is a positive number");
  const checkout = realpathSync(options.build);
  const dist = join(checkout, "dist");
  for (const need of ["up-role-child.js", "operate.js", "store.js", "runner.js"]) if (!existsSync(join(dist, need))) throw new Error(`${dist}/${need} is missing: run \`npm run build\` in ${checkout}`);
  if (!existsSync(join(checkout, "node_modules"))) throw new Error(`${checkout}/node_modules is missing (a symlink to a shared one is fine)`);
  const liveDb = await liveDatabaseOf(dist, options.liveDb);
  if (!existsSync(liveDb)) throw new Error(`no live database at ${liveDb}`);
  const liveDir = dirname(realpathSync(liveDb));

  const base = realpathSync(options.out ?? tmpdir());
  const root = mkdtempSync(join(base, "toolroll-shadow-"));
  chmodSync(root, 0o700);
  const state = join(root, "state"), world = join(root, "world");
  mkdirSync(state, { mode: 0o700 });
  const copy = join(state, "orders.db");
  const logFile = join(root, "worker.log");
  const log = createWriteStream(logFile, { flags: "a" });
  say(`folder ${root}`);

  // 1. The copy, through a read-only connection; the saved project list and concurrency beside it.
  const started = Date.now();
  const backup = spawnSync("sqlite3", [`file:${liveDb}?mode=ro`, `.backup ${JSON.stringify(copy)}`], { encoding: "utf8", timeout: 5 * 60_000 });
  if (backup.status !== 0 || !existsSync(copy)) throw new Error(`the read-only copy failed: ${String(backup.stderr).trim()}`);
  say(`copied the live database read-only (${Math.round(statSync(copy).size / 1e6)} MB, ${((Date.now() - started) / 1000).toFixed(1)}s)`);
  for (const name of ["repos.json", "project-concurrency.json"]) if (existsSync(join(liveDir, name))) copyFileSync(join(liveDir, name), join(state, name));

  // The live builder: named, or the freshest one not retired; it serves exactly its bound projects.
  let runner, repos;
  {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(copy, { readOnly: true });
    try {
      const row = options.runner === undefined
        ? db.prepare("SELECT name, repos FROM runner WHERE retired_at IS NULL ORDER BY heartbeat_at DESC LIMIT 1").get()
        : db.prepare("SELECT name, repos FROM runner WHERE name = ?").get(options.runner);
      if (row === undefined) throw new Error(options.runner === undefined ? "the copy has no live builder" : `the copy has no builder ${options.runner}`);
      runner = String(row.name);
      repos = JSON.parse(String(row.repos)).filter(one => existsSync(join(one, ".git")));
    } finally { db.close(); }
  }
  say(`builder ${runner}, ${repos.length} project(s): ${repos.map(one => basename(one)).join(", ")}`);
  const pool = join(liveDir, "worktrees");

  // The throwaway computer and the fence.
  // git by its real binary: the /usr/bin/git shim (xcrun) writes a cache outside the folder and checks the Xcode
  // licence, both refused inside the fence, so every git call would fail there and the shadow would skip real work.
  const gitDir = join(root, "git-bin");
  mkdirSync(gitDir);
  const realGit = spawnSync("/usr/bin/xcrun", ["-f", "git"], { encoding: "utf8" });
  if (realGit.status === 0 && existsSync(realGit.stdout.trim())) symlinkSync(realGit.stdout.trim(), join(gitDir, "git"));
  const outer = { ...process.env, PATH: [gitDir, dirname(realpathSync(process.execPath)), "/usr/bin", "/bin"].join(":") };
  const made = isolatedEnvironment({ root: world, owner: root, outer, set: { TOOLROLL_DB: copy, TOOLROLL_NO_PLAN_PROBE: "1", TOOLROLL_NO_TASK_CLASSIFIER: "1" } });
  const env = () => { assertIsolated(made.env, { root }); return made.env; };
  const profile = join(root, "fence.sb");
  writeFileSync(profile, shadowFenceProfile({ root, checkout, repos, liveReads: existsSync(pool) ? [pool] : [], liveDatabase: liveDb, toolchain: gitToolchain() }), { mode: 0o600 });
  const inFence = argv => fenced(process.platform, profile, argv);
  // git must work inside the fence, or every project's pass skips the work the live one does.
  {
    const [gitCmd, ...gitArgs] = inFence(["git", "-C", repos[0], "rev-parse", "HEAD"]);
    const probe = spawnSync(gitCmd, gitArgs, { cwd: world, env: env(), encoding: "utf8", timeout: 30_000 });
    if (probe.status !== 0) throw new Error(`git doesn't work inside the fence (${String(probe.stderr).trim().split("\n").slice(-2).join(" ")}); the shadow would not be faithful`);
  }

  let child = null;
  const blocks = [];
  let readyAt = null, stopAt = null;
  try {
    // 2. The candidate's store on the copy, and the builder's name taken over there.
    const [setupCmd, ...setupArgs] = inFence([process.execPath, "--input-type=module", "-e", SETUP_SCRIPT, "--", dist, copy, runner, JSON.stringify(repos)]);
    const setup = spawnSync(setupCmd, setupArgs, { cwd: world, env: env(), encoding: "utf8", timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024 });
    let taken = null;
    try { taken = JSON.parse(String(setup.stdout).trim().split("\n").at(-1)); } catch { taken = null; }
    if (setup.status !== 0 || taken?.ok !== true) throw new Error(`the candidate couldn't take over the copy (exit ${setup.status}): ${taken?.detail ?? String(setup.stderr).trim().split("\n").slice(-4).join(" ")}`);
    say(`the candidate opened the copy (schema ${taken.schema}) and took over ${runner} there (${taken.recovered} interrupted run(s) recovered, as after a restart)`);

    // 3. The worker role, as `up` starts it.
    const [cmd, ...args] = inFence([process.execPath, join(dist, "up-role-child.js"), "worker"]);
    child = spawn(cmd, args, { cwd: world, env: env(), detached: true, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    say(`worker started (pid ${child.pid}); running ${options.minutes} min`);
    const stamp = () => new Date().toISOString();
    const take = line => {
      log.write(`${stamp()} ${line}\n`);
      const block = parseBlock(line);
      if (block !== null) { blocks.push({ at: Date.now(), ...block }); console.log(`  ${line}`); }
    };
    child.stdout.on("data", chunk => { for (const line of String(chunk).split("\n")) if (line !== "") take(`[stdout] ${line}`); });
    child.stderr.on("data", chunk => { for (const line of String(chunk).split("\n")) if (line !== "") take(`[stderr] ${line}`); });
    let ended = null;
    const exited = new Promise(done => child.once("exit", (code, signal) => { ended = signal ?? code; done(); }));
    let failure = null;
    child.on("message", message => {
      if (message?.type === "log") take(String(message.line));
      else if (message?.type === "ready") { readyAt = Date.now(); say(`worker ready after ${((readyAt - started) / 1000).toFixed(1)}s from the copy`); }
      else if (message?.type === "failed" || message?.type === "fatal") { failure = String(message.detail); take(`[${message.type}] ${failure}`); }
    });
    child.send({ type: "start", role: "worker", databaseFile: copy, containment: null, build: taken.build, config: {
      runner, token: taken.token, repos, pinnedRepos: [], projectRoots: [], registryPath: join(state, "repos.json"), pool,
      forMs: null, publicUrl: null, stopGraceMs: 5_000, verbose: false, terminal: false, leaseWaitMs: 75_000,
    } });

    // N minutes of running, counted from ready (the start's own lease wait and recovery are not the steady state).
    const spawnedAt = Date.now();
    const until = () => (readyAt ?? spawnedAt) + options.minutes * 60_000;
    while (Date.now() < until() && ended === null && failure === null) await new Promise(done => setTimeout(done, 500));
    stopAt = Date.now();
    if (failure !== null) say(`the worker refused or failed: ${failure}`);
    if (ended !== null) say(`the worker ended early (${ended})`);

    // 5. The parent's stop, then its group, proven gone.
    if (ended === null) {
      try { child.send({ type: "stopping" }); } catch { /* gone */ }
      try { process.kill(child.pid, "SIGTERM"); } catch { /* gone */ }
      await Promise.race([exited, new Promise(done => setTimeout(done, 30_000))]);
    }
  } finally {
    if (child?.pid !== undefined) {
      const left = await stopGroup(child.pid);
      if (left !== null) say(`WARNING: ${left}`);
    }
    await new Promise(done => log.end(done));
  }

  // Blocks while running count; the ones during the stop are listed apart (a drain is not the steady state).
  const end = stopAt ?? Date.now();
  const ranMinutes = (end - (readyAt ?? started)) / 60_000;
  const running = blocks.filter(one => one.at <= end), stopping = blocks.filter(one => one.at > end);
  const summary = summarise(running, ranMinutes);
  writeFileSync(join(root, "summary.json"), JSON.stringify({ build: checkout, runner, repos, ...summary, blocks: running, duringStop: stopping }, null, 2));
  // The copy and everything the candidate made beside it (a backup of the copy can be as large as the copy).
  if (!options.keep) rmSync(state, { recursive: true, force: true });
  console.log(formatSummary(summary));
  if (stopping.length > 0) say(`${stopping.length} more block(s) while stopping, not counted (summary.json duringStop)`);
  say(`log ${logFile}; summary ${join(root, "summary.json")}${options.keep ? `; copy kept at ${copy}` : ""}`);
  return summary;
}

const HELP = `Shadow run: an unpublished build's worker against this computer's real setup, fenced (docs/shadow-run.md).

  node scripts/shadow-run.mjs --build <worktree> --minutes N [--out <dir>] [--keep] [--runner <name>] [--live-db <file>]
  node scripts/shadow-run.mjs --summarise <log> [--minutes N]     summarise any log's event-loop blocks (the live service.log)

  <worktree>  a checkout with \`npm run build\` done and node_modules (a symlink to a shared one is fine)

Use it for performance, freezes and any fix to live behaviour, before a release. Reproduce on the current release
first (a worktree at main), then run the candidate the same way and compare the two summaries.

It copies the live database through a read-only connection into a throwaway folder, lets the candidate's store open the
copy and take over the live builder's name there, and runs dist/up-role-child.js worker for N minutes on the real
projects. Fence (macOS sandbox-exec): writes only inside the throwaway folder; no network; the live database and the
person's secret folders unreadable; no signals outside its own processes; throwaway HOME, no agent CLI, no credentials,
so no agent works and nothing is sent. Never touches the live service; stops only its own worker's process group.

Summary: count of 'event loop blocked' lines, the longest, total blocked seconds and blocked seconds per minute, and the
same per kind of work (launch, tick, reconcile:gate…; a block counts for every kind it names). The log and summary.json
stay in the throwaway folder; the copy is deleted unless --keep.`;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // node:sqlite still says it is experimental; hush exactly that notice, as the CLI does.
  const emitWarning = process.emitWarning.bind(process);
  process.emitWarning = (warning, ...rest) => { if (String(warning?.message ?? warning).includes("SQLite")) return; emitWarning(warning, ...rest); };
  if (process.argv.includes("--help") || process.argv.includes("-h")) { console.log(HELP); process.exit(0); }
  let options;
  try { options = parseArgs(process.argv.slice(2)); } catch (error) { console.error(String(error.message)); process.exit(2); }
  if (options.summarise !== undefined) {
    const lines = readFileSync(options.summarise, "utf8").split("\n");
    const blocks = lines.map(parseBlock).filter(one => one !== null);
    const times = lines.map(line => /^(\d{4}-\d\d-\d\dT[\d:.]+Z)/.exec(line)?.[1]).filter(Boolean).map(one => Date.parse(one));
    const given = process.argv.includes("--minutes");
    const minutes = given ? options.minutes : times.length > 1 ? (times.at(-1) - times[0]) / 60_000 : 0;
    console.log(formatSummary(summarise(blocks, minutes)));
  } else {
    try { await shadowRun(options); }
    catch (error) { console.error(`shadow run failed: ${error?.message ?? error}`); process.exit(1); }
  }
}
