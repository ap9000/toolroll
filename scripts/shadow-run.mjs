#!/usr/bin/env node
/**
 * The shadow run: an UNPUBLISHED build's worker + console (the worker starts its own toolroll-engine when the build
 * ships one) against this computer's real setup, fenced, before anything is released.
 *
 *   node scripts/shadow-run.mjs --build <worktree> --minutes N [--out <dir>] [--runner <name>] [--keep] [--no-console] [--profile]
 *   node scripts/shadow-run.mjs --build <worktree> --dispatch-proof [--out <dir>] [--keep]
 *   node scripts/shadow-run.mjs --summarise <log> [--minutes N]
 *
 * Safety & isolation (macOS Seatbelt):
 *   - Copies the live database through a READ-ONLY connection (toolroll-engine backup-copy when present,
 *     else sqlite3 `?mode=ro` + `.backup`) into a throwaway folder. Never writes to the live DB or config folder.
 *   - Worker fence (its engine is its child, inside the same fence): writes ONLY inside the throwaway folder; NO
 *     network at all; Unix sockets ONLY inside the throwaway folder; live DB and secret folders unreadable; no
 *     signals outside its own processes.
 *   - Console fence: identical to worker fence plus loopback-only 127.0.0.1 binding on an ephemeral port (port 0)
 *     so external network stays 100% denied and nothing clashes with any running console.
 *   - Stops ONLY the exact child process groups this script started, proven gone before returning.
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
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

/** The blocks' summary over `minutes`: count, max, total, per minute, and per label. */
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

function quantiles(values) {
  if (values.length === 0) return { count: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const at = p => Math.round(sorted[Math.floor(((sorted.length - 1) * p) / 100)] * 10) / 10;
  return { count: sorted.length, p50: at(50), p95: at(95), p99: at(99), max: Math.round(sorted.at(-1) * 10) / 10 };
}

export function formatSummary(summary, title = "worker") {
  const lines = [
    `[${title}] event loop blocks: ${summary.count} in ${summary.minutes} min (${summary.over5s} over 5 s); max ${summary.max}s; total ${summary.totalSeconds}s blocked = ${summary.blockedSecondsPerMinute ?? "?"} s per minute`,
  ];
  if (Object.keys(summary.byKind).length > 0) {
    lines.push("  by kind (a block counts for each kind it names):");
    for (const [kind, one] of Object.entries(summary.byKind)) {
      lines.push(`    ${kind.padEnd(20)} ${String(one.count).padStart(4)} blocks  ${String(one.seconds).padStart(7)}s  max ${one.max}s`);
    }
  }
  return lines.join("\n");
}

/** The Seatbelt profile the shadow's processes run under (loopback optional for console role only). */
export function shadowFenceProfile({ root, checkout, repos, liveReads = [], liveDatabase = null, allowLoopback = false, home = homedir(), node = process.execPath, toolchain = [] }) {
  const realRoot = realpathSync(root);
  const out = realpathSync(checkout);
  const ownCode = [out];
  const deps = realOr(join(out, "node_modules"));
  if (deps !== null && deps !== join(out, "node_modules")) ownCode.push(deps);
  const realRepos = repos.map(realOr).filter(one => one !== null);
  const realLive = liveReads.map(realOr).filter(one => one !== null);
  const inSecret = [...ownCode, ...realLive];
  const reads = [realRoot, ...SYSTEM_READS, dirname(dirname(realpathSync(node))), ...toolchain, ...realRepos, ...ownCode, ...realLive];
  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny signal (target others))",
    "(deny file-read-data)",
    `(allow file-read-data ${[...new Set(reads)].map(one => `(subpath ${sbString(one)})`).join(" ")} (literal "/"))`,
    `(deny file-read-data file-read* ${SECRET_FOLDERS.map(one => `(subpath ${sbString(join(home, one))})`).join(" ")})`,
    `(allow file-read-data file-read* ${inSecret.map(one => `(subpath ${sbString(one)})`).join(" ")})`,
    `(allow file-read-metadata ${[...new Set(inSecret.flatMap(ancestorsOf))].map(one => `(literal ${sbString(one)})`).join(" ")})`,
  ];
  if (liveDatabase !== null) {
    const liveDb = realOr(liveDatabase) ?? liveDatabase;
    if (liveDb.includes('"')) throw new Error("the live database's path has a double quote; the fence can't name it");
    lines.push(`(deny file-read-data file-read* file-write* (regex #"^${liveDb.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"))`);
  }
  lines.push(
    "(deny file-write*)",
    `(allow file-write* (subpath ${sbString(realRoot)}) (literal "/dev/null") (literal "/dev/tty") (regex #"^/dev/fd/") (literal "/dev/dtracehelper"))`,
    "(deny network*)",
    `(allow network* (local unix-socket (subpath ${sbString(realRoot)})) (remote unix-socket (subpath ${sbString(realRoot)})))`,
  );
  if (allowLoopback) {
    lines.push(
      '(allow network-bind (local ip "localhost:*"))',
      '(allow network-inbound (local ip "localhost:*"))',
      '(allow network-outbound (remote ip "localhost:*"))',
    );
  }
  lines.push("");
  return lines.join("\n");
}

