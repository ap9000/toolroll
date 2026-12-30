/**
 * The part of `npm run ready` that runs on each machine (scripts/ready.mjs starts it, here or over SSH).
 *
 * It holds the machine's lock for as long as it lives, runs the commands it is sent, and answers in JSON lines. It is
 * sent as text, so it imports only Node's own modules.
 *
 * The lock is an open transaction on a small SQLite file. The operating system drops it when this process ends, however it ends,
 * so nobody has to guess whether an old lock is stale. The commands themselves can outlive a killed worker, so
 * their process groups are written down, and the next run stays away while any of them is still alive.
 */
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, realpathSync, readdirSync, readFileSync, readSync, fstatSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";

const KEEP_RUNS = 5;
/** ready.mjs sends a line every 20 s. This much silence means it is gone, even when the connection still looks open. */
const SILENCE_MS = 180_000;
const say = message => process.stdout.write(JSON.stringify(message) + "\n");

function startOf(pid) {
  try { return execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { return ""; }
}

function groupAlive({ pid, started, leading }, signal = false) {
  try { process.kill(-pid, 0); } catch (error) { if (error.code !== "EPERM") return false; }
  // A group can outlive its leader. A live process with the leader's number after exit means reuse.
  try { process.kill(pid, 0); } catch (error) { if (error.code === "ESRCH") return true; }
  if (leading && !leading()) return false;
  const now = startOf(pid);
  if (now && started) return now === started;
  // Without ps, an open child handle still proves ownership. A saved record can hold a lock but never grant a kill.
  return !signal || leading?.() === true;
}

export function groupOf(child) {
  return { pid: child.pid, started: startOf(child.pid), leading: () => child.exitCode === null && child.signalCode === null };
}

export async function stopGroups(groups) {
  const ours = group => groupAlive(group, true);
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    for (const group of groups) {
      if (!ours(group)) continue;
      try { process.kill(-group.pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
    const until = performance.now() + 15_000; // guard: bound how long a command gets to clean up after SIGTERM
    while ((groups = groups.filter(ours)).length && performance.now() < until) {
      await new Promise(done => { setTimeout(done, 100); }); // guard: bound the rate of group probes
    }
    if (!groups.length) return;
  }
}

function readOwner(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}

/** Take the lock in `dir`. Returns `{ db }`, or `{ busy }` with what is known about who has it. */
function takeLock(dir) {
  const ownerFile = join(dir, "owner.json"), db = new DatabaseSync(join(dir, "lock.sqlite"));
  try { db.exec("PRAGMA busy_timeout = 0"); db.exec("BEGIN EXCLUSIVE"); }
  catch (error) {
    db.close();
    if (error.errcode !== 5) throw error;
    return { busy: { ...readOwner(ownerFile), left: false } };
  }
  const owner = readOwner(ownerFile), left = (owner?.groups ?? []).filter(group => groupAlive(group));
  if (left.length === 0) return { db };
  db.close();
  return { busy: { ...owner, groups: left, left: true } };
}

/** What a Vitest JSON report says, small enough to send. */
async function readReport(path, root, base, native) {
  let report;
  try { report = JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
  const files = [], failed = [];
  for (const one of report.testResults ?? []) {
    const file = String(one.name).startsWith(root + "/") ? String(one.name).slice(root.length + 1) : String(one.name);
    files.push(file);
    const tests = (one.assertionResults ?? []).filter(test => test.status === "failed");
    for (const test of tests) failed.push({ file, test: test.fullName, why: firstLine(test.failureMessages?.[0]) });
    if (one.status === "failed" && tests.length === 0) failed.push({ file, test: "", why: firstLine(one.message) || "The file failed before any test ran." });
  }
  if (base && !failed.length) {
    try {
      const { readReport: verify } = await import(pathToFileURL(join(base, "scripts/ci-shards.mjs")).href);
      const checked = verify(report, { root, base, native });
      if (!checked.ok) throw Error(checked.problem);
      if (checked.tests.notRun) verifyGitLane(report, path, root, base);
    } catch (error) {
      failed.push({ file: "", test: "", why: firstLine(error.stderr) || firstLine(error.message) });
    }
  }
  return { files, failed, ok: report.success === true && !failed.length };
}

// GitHub additionally checks the git lane with its own, stricter native-attack exception.
function verifyGitLane(report, path, root, base) {
  const command = JSON.parse(readFileSync(join(base, "package.json"), "utf8")).scripts["test:git"];
  if (!command.startsWith("vitest run ")) throw Error("Unknown git test selection.");
  const filters = command.slice("vitest run ".length).trim().split(/\s+/);
  const testResults = report.testResults.filter(one => filters.some(filter => one.name.slice(root.length + 1).includes(filter)));
  if (!testResults.some(one => one.assertionResults.some(test => test.status !== "passed"))) return;
  const file = path + ".git.json";
  writeFileSync(file, JSON.stringify({ success: report.success, testResults }));
  execFileSync(process.execPath, [join(base, "scripts/ci-no-skips.mjs"), file], { cwd: root, encoding: "utf8", stdio: "pipe" });
}

const firstLine = text => String(text ?? "").replaceAll(/\x1b\[[0-9;]*m/g, "").split("\n").find(line => line.trim() !== "")?.slice(0, 300) ?? "";

function tail(path) {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size, bytes = Buffer.alloc(Math.min(size, 6000));
    readSync(fd, bytes, 0, bytes.length, size - bytes.length);
    return bytes.toString("utf8").replaceAll(/\x1b\[[0-9;]*m/g, "");
  } finally { closeSync(fd); }
}

/** The journeys that failed, from a journey script's own log: its "- ❌ name" lines, each with the reason below it, or
 * for the iPhone's the first reason Xcode gives. */
function failedJourneys(text) {
  const lines = text.split("\n"), phone = new Map();
  for (const [, test, why] of text.matchAll(/^shard \d+: .*error: -\[\S+ (test\w+)\] : (.+)$/gm)) if (!phone.has(test)) phone.set(test, { file: "", test, why: why.slice(0, 300) });
  return phone.size > 0 ? [...phone.values()] : lines.flatMap((line, at) => {
    const name = /^\s*- ❌ (.+)$/.exec(line)?.[1];
    return name === undefined ? [] : [{ file: "", test: name, why: lines[at + 1]?.trim().replace(/^- /, "").slice(0, 300) ?? "" }];
  });
}

function work(input) {
  const groups = new Map();
  let dir, base, db, ownerFile, label, heard = performance.now(), stopping = false;
  const expand = value => value === "~" || value.startsWith("~/") ? homedir() + value.slice(1) : value;
  const inside = path => isAbsolute(expand(path)) ? expand(path) : join(base, path);

  function writeOwner() {
    writeFileSync(ownerFile + ".new", JSON.stringify({ label, pid: process.pid, groups: [...groups.values()] }));
    renameSync(ownerFile + ".new", ownerFile);
  }

  function start(config) {
    base = expand(config.folder);
    dir = join(base, "ready");
    label = config.label;
    ownerFile = join(dir, "owner.json");
    mkdirSync(join(dir, "runs"), { recursive: true });
    const lock = takeLock(dir);
    if (lock.busy) { say({ busy: lock.busy }); process.exit(0); }
    // Kept in a variable that lives as long as the process: closing it would give the lock away.
    db = lock.db;
    writeOwner();
    const old = readdirSync(join(dir, "runs")).sort().slice(0, -KEEP_RUNS);
    for (const run of old) rmSync(join(dir, "runs", run), { recursive: true, force: true });
    mkdirSync(join(dir, "runs", config.run), { recursive: true });
    // Only these names reach the tests: a token in the person's shell stays there.
    const env = { LANG: "en_US.UTF-8", ...Object.fromEntries(["HOME", "USER", "LOGNAME", "SHELL", "LANG", "TMPDIR"].flatMap(name => process.env[name] ? [[name, process.env[name]]] : [])) };
    env.PATH = [...config.path.map(inside), process.env.PATH ?? "/usr/bin:/bin"].join(delimiter);
    for (const [name, value] of Object.entries(config.env)) env[name] = expand(value);
    const works = (command, ...args) => { try { execFileSync(command, args, { env, stdio: "ignore", timeout: 20_000, killSignal: "SIGKILL" }); return true; } catch { return false; } };
    const version = () => { try { return execFileSync("node", ["--version"], { env, encoding: "utf8" }).trim(); } catch { return ""; } };
    const browsers = env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");
    const node26 = config.node26 === undefined ? undefined : inside(config.node26);
    return {
      env, node26,
      ready: {
        platform: `${process.platform}-${process.arch}`, dir, node: version(),
        can: [works("xcodebuild", "-version") && "xcode", works("docker", "info") && "docker", existsSync(browsers) && "browser",
          node26 !== undefined && works(join(node26, "node"), "-e", "process.exit(process.versions.node.startsWith('26.') ? 0 : 1)") && "node26"].filter(Boolean),
      },
    };
  }

  let setup;
  function run({ id, name, argv, cwd = "copy", env = {}, report, node26, files }) {
    const folder = join(dir, "runs", setup.run), log = join(folder, name + ".log"), at = performance.now();
    const fill = text => text.replaceAll("{out}", join(folder, name)).replaceAll("{dir}", dir);
    const full = { ...setup.env, ...Object.fromEntries(Object.entries(env).map(([key, value]) => [key, fill(value)])) };
    if (node26) full.PATH = setup.node26 + delimiter + full.PATH;
    const fd = openSync(log, "a");
    const child = spawn(argv[0], argv.slice(1).map(fill), { cwd: join(dir, cwd), env: full, detached: true, stdio: ["ignore", fd, fd] });
    closeSync(fd);
    let failed;
    child.once("error", error => { failed = error.message; });
    if (child.pid !== undefined) { groups.set(id, groupOf(child)); writeOwner(); }
    async function finish(code, signal) {
      if (groups.has(id) && !groupAlive(groups.get(id))) groups.delete(id);
      writeOwner();
      const result = report ? await readReport(fill(report), realpathSync(join(dir, cwd)), files && join(dir, "base"), full.TOOLROLL_REQUIRE_NATIVE) : { failed: code === 0 ? [] : failedJourneys(readFileSync(log, "utf8")) };
      rmSync(join(folder, name, "build"), { recursive: true, force: true });
      say({ id, code, signal, error: failed, seconds: Math.round((performance.now() - at) / 1000), log, report: result, tail: code === 0 ? "" : tail(log) });
    }
    child.once("close", (code, signal) => {
      void finish(code, signal).catch(error => say({ id, code: 1, log, error: firstLine(error.message) }));
    });
  }

  async function stop() {
    if (stopping) return;
    stopping = true;
    await stopGroups([...groups.values()]);
    if (![...groups.values()].some(group => groupAlive(group)) && ownerFile) rmSync(ownerFile, { force: true });
    db?.close();
    process.exit(0);
  }

  const lines = createInterface({ input });
  lines.on("line", line => {
    heard = performance.now();
    if (line === "" || stopping) return;
    const message = JSON.parse(line);
    if (message.start) { setup = { ...start(message.start), run: message.start.run }; say({ ready: setup.ready }); }
    else if (message.put) {
      const path = join(dir, message.put.path);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, Buffer.from(message.put.data, "base64"));
      chmodSync(path, 0o755);
      say({ id: message.id, code: 0 });
    } else if (message.get) say({ id: message.id, code: 0, data: readFileSync(join(dir, message.get)).toString("base64") });
    else if (message.argv) run(message);
  });
  lines.on("close", () => { void stop(); });
  process.on("SIGINT", () => { void stop(); });
  process.on("SIGTERM", () => { void stop(); });
  setInterval(() => { if (performance.now() - heard > SILENCE_MS) void stop(); }, 5000);
}

if (import.meta.url.startsWith("data:") || (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) work(process.stdin);