/** Candidate store opens the copy (migrating it), takes over the live builder name, and identifies an active approver for console workload auth. */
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
  let approverRow = opened.handle.prepare("SELECT name FROM approver WHERE revoked_at IS NULL AND role = 'approver' ORDER BY added_at ASC LIMIT 1").get();
  let approver = approverRow ? String(approverRow.name) : null;
  if (approver === null) {
    approver = "shadow-owner";
    opened.handle.prepare("INSERT OR IGNORE INTO approver (name, credential_hash, added_at, role) VALUES (?, 'shadow', ?, 'approver')").run(approver, new Date().toISOString());
  }
  process.stdout.write(JSON.stringify({ ok: true, token: answer.token, recovered: answer.recoveredRuns, approver,
    build: up.buildIdentity(version.PACKAGE_VERSION, join(dist, "operate.js")), schema: store.SCHEMA_VERSION }) + "\\n");
} finally { opened.close(); }
`;

function parseArgs(argv) {
  const out = { minutes: 5, keep: false, withConsole: true, dispatchProof: false };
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
    else if (flag === "--no-console") out.withConsole = false;
    else if (flag === "--profile") out.profile = true;
    else if (flag === "--dispatch-proof") out.dispatchProof = true;
    else throw new Error(`unknown argument ${flag}`);
  }
  return out;
}

async function liveDatabaseOf(dist, given) {
  if (given !== undefined) return resolve(given);
  const store = await import(pathToFileURL(join(dist, "store.js")).href);
  return store.databasePath(process.env, homedir());
}

function gitToolchain() {
  const found = [];
  const selected = spawnSync("/usr/bin/xcode-select", ["-p"], { encoding: "utf8" });
  if (selected.status === 0 && selected.stdout.trim() !== "") found.push(selected.stdout.trim().replace(/\/Contents\/Developer\/?$/, ""));
  for (const one of ["/Library/Developer/CommandLineTools", "/private/var/db/xcode_select_link"]) if (existsSync(one)) found.push(one);
  return found.map(realOr).filter(one => one !== null);
}

function findEngineBinary(checkout) {
  const target = `${process.platform}-${process.arch}`;
  const candidates = [
    join(checkout, "dist", "engine", target, "toolroll-engine"),
    join(checkout, "tui", "target", "release", "toolroll-engine"),
    join(checkout, "tui", "target", "ci", "toolroll-engine"),
  ];
  for (const c of candidates) if (existsSync(c)) return realpathSync(c);
  return null;
}

/** `engine: engine metrics {json}` (TOOLROLL_ENGINE_METRICS_EVERY_S) → the snapshot, or null. */
export function parseEngineMetrics(line) {
  const at = line.indexOf("engine metrics {");
  if (at < 0) return null;
  try { return JSON.parse(line.slice(at + "engine metrics ".length)); } catch { return null; }
}

/** `engine runtime blocked for 0.31s (runtime)` → seconds, or null. */
export function parseEngineBlock(line) {
  const match = /engine runtime blocked for (\d+(?:\.\d+)?)s/.exec(line);
  return match === null ? null : Number(match[1]);
}

/** The engine's whole-run numbers from its periodic snapshots: the worst window's p99 and max, and the last gauges. */
export function engineSummary(snapshots, blockSeconds) {
  if (snapshots.length === 0) return null;
  const worst = key => snapshots.reduce((most, one) => Math.max(most, one?.[key]?.p99 ?? 0), 0);
  const most = key => snapshots.reduce((m, one) => Math.max(m, one?.[key]?.max ?? 0), 0);
  const last = snapshots.at(-1);
  return {
    snapshots: snapshots.length,
    lagP99Ms: worst("engine_runtime_lag_ms"), lagMaxMs: most("engine_runtime_lag_ms"),
    blocksOver250ms: last.runtime_blocks_over_250ms ?? 0, blockLines: blockSeconds.length,
    writerP0P99Ms: worst("writer_queue_age_p0_ms"), writerP1P99Ms: worst("writer_queue_age_p1_ms"),
    writeTxnP99Ms: worst("write_txn_ms"), popP99Us: worst("dispatch_pop_us"), popMaxUs: most("dispatch_pop_us"),
    projectionRecomputeMaxUs: most("projection_recompute_us"), gitPinnedP99Ms: worst("git_pinned_ms"),
    runHostEventLagP99Ms: worst("run_host_event_lag_ms"), runHostEventLagMaxMs: most("run_host_event_lag_ms"),
    runHostEventLagCount: last.run_host_event_lag_ms?.count ?? 0,
    walMaxBytes: snapshots.reduce((m, one) => Math.max(m, one?.wal_size_bytes ?? 0), 0),
    oldestReadyCreatedAgeMs: last.oldest_eligible_task_age_ms ?? 0, engineDirtyLagRows: last.engine_dirty_lag_rows ?? 0,
  };
}

/** Timed HTTP GET against local shadow console. */
function timedGet(port, path, cookie, timeoutMs = 5_000) {
  return new Promise(done => {
    const started = performance.now();
    const req = http.request({
      host: "127.0.0.1",
      port,
      path,
      method: "GET",
      timeout: timeoutMs,
      headers: cookie ? { Cookie: cookie, Accept: "application/json, text/html;q=0.9" } : {},
    }, res => {
      res.resume();
      res.on("end", () => done({ ok: res.statusCode === 200, status: res.statusCode ?? 0, ms: performance.now() - started, timedOut: false }));
    });
    req.on("timeout", () => { req.destroy(); done({ ok: false, status: 0, ms: performance.now() - started, timedOut: true }); });
    req.on("error", () => done({ ok: false, status: 0, ms: performance.now() - started, timedOut: false }));
    req.end();
  });
}

/** Exchange a one-time sign-in link for a real session cookie on the shadow console. */
function obtainSessionCookie(port, linkPath) {
  return new Promise(done => {
    const req = http.request({ host: "127.0.0.1", port, path: linkPath, method: "GET", timeout: 10_000 }, res => {
      const cookies = res.headers["set-cookie"] ?? [];
      res.resume();
      const pair = cookies.map(c => c.split(";")[0]).filter(Boolean).join("; ");
      done(pair || null);
    });
    req.on("error", () => done(null));
    req.on("timeout", () => { req.destroy(); done(null); });
    req.end();
  });
}

/** The Slice 1 acceptance thresholds (docs/shadow-run.md), each with what was seen. */
export function verdictOf(summary) {
  const checks = [];
  const add = (what, ok, saw) => checks.push({ what, ok, saw: String(saw) });
  const worker = summary.worker;
  const launch = worker.byKind.launch ?? { count: 0, max: 0 };
  add("worker launch blocks = 0", launch.count === 0, `${launch.count} (max ${launch.max}s)`);
  add("worker blocked < 1 s/min", (worker.blockedSecondsPerMinute ?? Infinity) < 1, `${worker.blockedSecondsPerMinute} s/min, max block ${worker.max}s`);
  const beats = ["reviewBeat", "idle"].map(kind => worker.byKind[kind]).filter(Boolean);
  const longBeats = summary.workerBlocks.filter(one => one.seconds > 1 && one.labels.some(label => label.endsWith("reviewBeat") || label === "idle")).length;
  add("worker reviewBeat/idle blocks > 1 s = 0", longBeats === 0, `${longBeats} (${beats.length} kinds seen)`);
  if (summary.engineEnabled) {
    const engine = summary.engine;
    add("engine metrics recorded", engine !== null, engine === null ? "none" : `${engine.snapshots} snapshots`);
    if (engine !== null) {
      add("engine lag p99 < 25 ms", engine.lagP99Ms < 25, `${engine.lagP99Ms} ms`);
      add("engine lag max < 250 ms", engine.lagMaxMs < 250, `${engine.lagMaxMs} ms (${engine.blocksOver250ms} over 250 ms)`);
    }
  }
  if (summary.console !== null) {
    const blocks = summary.console.blocks, http = summary.console.http;
    add("console blocks > 5 s = 0", blocks.over5s === 0, blocks.over5s);
    add("console blocked < 1 s/min", (blocks.blockedSecondsPerMinute ?? Infinity) < 1, `${blocks.blockedSecondsPerMinute} s/min, max ${blocks.max}s`);
    add("/healthz p99 < 250 ms, max < 2 s, 0 timeouts", http.healthz.count > 0 && http.healthz.p99 < 250 && http.healthz.max < 2_000 && http.healthz.timeouts === 0,
      `n=${http.healthz.count} p99=${http.healthz.p99}ms max=${http.healthz.max}ms timeouts=${http.healthz.timeouts} failures=${http.healthz.failures}`);
    add("work rows 100% ok, p99 < 1.5 s", http.workRows.total > 0 && http.workRows.ok === http.workRows.total && http.workRows.p99 < 1_500,
      `${http.workRows.ok}/${http.workRows.total} p99=${http.workRows.p99}ms`);
    add("agents/projects 100% ok, p99 < 1.5 s", http.auxEndpoints.total > 0 && http.auxEndpoints.ok === http.auxEndpoints.total && http.auxEndpoints.p99 < 1_500,
      `${http.auxEndpoints.ok}/${http.auxEndpoints.total} p99=${http.auxEndpoints.p99}ms`);
    add("/live connected, 0 unexpected drops", http.sse.connected && http.sse.unexpectedDrops === 0, `connected=${http.sse.connected} drops=${http.sse.unexpectedDrops}`);
  }
  return { ok: checks.every(one => one.ok), checks };
}

/** Part A: Real-repo worker + console (+ engine when present) shadow comparison. */
async function shadowRun(options) {
  const say = line => console.log(`shadow: ${line}`);
  if (process.platform !== "darwin") throw new Error("the shadow run's fence needs macOS (sandbox-exec)");
  if (!options.build) throw new Error("usage: shadow-run.mjs --build <worktree> --minutes N");
  if (!(options.minutes > 0)) throw new Error("--minutes is a positive number");
  const checkout = realpathSync(options.build);
  const dist = join(checkout, "dist");
  for (const need of ["up-role-child.js", "operate.js", "store.js", "runner.js"]) {
    if (!existsSync(join(dist, need))) throw new Error(`${dist}/${need} is missing: run \`npm run build\` in ${checkout}`);
  }
  if (!existsSync(join(checkout, "node_modules"))) throw new Error(`${checkout}/node_modules is missing`);
  const liveDb = await liveDatabaseOf(dist, options.liveDb);
  if (!existsSync(liveDb)) throw new Error(`no live database at ${liveDb}`);
  const liveDir = dirname(realpathSync(liveDb));
  const engineBin = findEngineBinary(checkout);

  const base = realpathSync(options.out ?? tmpdir());
  const root = mkdtempSync(join(base, "toolroll-shadow-"));
  chmodSync(root, 0o700);
  const state = join(root, "state"), world = join(root, "world");
  mkdirSync(state, { mode: 0o700 });
  const copy = join(state, "orders.db");
  const workerLogFile = join(root, "worker.log");
  const consoleLogFile = join(root, "console.log");
  const workerLog = createWriteStream(workerLogFile, { flags: "a" });
  const consoleLog = createWriteStream(consoleLogFile, { flags: "a" });
  say(`folder ${root}`);

  // 1. Read-only copy of the live database (never touches live DB or sidecars).
  const started = Date.now();
  if (engineBin !== null) {
    const backup = spawnSync(engineBin, ["backup-copy", "--from", liveDb, "--to", copy], { encoding: "utf8", timeout: 5 * 60_000 });
    if (backup.status !== 0 || !existsSync(copy)) throw new Error(`engine backup-copy failed: ${String(backup.stderr).trim()}`);
    say(`copied live database read-only via toolroll-engine (${Math.round(statSync(copy).size / 1e6)} MB, ${((Date.now() - started) / 1000).toFixed(1)}s)`);
  } else {
    const backup = spawnSync("sqlite3", [`file:${liveDb}?mode=ro`, `.backup ${JSON.stringify(copy)}`], { encoding: "utf8", timeout: 5 * 60_000 });
    if (backup.status !== 0 || !existsSync(copy)) throw new Error(`read-only copy failed: ${String(backup.stderr).trim()}`);
    say(`copied live database read-only via sqlite3 (${Math.round(statSync(copy).size / 1e6)} MB, ${((Date.now() - started) / 1000).toFixed(1)}s)`);
  }
  for (const name of ["repos.json", "project-concurrency.json"]) {
    if (existsSync(join(liveDir, name))) copyFileSync(join(liveDir, name), join(state, name));
  }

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
  say(`builder ${runner}, ${repos.length} project(s): ${repos.map(one => basename(one)).join(", ")}; engine=${engineBin !== null ? "yes" : "no"}; console=${options.withConsole ? "yes" : "no"}`);
  const pool = join(liveDir, "worktrees");

  const gitDir = join(root, "git-bin");
  mkdirSync(gitDir);
  const realGit = spawnSync("/usr/bin/xcrun", ["-f", "git"], { encoding: "utf8" });
  if (realGit.status === 0 && existsSync(realGit.stdout.trim())) symlinkSync(realGit.stdout.trim(), join(gitDir, "git"));
  // Stand-in agents, as live has real ones on its PATH: without them nothing passes the installed-agent check, so the
  // worker never reaches a launch and a launch that fails on live (a checkout git refuses, a lost claim) never shows
  // here. They answer --version and refuse to work: the fence already stops every launch before an agent would start
  // (the pool and the projects are read-only here), and a stand-in that did start would only fail.
  const agentDir = join(root, "agent-bin");
  mkdirSync(agentDir, { mode: 0o700 });
  for (const [name, version] of [["claude", "2.1.290 (Claude Code)"], ["codex", "codex-cli 0.130.0"]]) {
    writeFileSync(join(agentDir, name), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${sbString(version)}; exit 0; fi\necho "shadow run: the stand-in ${name} does no work" >&2\nexit 1\n`, { mode: 0o755 });
  }
  const outer = { ...process.env, PATH: [gitDir, dirname(realpathSync(process.execPath)), "/usr/bin", "/bin"].join(":") };
  const made = isolatedEnvironment({ root: world, owner: root, first: [agentDir], outer, set: { TOOLROLL_DB: copy, TOOLROLL_NO_PLAN_PROBE: "1", TOOLROLL_NO_TASK_CLASSIFIER: "1", TOOLROLL_ENGINE_METRICS_EVERY_S: "20" } });
  const env = () => { assertIsolated(made.env, { root }); return made.env; };

  const workerProfile = join(root, "fence-worker.sb");
  const consoleProfile = join(root, "fence-console.sb");
  const commonFenceArgs = { root, checkout, repos, liveReads: existsSync(pool) ? [pool] : [], liveDatabase: liveDb, toolchain: gitToolchain() };
  writeFileSync(workerProfile, shadowFenceProfile({ ...commonFenceArgs, allowLoopback: false }), { mode: 0o600 });
  writeFileSync(consoleProfile, shadowFenceProfile({ ...commonFenceArgs, allowLoopback: true }), { mode: 0o600 });
  const inWorkerFence = argv => fenced(process.platform, workerProfile, argv);
  const inConsoleFence = argv => fenced(process.platform, consoleProfile, argv);

  // Verify git works inside the worker fence.
  {
    const [gitCmd, ...gitArgs] = inWorkerFence(["git", "-C", repos[0], "rev-parse", "HEAD"]);
    const probe = spawnSync(gitCmd, gitArgs, { cwd: world, env: env(), encoding: "utf8", timeout: 30_000 });
    if (probe.status !== 0) throw new Error(`git doesn't work inside the fence (${String(probe.stderr).trim().split("\n").slice(-2).join(" ")})`);
  }

  let workerChild = null;
  let consoleChild = null;
  const workerBlocks = [];
  const consoleBlocks = [];
  const engineBlocks = [];
  const engineSnapshots = [];
  const healthzSamples = [];
  let healthzTimeouts = 0;
  let healthzFailures = 0;
  const workSamples = [];
  let workTotal = 0, workOk = 0;
  const auxSamples = [];
  let auxTotal = 0, auxOk = 0;
  let sseConnected = false, sseEvents = 0, sseUnexpectedDrops = 0;
  let sseReq = null;
  let workloadTimers = [];
  let readyAt = null, stopAt = null;
  // --profile: each role writes a CPU profile per thread into profiles/<role>/ in the throwaway folder when it ends.
  const profileFlags = role => options.profile ? ["--cpu-prof", `--cpu-prof-dir=${join(root, "profiles", role)}`] : [];

  try {
    // 2. Migrate copy & take over live builder name inside fence.
    const [setupCmd, ...setupArgs] = inWorkerFence([process.execPath, "--input-type=module", "-e", SETUP_SCRIPT, "--", dist, copy, runner, JSON.stringify(repos)]);
    const setup = spawnSync(setupCmd, setupArgs, { cwd: world, env: env(), encoding: "utf8", timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024 });
    let taken = null;
    try { taken = JSON.parse(String(setup.stdout).trim().split("\n").at(-1)); } catch { taken = null; }
    if (setup.status !== 0 || taken?.ok !== true) {
      throw new Error(`candidate setup failed (exit ${setup.status}): ${taken?.detail ?? String(setup.stderr).trim().split("\n").slice(-4).join(" ")}`);
    }
    say(`candidate opened copy (schema v${taken.schema}), took over ${runner} (${taken.recovered} recovered), approver=${taken.approver}`);

    const stamp = () => new Date().toISOString();

    // 3b. Spawn console role (fenced, loopback-only ephemeral port 0) and authenticate a shadow session cookie.
    let consolePort = null;
    let consoleCookie = null;
    let consoleEnded = null;
    let consoleExited = Promise.resolve();
    if (options.withConsole) {
      const [cCmd, ...cArgs] = inConsoleFence([process.execPath, ...profileFlags("console"), join(dist, "up-role-child.js"), "console"]);
      consoleChild = spawn(cCmd, cArgs, { cwd: world, env: env(), detached: true, stdio: ["ignore", "pipe", "pipe", "ipc"] });
      const takeConsole = line => {
        consoleLog.write(`${stamp()} ${line}\n`);
        const block = parseBlock(line);
        if (block !== null) { consoleBlocks.push({ at: Date.now(), ...block }); console.log(`  [console] ${line}`); }
      };
      consoleChild.stdout.on("data", chunk => { for (const line of String(chunk).split("\n")) if (line !== "") takeConsole(`[stdout] ${line}`); });
      consoleChild.stderr.on("data", chunk => { for (const line of String(chunk).split("\n")) if (line !== "") takeConsole(`[stderr] ${line}`); });
      consoleExited = new Promise(done => consoleChild.once("exit", (code, sig) => { consoleEnded = sig ?? code; done(); }));

      let resolveConsoleReady, resolveSignInLink;
      const consoleReadyP = new Promise(r => { resolveConsoleReady = r; });
      const signInLinkP = new Promise(r => { resolveSignInLink = r; });
      consoleChild.on("message", message => {
        if (message?.type === "log") takeConsole(String(message.line));
        else if (message?.type === "ready") resolveConsoleReady({ ok: true, port: message.port, url: message.url });
        else if (message?.type === "failed" || message?.type === "fatal") resolveConsoleReady({ ok: false, detail: String(message.detail) });
        else if (message?.type === "sign-in-link") resolveSignInLink(message.link ?? null);
      });

      const consoleStartMsg = {
        type: "start",
        role: "console",
        databaseFile: copy,
        containment: null,
        build: taken.build,
        config: {
          host: "127.0.0.1",
          port: 0,
          allowedHosts: null,
          publicUrl: null,
          localRunner: runner,
          poolRoot: pool,
          repos,
          projectRoots: [],
          registryPath: join(state, "repos.json"),
          editor: false,
          startAuthority: "full",
        },
      };
      consoleChild.send(consoleStartMsg);

      const cReady = await Promise.race([consoleReadyP, new Promise(r => setTimeout(() => r({ ok: false, detail: "console ready timed out" }), 30_000))]);
      if (!cReady.ok) throw new Error(`shadow console failed to start: ${cReady.detail}`);
      consolePort = cReady.port;
      say(`console ready on http://127.0.0.1:${consolePort} (pid ${consoleChild.pid})`);

      consoleChild.send({ type: "sign-in-link", id: 1, kind: "full", account: taken.approver });
      const link = await Promise.race([signInLinkP, new Promise(r => setTimeout(() => r(null), 10_000))]);
      if (typeof link === "string" && link !== "") {
        consoleCookie = await obtainSessionCookie(consolePort, link);
      }
      say(`console session cookie ${consoleCookie ? "acquired" : "UNAVAILABLE"}`);
    }

    // 3c. Spawn worker role (fenced, zero network); a candidate's worker starts its own engine as its child.
    const [wCmd, ...wArgs] = inWorkerFence([process.execPath, ...profileFlags("worker"), join(dist, "up-role-child.js"), "worker"]);
    workerChild = spawn(wCmd, wArgs, { cwd: world, env: env(), detached: true, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    say(`worker started (pid ${workerChild.pid}); running ${options.minutes} min`);
    const takeWorker = line => {
      workerLog.write(`${stamp()} ${line}\n`);
      const block = parseBlock(line);
      if (block !== null) { workerBlocks.push({ at: Date.now(), ...block }); console.log(`  [worker] ${line}`); }
      const snapshot = parseEngineMetrics(line);
      if (snapshot !== null) engineSnapshots.push({ at: Date.now(), ...snapshot });
      const engineBlock = parseEngineBlock(line);
      if (engineBlock !== null) { engineBlocks.push({ at: Date.now(), seconds: engineBlock }); console.log(`  [engine] ${line}`); }
    };
    workerChild.stdout.on("data", chunk => { for (const line of String(chunk).split("\n")) if (line !== "") takeWorker(`[stdout] ${line}`); });
    workerChild.stderr.on("data", chunk => { for (const line of String(chunk).split("\n")) if (line !== "") takeWorker(`[stderr] ${line}`); });
    let workerEnded = null;
    const workerExited = new Promise(done => workerChild.once("exit", (code, sig) => { workerEnded = sig ?? code; done(); }));
    let workerFailure = null;
    workerChild.on("message", message => {
      if (message?.type === "log") takeWorker(String(message.line));
      else if (message?.type === "ready") { readyAt = Date.now(); say(`worker ready after ${((readyAt - started) / 1000).toFixed(1)}s from copy`); }
      else if (message?.type === "failed" || message?.type === "fatal") { workerFailure = String(message.detail); takeWorker(`[${message.type}] ${workerFailure}`); }
    });
    const workerStartMsg = {
      type: "start",
      role: "worker",
      databaseFile: copy,
      containment: null,
      build: taken.build,
      config: {
        runner,
        token: taken.token,
        repos,
        pinnedRepos: [],
        projectRoots: [],
        registryPath: join(state, "repos.json"),
        pool,
        forMs: null,
        publicUrl: null,
        stopGraceMs: 5_000,
        verbose: false,
        terminal: false,
        leaseWaitMs: 75_000,
      },
    };
    workerChild.send(workerStartMsg);

    // 4. Start continuous console workload (per plan-v3 HIGH 1).
    let workloadActive = true;
    if (options.withConsole && consolePort !== null) {
      const openSse = () => {
        if (!workloadActive) return;
        const req = http.request({
          host: "127.0.0.1",
          port: consolePort,
          path: "/live?room=workspace&room=agents-live",
          method: "GET",
          headers: consoleCookie ? { Cookie: consoleCookie, Accept: "text/event-stream" } : { Accept: "text/event-stream" },
        }, res => {
          if (res.statusCode === 200) sseConnected = true;
          res.setEncoding("utf8");
          res.on("data", chunk => {
            if (chunk.includes("data:") || chunk.includes("event:")) sseEvents += 1;
          });
          res.on("end", () => {
            if (workloadActive) { sseUnexpectedDrops += 1; setTimeout(openSse, 1_000).unref?.(); }
          });
        });
        req.on("error", () => {
          if (workloadActive) { sseUnexpectedDrops += 1; setTimeout(openSse, 1_000).unref?.(); }
        });
        req.end();
        sseReq = req;
      };
      openSse();

      // /healthz every 2 s
      let healthInFlight = false;
      workloadTimers.push(setInterval(() => void (async () => {
        if (!workloadActive || healthInFlight) return;
        healthInFlight = true;
        try {
          const r = await timedGet(consolePort, "/healthz", null, 5_000);
          if (r.timedOut) healthzTimeouts += 1;
          else if (!r.ok) healthzFailures += 1;
          else healthzSamples.push(r.ms);
        } finally { healthInFlight = false; }
      })(), 2_000));

      // /work/rows?view={all,needs-you,ready,running} every 5 s
      const views = ["all", "needs-you", "ready", "running"];
      let viewIdx = 0;
      let workInFlight = false;
      workloadTimers.push(setInterval(() => void (async () => {
        if (!workloadActive || workInFlight) return;
        workInFlight = true;
        try {
          const view = views[viewIdx++ % views.length];
          workTotal += 1;
          const r = await timedGet(consolePort, `/work/rows?view=${view}`, consoleCookie, 10_000);
          if (r.ok) { workOk += 1; workSamples.push(r.ms); }
        } finally { workInFlight = false; }
      })(), 5_000));

      // /agents/live + /engine/projects every 10 s
      let auxInFlight = false;
      workloadTimers.push(setInterval(() => void (async () => {
        if (!workloadActive || auxInFlight) return;
        auxInFlight = true;
        try {
          for (const path of ["/agents/live", "/engine/projects"]) {
            auxTotal += 1;
            const r = await timedGet(consolePort, path, consoleCookie, 10_000);
            if (r.ok) { auxOk += 1; auxSamples.push(r.ms); }
          }
        } finally { auxInFlight = false; }
      })(), 10_000));
    }

    // Run for N minutes counted from worker ready.
    const spawnedAt = Date.now();
    const until = () => (readyAt ?? spawnedAt) + options.minutes * 60_000;
    while (Date.now() < until() && workerEnded === null && workerFailure === null && consoleEnded === null) {
      await new Promise(done => setTimeout(done, 500));
    }
    stopAt = Date.now();
    workloadActive = false;
    for (const t of workloadTimers) clearInterval(t);
    workloadTimers = [];
    try { sseReq?.destroy(); } catch { /* closing */ }

    if (workerFailure !== null) say(`worker refused or failed: ${workerFailure}`);
    if (workerEnded !== null) say(`worker ended early (${workerEnded})`);
    if (consoleEnded !== null) say(`console ended early (${consoleEnded})`);

    // 5. Graceful stop: worker first, then console, then engine, then stopGroup proof.
    if (workerEnded === null && workerChild !== null) {
      try { workerChild.send({ type: "stopping" }); } catch { /* gone */ }
      try { process.kill(workerChild.pid, "SIGTERM"); } catch { /* gone */ }
      await Promise.race([workerExited, new Promise(done => setTimeout(done, 30_000))]);
    }
    if (consoleEnded === null && consoleChild !== null) {
      try { consoleChild.send({ type: "stopping" }); } catch { /* gone */ }
      try { process.kill(consoleChild.pid, "SIGTERM"); } catch { /* gone */ }
      await Promise.race([consoleExited, new Promise(done => setTimeout(done, 15_000))]);
    }
  } finally {
    for (const t of workloadTimers) clearInterval(t);
    try { sseReq?.destroy(); } catch { /* closing */ }
    for (const proc of [workerChild, consoleChild]) {
      if (proc?.pid !== undefined) {
        const left = await stopGroup(proc.pid);
        if (left !== null) say(`WARNING: ${left}`);
      }
    }
    await Promise.all([
      new Promise(done => workerLog.end(done)),
      new Promise(done => consoleLog.end(done)),
    ]);
  }

  const end = stopAt ?? Date.now();
  const ranMinutes = (end - (readyAt ?? started)) / 60_000;
  const wRunning = workerBlocks.filter(one => one.at <= end);
  const wStopping = workerBlocks.filter(one => one.at > end);
  const workerSummary = summarise(wRunning, ranMinutes);
  const cRunning = consoleBlocks.filter(one => one.at <= end);
  const consoleSummary = summarise(cRunning, ranMinutes);

  const consoleHttp = options.withConsole ? {
    healthz: { ...quantiles(healthzSamples), failures: healthzFailures, timeouts: healthzTimeouts },
    workRows: { total: workTotal, ok: workOk, okRate: workTotal > 0 ? Math.round((workOk / workTotal) * 1000) / 10 : 0, ...quantiles(workSamples) },
    auxEndpoints: { total: auxTotal, ok: auxOk, okRate: auxTotal > 0 ? Math.round((auxOk / auxTotal) * 1000) / 10 : 0, ...quantiles(auxSamples) },
    sse: { connected: sseConnected, events: sseEvents, unexpectedDrops: sseUnexpectedDrops },
  } : null;

  const fullSummary = {
    build: checkout,
    runner,
    repos,
    engineEnabled: engineBin !== null,
    worker: workerSummary,
    console: options.withConsole ? { blocks: consoleSummary, http: consoleHttp } : null,
    engine: engineSummary(engineSnapshots.filter(one => one.at <= end), engineBlocks.filter(one => one.at <= end)),
    workerBlocks: wRunning,
    workerDuringStop: wStopping,
    consoleBlocks: cRunning,
  };
  fullSummary.verdict = verdictOf(fullSummary);
  writeFileSync(join(root, "summary.json"), JSON.stringify(fullSummary, null, 2));
  if (!options.keep) rmSync(state, { recursive: true, force: true });

  console.log(formatSummary(workerSummary, "worker"));
  if (options.withConsole) {
    console.log(formatSummary(consoleSummary, "console"));
    console.log(
      `[console-http] /healthz n=${consoleHttp.healthz.count} p99=${consoleHttp.healthz.p99}ms max=${consoleHttp.healthz.max}ms timeouts=${consoleHttp.healthz.timeouts} | ` +
      `/work/rows ${consoleHttp.workRows.ok}/${consoleHttp.workRows.total} (${consoleHttp.workRows.okRate}%) p99=${consoleHttp.workRows.p99}ms | ` +
      `/agents/live+/engine/projects ${consoleHttp.auxEndpoints.ok}/${consoleHttp.auxEndpoints.total} (${consoleHttp.auxEndpoints.okRate}%) p99=${consoleHttp.auxEndpoints.p99}ms | ` +
      `/live connected=${consoleHttp.sse.connected} drops=${consoleHttp.sse.unexpectedDrops}`,
    );
  }
  const engine = fullSummary.engine;
  if (engine !== null) {
    console.log(
      `[engine] lag p99=${engine.lagP99Ms}ms max=${engine.lagMaxMs}ms (>250ms=${engine.blocksOver250ms}, ${engine.snapshots} snapshots) | ` +
      `writer P0 p99=${engine.writerP0P99Ms}ms P1 p99=${engine.writerP1P99Ms}ms txn p99=${engine.writeTxnP99Ms}ms | ` +
      `pop p99=${engine.popP99Us}us max=${engine.popMaxUs}us | wal max=${Math.round(engine.walMaxBytes / 1024)}KiB | dirty lag=${engine.engineDirtyLagRows}`,
    );
  }
  for (const check of fullSummary.verdict.checks) console.log(`  ${check.ok ? "PASS" : "FAIL"} ${check.what}: ${check.saw}`);
  console.log(`[verdict] ${fullSummary.verdict.ok ? "PASS" : "FAIL"}`);
  say(`logs: ${workerLogFile}, ${consoleLogFile}; summary ${join(root, "summary.json")}`);
  return fullSummary;
}

/**
 * Part B: the fenced, writable dispatch proof (`--dispatch-proof`), all inside a throwaway folder: its own database,
 * its own git repository and a stand-in `claude` (test/fake-claude-stream.mjs behind the real Claude transport). A
 * standalone `toolroll watch` runs exactly as a person starts it (its own engine, the off-loop dispatch thread, no test
 * seams) and must take three tasks end to end — an approved build, a build waiting on it (dependency unblock) and a
 * held build (hold expiry) — each within the latency budget of the moment it became eligible.
 */
async function dispatchProof(options) {
  const say = line => console.log(`dispatch-proof: ${line}`);
  if (process.platform !== "darwin") throw new Error("--dispatch-proof needs macOS (sandbox-exec)");
  if (!options.build) throw new Error("usage: shadow-run.mjs --build <worktree> --dispatch-proof");
  const checkout = realpathSync(options.build);
  const dist = join(checkout, "dist");
  const engineBin = findEngineBinary(checkout);
  if (engineBin === null) throw new Error("the candidate build has no toolroll-engine");
  const base = realpathSync(options.out ?? tmpdir());
  const root = mkdtempSync(join(base, "toolroll-dispatch-proof-"));
  chmodSync(root, 0o700);
  const state = join(root, "state"), world = join(root, "world"), repo = join(root, "repo"), binDir = join(root, "bin");
  for (const dir of [state, repo, binDir]) mkdirSync(dir, { mode: 0o700 });
  const dbPath = join(state, "orders.db");
  say(`folder ${root}`);

  const gitDir = join(root, "git-bin");
  mkdirSync(gitDir, { mode: 0o700 });
  const realGit = spawnSync("/usr/bin/xcrun", ["-f", "git"], { encoding: "utf8" });
  if (realGit.status === 0 && existsSync(realGit.stdout.trim())) symlinkSync(realGit.stdout.trim(), join(gitDir, "git"));
  // A stand-in `claude`: Claude's stream-json shape; for builds it writes one file and the brief's done handoff,
  // and for automatic build reviews it replies with valid empty-findings JSON without writing into the review scratch dir.
  const stub = join(binDir, "stand-in-agent.mjs");
  writeFileSync(stub, `import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
const say = event => process.stdout.write(JSON.stringify(event) + "\\n");
const DONE = /STANDING-ORDERS-DONE-[0-9a-f]{16}\\.json/;
let finished = false;
const finish = text => {
  if (finished) return;
  finished = true;
  const done = DONE.exec(text);
  const inv = [...new Set([...text.matchAll(/^\\| ([^\\s:]+:[^\\s\\[]+) \\[/gm)].map(m => m[1]))].map(id => ({ id, status: "satisfied", note: "Verified." }));
  const reply = done !== null ? "Wrote proof.txt." : JSON.stringify({ version: 1, findings: [], invariants: inv });
  if (done !== null) {
    writeFileSync("proof.txt", "built " + new Date().toISOString() + "\\n");
    writeFileSync(done[0], JSON.stringify({ version: 1, status: "completed", conclusion: "Wrote proof.txt." }));
  }
  say({ type: "assistant", message: { id: "msg-1", role: "assistant", content: [{ type: "text", text: reply }] }, parent_tool_use_id: null, session_id: "proof-session" });
  say({ type: "result", subtype: "success", is_error: false, session_id: "proof-session", result: reply, num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } });
  setTimeout(() => process.exit(0), 300);
};
say({ type: "system", subtype: "init", session_id: "proof-session", model: "sonnet" });
const argv = process.argv.slice(2).join(" ");
if (!process.argv.includes("--input-format") || DONE.test(argv)) finish(argv);
createInterface({ input: process.stdin }).on("line", line => finish(line)).on("close", () => finish(argv));
`, { mode: 0o644 });
  writeFileSync(join(binDir, "claude"), `#!/bin/sh
if [ "$1" = "--version" ]; then echo "2.1.290 (Claude Code)"; exit 0; fi
exec ${sbString(realpathSync(process.execPath))} ${sbString(stub)} "$@"
`, { mode: 0o755 });
  const git = args => {
    const ran = spawnSync(existsSync(join(gitDir, "git")) ? join(gitDir, "git") : "git", args, { cwd: repo, encoding: "utf8" });
    if (ran.status !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr}`);
  };
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "proof@example.com"]);
  git(["config", "user.name", "Proof"]);
  writeFileSync(join(repo, "README.md"), "dispatch proof\n");
  git(["add", "README.md"]);
  git(["commit", "-q", "-m", "init"]);

  const outer = { ...process.env, PATH: [gitDir, dirname(realpathSync(process.execPath)), "/usr/bin", "/bin"].join(":") };
  const made = isolatedEnvironment({
    root: world,
    owner: root,
    outer,
    first: [binDir],
    set: { TOOLROLL_DB: dbPath, TOOLROLL_NO_PLAN_PROBE: "1", TOOLROLL_NO_TASK_CLASSIFIER: "1", TOOLROLL_ENGINE_METRICS_EVERY_S: "2" },
  });
  const env = () => { assertIsolated(made.env, { root }); return made.env; };
  const profile = join(root, "fence-proof.sb");
  writeFileSync(profile, shadowFenceProfile({ root, checkout, repos: [repo], toolchain: gitToolchain() }), { mode: 0o600 });
  const inFence = argv => fenced(process.platform, profile, argv);

  const PROOF_SCRIPT = `
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const [dist, dbFile, repo, stateDir, budgetRaw] = process.argv.slice(-5);
const budgetMs = Number(budgetRaw);
const load = name => import(pathToFileURL(join(dist, name)).href);
const storeMod = await load("store.js");
const runnerMod = await load("runner.js");
const operate = await load("operate.js");
const checkMod = await load("check-levels.js");
const summaryMod = await load("approval-summary.js");
const log = [];
const runCli = async (cmd, args) => {
  const lines = [];
  const code = await operate.runOperate(cmd, ["--db", dbFile, "--json", ...args], l => lines.push(l));
  let json = {};
  try { json = JSON.parse(lines.at(-1) ?? "{}"); } catch { json = {}; }
  return { code, lines, json };
};
const must = (ran, what) => { if (ran.code !== 0) throw new Error(what + " failed: " + ran.lines.slice(-3).join(" | ")); return ran; };

const s0 = storeMod.openStore(dbFile);
let runnerToken = "";
try {
  checkMod.setProjectCheckLevel(s0, repo, "off", "owner", new Date());
  // The stand-in agent already runs inside this proof's own fence, where a second macOS sandbox can't be applied.
  s0.setUnfencedAgentsAllowed(true, "dispatch-proof", new Date());
  runnerToken = runnerMod.register(s0, { name: "proof-r1", host: "proof", capacity: 2, repos: [repo], agents: ["claude"], now: new Date() }).token;
} finally { s0.close(); }
const approverToken = String(must(await runCli("approver", ["add", "owner"]), "approver add").json.token);
for (const phase of ["build", "plan", "review"]) must(await runCli("config", ["set", phase, "--provider", "claude", "--model", "sonnet", "--as", "owner", "--token", approverToken]), "config " + phase);
const file = async (id, title) => {
  must(await runCli("task", ["add", title, "--id", id, "--repo", repo]), "task add " + id);
  must(await runCli("task", ["scope", id, "--goal", title, "--acceptance", "Done|manual-review"]), "task scope " + id);
};
const approveTask = async id => {
  // The preview answers "unconfirmed" with the digest a person would confirm.
  const digest = (await runCli("task", ["approve", id])).json.scope?.digest;
  if (typeof digest !== "string") throw new Error("approve preview " + id + " named no digest");
  const s = storeMod.openStore(dbFile);
  let terms;
  try { terms = summaryMod.approvalSummaryFor(s, id, new Date())?.key ?? "none"; } finally { s.close(); }
  must(await runCli("task", ["approve", id, "--yes", "--digest", String(digest), "--terms", terms, "--as", "owner", "--token", approverToken]), "approve " + id);
  return Date.now();
};
await file("t-1", "First proof build");
await file("t-2", "Build that waits on the first");
await file("t-3", "Held build");
{
  const s = storeMod.openStore(dbFile);
  try { s.handle.prepare("INSERT INTO task_edge (blocked, blocker) VALUES ('t-2', 't-1')").run(); } finally { s.close(); }
}

const eligibleAt = {};
const startedAt = {};
const watchStart = Date.now();
let phase = "start";
let observer = null;
let holdUntil = 0;
const deadline = watchStart + 120_000;
const runStart = id => {
  const ref = observer.lookupRef(id);
  if (ref === null) return null;
  const row = observer.handle.prepare("SELECT started_at FROM run WHERE task_ref = ? ORDER BY id ASC LIMIT 1").get(ref.id);
  return row === undefined ? null : Date.parse(String(row.started_at));
};
const code = await operate.runOperate("watch", [
  "--db", dbFile, "--runner", "proof-r1", "--token", runnerToken, "--repo", repo, "--pool", join(stateDir, "pool"),
  "--tick-every", "60000", "--reconcile-every", "60000", "--bridge-every", "60000",
], line => log.push(line), {
  shouldStop: () => {
    observer ??= storeMod.openStore(dbFile);
    if (Date.now() > deadline) { phase = "timed out in " + phase; return true; }
    if (phase === "start") {
      phase = "approving";
      void (async () => {
        // The watch is running: the person approves t-1 and t-2 now, and t-3 with a hold that lapses in 3 s.
        eligibleAt["t-1"] = await approveTask("t-1");
        await approveTask("t-2");
        const s = storeMod.openStore(dbFile);
        try {
          holdUntil = Date.now() + 3_000;
          s.hold(s.lookupRef("t-3").id, "proof: lapses on its own", new Date(holdUntil), new Date());
        } finally { s.close(); }
        await approveTask("t-3");
        eligibleAt["t-3"] = holdUntil;
        phase = "running";
      })().catch(error => { phase = "approve failed: " + error.message; });
      return false;
    }
    if (phase !== "running") return phase.startsWith("approve failed");
    for (const id of ["t-1", "t-2", "t-3"]) if (startedAt[id] === undefined) { const at = runStart(id); if (at !== null) startedAt[id] = at; }
    if (startedAt["t-2"] !== undefined && eligibleAt["t-2"] === undefined) { phase = "t-2 started before t-1 was done"; return true; }
    if (startedAt["t-3"] !== undefined && startedAt["t-3"] + 50 < holdUntil) { phase = "t-3 started inside its hold"; return true; }
    const t1Run = startedAt["t-1"] === undefined ? undefined : observer.handle.prepare("SELECT outcome FROM run WHERE task_ref = ? ORDER BY id ASC LIMIT 1").get(observer.lookupRef("t-1").id);
    if (eligibleAt["t-2"] === undefined && t1Run !== undefined && t1Run.outcome !== null) {
      // t-1's build ended (a result to review): the person marks it done, which unblocks t-2.
      eligibleAt["t-2"] = Date.now();
      observer.setTaskState("t-1", "done", new Date());
    }
    // Done once each task's build ran end to end: claimed, its checkout made, the agent run, the work kept (built).
    return ["t-1", "t-2", "t-3"].every(id => observer.handle.prepare("SELECT 1 FROM run WHERE task_ref = ? AND role = 'builder' AND outcome = 'built'").get(observer.lookupRef(id).id) !== undefined);
  },
});
observer?.close();
const latencies = Object.fromEntries(["t-1", "t-2", "t-3"].map(id => [id, startedAt[id] === undefined || eligibleAt[id] === undefined ? null : Math.max(0, startedAt[id] - eligibleAt[id])]));
const engineLines = log.filter(line => line.includes("engine metrics {"));
const lastMetrics = engineLines.length === 0 ? null : JSON.parse(engineLines.at(-1).slice(engineLines.at(-1).indexOf("engine metrics ") + 15));
const ok = phase === "running" && code === 0 && Object.values(latencies).every(ms => ms !== null && ms < budgetMs);
console.log(JSON.stringify({ ok, phase, code, latencies, budgetMs, elapsedMs: Date.now() - watchStart,
  engineLagMaxMs: lastMetrics?.engine_runtime_lag_ms?.max ?? null, popP99Us: lastMetrics?.dispatch_pop_us?.p99 ?? null,
  runHostEventLagMs: lastMetrics?.run_host_event_lag_ms ?? null,
  tail: ok ? [] : log.slice(-40) }));
process.exit(ok ? 0 : 1);
`;
  const scriptFile = join(root, "proof-driver.mjs");
  writeFileSync(scriptFile, PROOF_SCRIPT, { mode: 0o600 });
  const budgetMs = 2_000;
  const [cmd, ...args] = inFence([process.execPath, scriptFile, dist, dbPath, repo, state, String(budgetMs)]);
  const ran = spawnSync(cmd, args, { cwd: world, env: env(), encoding: "utf8", timeout: 180_000, maxBuffer: 16 * 1024 * 1024 });
  let result = null;
  try { result = JSON.parse(String(ran.stdout).trim().split("\n").at(-1)); } catch { result = null; }
  writeFileSync(join(root, "dispatch-proof.json"), JSON.stringify({ status: ran.status, result, stderr: String(ran.stderr).slice(-20_000) }, null, 2));
  if (result === null || result.ok !== true) {
    throw new Error(`FAIL (exit ${ran.status}): ${result === null ? String(ran.stderr).trim().split("\n").slice(-15).join("\n") : JSON.stringify(result, null, 2)}`);
  }
  if (!options.keep) rmSync(root, { recursive: true, force: true });
  const values = Object.values(result.latencies);
  say(`PASS in ${result.elapsedMs} ms: approved build, dependency unblock, hold expiry, each built end to end through standalone \`toolroll watch\``);
  const rhLag = result.runHostEventLagMs;
  const rhText = rhLag ? `, run-host lag n=${rhLag.count} p50=${rhLag.p50} ms p99=${rhLag.p99} ms max=${rhLag.max} ms` : "";
  say(`dispatch latency (eligible → run started): ${Object.entries(result.latencies).map(([id, ms]) => `${id} ${ms} ms`).join(", ")}; oldest eligible task waited ${Math.max(...values)} ms (budget ${budgetMs} ms); engine lag max ${result.engineLagMaxMs} ms, pop p99 ${result.popP99Us} µs${rhText}`);
  return result;
}

const HELP = `Shadow run: an unpublished build's worker + console (+ Rust engine) against this computer's real setup, fenced (docs/shadow-run.md).

  node scripts/shadow-run.mjs --build <worktree> --minutes N [--out <dir>] [--keep] [--runner <name>] [--live-db <file>] [--no-console] [--profile]
  node scripts/shadow-run.mjs --build <worktree> --dispatch-proof [--out <dir>] [--keep]
  node scripts/shadow-run.mjs --summarise <log> [--minutes N]`;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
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
  } else if (options.dispatchProof) {
    try { await dispatchProof(options); }
    catch (error) { console.error(`dispatch-proof failed: ${error?.message ?? error}`); process.exit(1); }
  } else {
    try { await shadowRun(options); }
    catch (error) { console.error(`shadow run failed: ${error?.message ?? error}`); process.exit(1); }
  }
}
