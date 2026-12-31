#!/usr/bin/env node
/**
 * npm run ready: prove the last commit against the checks GitHub requires, before pushing it.
 *
 *   npm run ready [-- --plan] [-- --wait] [-- --base <ref>] [-- --repeat <times> <test file>…]
 *
 * It copies the commit to each machine, runs the quick checks first and stops there if one fails. Then it runs every
 * test and journey once, without stopping at a failure. It ends with one list of everything that failed, and keeps a
 * proof for that exact code (ready-proof.mjs) that check:push reads.
 *
 * --plan says what would run and runs nothing. --wait waits for a busy machine. --repeat also runs the test files you
 * name that many times more, to look for a flaky one.
 *
 * Machines come from ~/.config/toolroll-ready/machines.json (CONTRIBUTING.md shows it), or TOOLROLL_READY_CONFIG.
 * Without it, this machine runs everything. Which checks this covers is in ready-checks.mjs.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { availableParallelism, homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { pushPlan } from "./check-push.mjs";
import { inventory } from "./ci-shards.mjs";
import { FILE_OVERHEAD_SECONDS, planShards, readTimings, weightOf } from "./ci-timings.mjs";
import { globMatches } from "./gate-changes.mjs";
import { affectedJourneys, changesSince, journeyFilters } from "./journey-words.mjs";
import { baseOf, rustWorkspace } from "./gate-premerge.mjs";
import { judgeCommit } from "./ready-commit.mjs";
import { journeyRun, mappingProblems, pullRequestJobs, REQUIRED, requiredChecks } from "./ready-checks.mjs";
import { buildCopy, COPIES } from "./build-copies.mjs";
import { groupOf, stopGroups } from "./ready-worker.mjs";
import { scopeOf, treeOf, writeProof } from "./ready-proof.mjs";

/** The Node that CI's required test jobs use. Another one would prove something else. */
const NODE = "24";
/** Few enough that a long file doesn't leave most workers idle at the end of each part, enough to share out. */
const SUITE_PARTS = 8;
const SSH = ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=20"];
const git = (root, ...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }).trim();
const quote = text => `'${text.replaceAll("'", `'\\''`)}'`;
const remote = path => path.startsWith("~/") ? `"$HOME"/${quote(path.slice(2))}` : quote(path);

/** The machines in a config, checked. Messages name a machine, never its address. */
export function machinesOf(config) {
  const names = new Set();
  if (!Array.isArray(config?.machines) || config.machines.length === 0) throw Error("The machines file needs a list called machines.");
  return config.machines.map(({ name, host, folder, workers, sideBySide = 1, path = [], env = {}, node26, iphone }) => {
    if (typeof name !== "string" || name === "" || names.has(name)) throw Error("Each machine needs a name of its own.");
    names.add(name);
    // A leading dash would reach ssh as an option.
    if (host !== undefined && !/^[^\s-]\S*$/.test(host)) throw Error(`The host for ${name} isn't usable.`);
    if (typeof folder !== "string" || !/^(?:~\/|\/)./.test(folder)) throw Error(`Give ${name} a folder that starts with ~/ or /.`);
    if (!Number.isInteger(workers) || workers < 1 || workers > 64) throw Error(`Give ${name} between 1 and 64 workers.`);
    if (!Number.isInteger(sideBySide) || sideBySide < 1 || sideBySide > 8) throw Error(`sideBySide for ${name} must be between 1 and 8.`);
    if (iphone !== undefined && !/^[\dA-F-]{36}$/.test(iphone)) throw Error(`iphone for ${name} must be the ID of a Simulator there.`);
    return { name, host, folder, workers, sideBySide, path, env, node26, iphone };
  });
}

export function readMachines() {
  const file = process.env.TOOLROLL_READY_CONFIG ?? join(homedir(), ".config/toolroll-ready/machines.json");
  if (existsSync(file)) return machinesOf(JSON.parse(readFileSync(file, "utf8")));
  return machinesOf({ machines: [{ name: "this machine", folder: "~/.cache/toolroll-ready", workers: Math.max(2, Math.floor(availableParallelism() / 2)) }] });
}

/** One machine's worker (ready-worker.mjs): started here or over SSH, talked to in JSON lines. */
export class Machine {
  #child; #waiting = new Map(); #next = 0; #errors = ""; #beat; #first; #budgets;
  running = new Set();
  gone = false;

  constructor(config) { Object.assign(this, config); }

  /** Start the worker. Returns what it says: `{ ready }`, `{ busy }`, or `{ error }`. */
  open({ run, label }) {
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "ready-worker.mjs"), "utf8");
    const code = `import("data:text/javascript;base64,${Buffer.from(source).toString("base64")}")`;
    const path = this.host ? this.path : [dirname(process.execPath), ...this.path];
    this.gone = false;
    this.#budgets = undefined;
    if (this.host) {
      const bins = path.map(one => remote(/^[~/]/.test(one) ? one : `${this.folder}/${one}`)).join(":");
      this.#child = spawn("ssh", [...SSH, this.host, `PATH=${bins}${bins ? ":" : ""}"$PATH"; export PATH; exec node -e '${code}'`], { stdio: "pipe", detached: true });
    } else this.#child = spawn(process.execPath, ["-e", code], { stdio: "pipe", detached: true });
    const child = this.#child;
    this.closed = new Promise(done => {
      const end = () => {
        this.gone = true;
        clearInterval(this.#beat);
        for (const answer of this.#waiting.values()) answer({ lost: true });
        this.#waiting.clear();
        done();
      };
      child.once("error", error => { this.#errors += error.message; end(); });
      child.once("close", end);
    });
    child.stdin.on("error", () => { /* the close above reports it */ });
    child.stderr.on("data", data => { this.#errors = (this.#errors + data).slice(-2000); });
    createInterface({ input: child.stdout }).on("line", line => {
      const message = JSON.parse(line);
      if (message.id === undefined) this.#first(message);
      else { this.#waiting.get(message.id)?.(message); this.#waiting.delete(message.id); }
    });
    this.#beat = setInterval(() => child.stdin.write("\n"), 20_000);
    const first = new Promise(done => { this.#first = done; });
    child.stdin.write(JSON.stringify({ start: { folder: this.folder, path, env: this.env, node26: this.node26, run, label } }) + "\n");
    return Promise.race([first, this.closed.then(() => ({ error: this.words(this.#errors) || "It didn't start." }))]);
  }

  /** Text from the machine without its address. */
  words(text) { return this.host ? text.replaceAll(this.host, this.name).replaceAll(this.host.split("@").at(-1), this.name).trim() : text.trim(); }

  send(message) {
    const id = ++this.#next;
    if (this.gone) return Promise.resolve({ lost: true });
    return new Promise(done => {
      this.#waiting.set(id, done);
      this.#child.stdin.write(JSON.stringify({ ...message, id }) + "\n");
    });
  }

  async run(part) {
    if (part.id === "wire" || part.id === "pages") {
      this.#budgets ??= this.send({ name: "prepare budgets", cwd: ".", argv: ["bash", "-c", BUDGETS] });
      const prepared = await this.#budgets;
      if (prepared.code !== 0) return prepared;
      part = { ...part, cwd: "budgets" };
    }
    const env = part.env?.CARGO_TARGET_DIR && this.cargo ? { ...part.env, CARGO_TARGET_DIR: this.cargo } : part.env;
    return this.send({ ...part, env, argv: part.argv.map(one => one.replaceAll("{workers}", String(this.workers)).replaceAll("{iphone}", this.iphone ?? "")) });
  }

  /** Two Vitest runs in one copy share its build, so a machine never has two at once. */
  takes(part) {
    if (this.gone || this.running.size >= this.sideBySide || part.needs?.some(one => !this.can.includes(one))) return false;
    return !(part.vitest && [...this.running].some(one => one.vitest));
  }

  repository() {
    const inside = this.folder.replace(/^~\//, this.host ? "" : homedir() + "/") + "/ready/repo.git";
    return this.host ? `${this.host}:${inside}` : inside;
  }

  async close() {
    clearInterval(this.#beat);
    if (!this.#child?.stdin.writableEnded) this.#child?.stdin.end();
    await this.closed;
  }
}

// Recreate the judges after the build. Only its output crosses over from the writable checkout.
const BUDGETS = `set -eo pipefail
rm -rf budgets && mkdir budgets
git -C repo.git archive refs/heads/main | tar xf - -C budgets
rm -rf budgets/src budgets/design budgets/test/perf/*ceilings.json
git -C repo.git archive refs/heads/ready src design 'test/perf/*ceilings.json' | tar xf - -C budgets
test -d copy/dist && test ! -L copy/dist
test -z "$(find copy/dist -type l -print -quit)"
cp -R copy/dist budgets/dist
cd budgets
npm ci --ignore-scripts --no-audit --no-fund`;

const CHECKOUT = `set -e
[ -d copy/.git ] || git clone -q --no-checkout repo.git copy
rm -rf base && mkdir base
set -o pipefail
git -C repo.git archive "$2" scripts package.json $(git -C repo.git ls-tree --name-only "$2" src test/attacks) | tar xf - -C base
cd copy
git fetch -q origin
git checkout -q --detach --force "$1"
git clean -qfd
rm -rf tui/target
want="$(git hash-object package-lock.json) $(node --version)"
[ -d node_modules ] && [ "$(cat ../installed 2>/dev/null)" = "$want" ] && exit 0
rm -f ../installed
npm ci --no-audit --no-fund
echo "$want" > ../installed`;

async function step(machine, part) {
  const result = await machine.run(part);
  if (result.code !== 0) throw Error(result.lost ? "The connection was lost." : `${part.name} failed.\n${machine.words(result.error ?? result.tail ?? "").split("\n").slice(-12).join("\n")}`);
}

export function requireCopies(root, machines) {
  const list = git(root, "rev-parse", "--path-format=absolute", "--git-path", `hooks/${COPIES}`);
  const missing = machines.map(one => one.repository()).filter(address => !buildCopy(address, list));
  if (missing.length) throw Error(`Build folder not listed. Before copying, add these exact lines to ${list}:\n${missing.join("\n")}`);
}

/** Put the commit on a machine and install its packages. */
export async function checkOut(root, machine, { sha, base }) {
  requireCopies(root, [machine]);
  await step(machine, { name: "repository", cwd: ".", argv: ["git", "init", "-q", "--bare", "repo.git"] });
  try {
    execFileSync("git", ["push", "--quiet", "--force", machine.repository(), `${sha}:refs/heads/ready`, `${base}:refs/heads/main`],
      { cwd: root, stdio: ["ignore", "ignore", "pipe"], encoding: "utf8", env: { ...process.env, GIT_SSH_COMMAND: ["ssh", ...SSH].join(" ") } });
  } catch (error) { throw Error(`The commit couldn't be copied.\n${machine.words(String(error.stderr ?? error.message))}`, { cause: error }); }
  await step(machine, { name: "checkout", cwd: ".", argv: ["bash", "-c", CHECKOUT, "ready", sha, base] });
}

/** Build on a machine. The first one builds the engine; the others of its kind get that binary, so they need no Rust.
 * Cargo builds outside the copy: GitHub's copies hold the engine in dist only, and a second one in tui/target hides a test
 * that can't find the first. */
export async function build(machine, engine) {
  await step(machine, { name: "build", argv: ["npm", "run", "build:dist"] });
  const from = await engine;
  const path = `copy/dist/engine/${machine.platform}/toolroll-engine`;
  if (from?.platform === machine.platform) await machine.send({ put: { path, data: from.data } });
  else await step(machine, { name: "engine", argv: ["node", "scripts/engine-build.mjs", "--ensure", "--profile", "ci"], env: { CARGO_TARGET_DIR: "{dir}/cargo" } });
  await step(machine, { name: "engine check", argv: ["node", "scripts/engine-build.mjs", "--verify-host", "dist/engine"] });
  if (from === null) return { platform: machine.platform, data: (await machine.send({ get: path })).data };
  return from;
}

const vitest = (name, files, extra = {}) => ({
  name, files, vitest: true, report: "{out}.json", minutes: 0,
  env: { CI: "true", TOOLROLL_REQUIRE_NATIVE: process.platform, TOOLROLL_TEST_LANE: "all" },
  argv: ["npx", "vitest", "run", "--bail=0", "--maxWorkers={workers}", "--reporter=default", "--reporter=json", "--outputFile.json={out}.json", ...files],
  ...extra,
});

/** Ask one of CI's own scope rules, so what CI skips is skipped here. */
function scope(root, script, base, sha, ...more) {
  const out = execFileSync(process.execPath, [join(root, "scripts", script), "decide", "--base", base, "--head", sha, "--root", root, ...more], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return Object.fromEntries(out.trim().split("\n").map(line => line.split("=")));
}

/** Whether these changed files start a workflow that names its own paths. */
export const startsFor = (jobs, file, changed) => jobs.some(job => job.file === file && job.paths?.some(pattern => changed.some(path => globMatches(pattern, path))));

/** The iPhone journeys a change concerns, as the runner's filters: all of them ([]) for a release, null for none. */
export function phoneJourneys(root, base, branch) {
  if (scopeOf(branch) === "release") return { run: [], silent: [] };
  const { journeys, shared, silent } = affectedJourneys(root, changesSince(root, base));
  const filters = journeys.size ? journeyFilters(root, journeys.keys()) : [];
  if (shared.size) filters.push("--smoke");
  return { run: filters.length ? filters : null, silent };
}

/** Everything `ready` would run for this commit: `quick` parts, `parts`, and `skipped` (part → why CI skips it too). */
export function planOf(root, { sha, base, branch, repeat = null }) {
  const jobs = pullRequestJobs(root), problems = mappingProblems(jobs);
  if (problems.length > 0) throw Error(problems.join("\n"));
  const areas = scope(root, "ci-scope.mjs", base, sha, "--event", "pull_request", "--head-ref", branch).areas;
  const swift = scope(root, "ci-swift-scope.mjs", base, sha), upgrade = scope(root, "ci-upgrade-scope.mjs", base, sha).upgrade;
  const changed = git(root, "diff", "--name-only", "-z", "--no-renames", base, sha, "--").split("\0").filter(Boolean);
  const skipped = {}, skip = (ids, why) => { for (const id of ids) skipped[id] = why; };

  // Guard checks and gate changes judge the commit itself, on this computer (ready-commit.mjs).
  const quick = [
    { id: "types", name: "types", argv: ["npm", "run", "typecheck"] },
    { id: "clean", name: "lint and dead code", argv: ["npm", "run", "check:clean"] },
    { id: "journey-words", name: "iPhone journeys' words and steps", argv: ["node", "scripts/journey-words.mjs"] },
    { id: "licences", name: "licences", argv: ["bash", "-c", "node --test scripts/licence-check.test.mjs && node scripts/licence-check.mjs"] },
  ];
  // CI resolves the Mac package lock on every run. Its answer can only change with these two files.
  if (changed.some(file => /^mac\/Package\.(?:swift|resolved)$/.test(file))) quick.push({ id: "mac-lock", name: "Mac package versions", needs: ["xcode"],
    argv: ["bash", "-c", "bash mac/scripts/seed-ghostty.sh --fetch && swift package --package-path mac --force-resolved-versions show-dependencies --format json > /dev/null"] });
  else skip(["mac-lock"], "The Mac package versions didn't change.");

  const files = inventory(root), timings = readTimings(), { scans } = pushPlan(root, base, (...args) => git(root, ...args));
  // The tests that read the whole repository fail most often for small slips, so they go first.
  const rest = files.filter(file => !scans.includes(file));
  const { plan } = planShards(rest, timings, SUITE_PARTS, { platform: process.platform, workers: 8 });
  const seconds = list => list.reduce((sum, file) => sum + weightOf(file, timings, process.platform) + FILE_OVERHEAD_SECONDS, 0);
  const parts = [vitest("tests that read the repository", scans, { id: "suite", work: seconds(scans) })];

  if (areas === "docs-only") skip(["journeys-core", "journeys-flows", "journeys-roadmap", "journeys-app", "contracts", "deck"], "Only documentation changed.");
  else {
    const journeys = (id, script, job, minutes, needs = ["browser"]) => {
      const { groups, env } = journeyRun(jobs, job);
      return { id, name: id.replace("-", " "), minutes, needs, env,
        argv: ["node", "scripts/e2e-parallel.mjs", `scripts/${script}-e2e.mjs`, "--skip-build", "--journeys", "scripted", "--at-once", "3", "--output", "{out}", ...groups ? ["--run-groups", groups] : [], "--every-group"] };
    };
    parts.push(
      journeys("journeys-app", "app", "journeys", 9, ["browser", "docker"]), journeys("journeys-core", "app", "journeys-core", 4),
      journeys("journeys-flows", "flows", "journeys-flows", 2), journeys("journeys-roadmap", "roadmap", "journeys-roadmap", 1),
      { id: "deck", name: "decide deck", minutes: 1, needs: ["browser"], env: { CI: "true" }, argv: ["node", "scripts/decide-deck-e2e.mjs", "--journeys", "scripted", "--skip-build", "--output", "{out}"] },
      { id: "contracts", name: "browser contracts", minutes: 2, needs: ["browser"], vitest: true, report: "{out}.json", env: { CI: "true" },
        argv: ["npx", "vitest", "run", "--config", "test/e2e/vitest.config.ts", "--maxWorkers=3", "--reporter=default", "--reporter=json", "--outputFile.json={out}.json"] },
    );
  }
  if (swift.tests === "run") parts.push({ id: "swift", name: "swift tests", minutes: 4, needs: ["xcode"], argv: ["swift", "test", "--package-path", "ios/Packages/ToolrollCompanionCore"] });
  else skip(["swift"], "No Swift change.");
  if (changed.some(file => file.startsWith("swift/"))) parts.push({ id: "swift-shared", name: "shared Swift tests", minutes: 3, needs: ["xcode"], argv: ["swift", "test", "--package-path", "swift/ToolrollShared"] });
  // GitHub builds the Mac app only for its bridge. A release builds all of it, so it's built and tested here first.
  if (changed.some(file => /^(?:mac|swift)\//.test(file))) parts.push({ id: "mac-tests", name: "Mac app build and tests", minutes: 9, needs: ["xcode"],
    argv: ["bash", "-c", "bash mac/scripts/seed-ghostty.sh --fetch && swift build --package-path mac --force-resolved-versions && bash mac/scripts/test.sh --force-resolved-versions"] });
  if (startsFor(jobs, "mac-bridge.yml", changed)) parts.push({ id: "mac-bridge", name: "Mac bridge, unsigned", minutes: 9, needs: ["xcode"], env: { CARGO_TARGET_DIR: "{dir}/cargo" },
    argv: ["bash", "-c", "bash mac/scripts/seed-ghostty.sh --fetch && bash mac/scripts/verify-computer-use.sh tests && bash mac/scripts/verify-computer-use.sh build"] });
  if (swift.app === "run") for (const [id, minutes] of [["ios-debug", 6], ["ios-device", 5]]) {
    parts.push({ id, name: `iPhone ${id.slice(4)} build`, minutes, needs: ["xcode"], env: { IOS_SIMULATOR_ARCHS: "arm64" }, argv: ["bash", "ios/scripts/build-ci.sh", id.slice(4), "{out}/build"] });
  } else skip(["ios-debug", "ios-device"], "No iPhone app change.");
  if (upgrade === "run") parts.push({ id: "upgrade", name: "upgrade path", minutes: 5, env: { CI: "true", TOOLROLL_UPGRADE_CACHE: "{dir}/upgrade-cache" }, argv: ["node", "scripts/upgrade-path.mjs"] });
  else skip(["upgrade"], "Nothing here can affect an upgrade.");
  // One repeat visit is enough for its verdict: it judges bytes and requests, and only reports how long a page took.
  if (startsFor(jobs, "wire-budgets.yml", changed) || changed.some(path => path.startsWith("design/"))) parts.push({ id: "wire", name: "data limits", minutes: 3, vitest: true, argv: ["npm", "run", "test:perf:wire"] }, { id: "pages", name: "page sizes", minutes: 3, needs: ["browser"], argv: ["node", "scripts/speed-budget.mjs", "--samples", "1", "--output", "{out}"] });
  parts.push(vitest("SQLite on Node 26", ["src/sqlite-compat.test.ts", "src/store.test.ts", "src/sqlite-telemetry.test.ts"], { id: "node26", node26: true, needs: ["node26"], minutes: 1, env: { CI: "true" } }));
  for (let at = 0; at < SUITE_PARTS; at++) {
    const mine = rest.filter(file => plan.get(file) === at);
    if (mine.length > 0) parts.push(vitest(`tests ${at + 1} of ${SUITE_PARTS}`, mine, { id: "suite", work: seconds(mine) }));
  }
  if (startsFor(jobs, "rust.yml", changed)) parts.push({ id: "rust", name: "Rust", minutes: 6, cwd: "copy/tui",
    argv: ["bash", "-c", rustWorkspace.map(({ file, args }) => [file, ...args].join(" ")).join(" && ")], env: { CARGO_TARGET_DIR: "{dir}/cargo" } });
  const { run: phone, silent } = phoneJourneys(root, base, branch);
  if (phone !== null) parts.push({ id: "iphone", name: phone.length === 0 ? "every iPhone journey" : phone[0] === "--smoke" ? "the short set of iPhone journeys" : `iPhone journeys this touches (${phone.length})`,
    minutes: phone.length === 0 ? 35 : 4 + phone.length, needs: ["xcode", "iphone"], argv: ["bash", "ios/scripts/run-ui-journeys.sh", "{iphone}", ...phone, "--out", "{out}"] });
  if (repeat !== null) for (let at = 1; at <= repeat.times; at++) {
    parts.push(vitest(`repeat ${at} of ${repeat.times}`, repeat.files, { id: "repeat", of: repeat.times, work: seconds(repeat.files) }));
  }
  return { jobs, quick, parts, skipped, repeat, silent };
}

/** What this clone's own pre-push hook would say of the commit, or null without one. A push of the same files then doesn't
 * repeat its slow part, the page budgets. */
export function hookPart(root, { sha, branch, signal }) {
  const hook = git(root, "rev-parse", "--path-format=absolute", "--git-path", "hooks/pre-push");
  if (!existsSync(join(hook, "../toolroll-pre-push"))) return null;
  let there = "0".repeat(40);
  try { there = git(root, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}^{commit}`); } catch { /* a new branch */ }
  const start = performance.now(), part = { id: "hook", name: "pre-push hook" };
  return new Promise(resolve => {
    const child = spawn(hook, [], { cwd: root, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const groups = child.pid ? [groupOf(child)] : [];
    let tail = "", stopping;
    const stop = () => stopping ??= stopGroups(groups);
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
    const done = async code => {
      await stop();
      signal?.removeEventListener("abort", stop);
      resolve({ part, code: signal?.aborted ? 1 : code, tail, seconds: Math.round((performance.now() - start) / 1000) });
    };
    for (const from of [child.stdout, child.stderr]) from.setEncoding("utf8").on("data", text => { tail += text; });
    child.on("error", error => { tail += error.message; });
    child.once("exit", stop);
    child.once("close", code => { void done(code ?? 1); });
    child.stdin.on("error", () => { /* it ended before reading, and says why */ });
    child.stdin.end(`refs/heads/${branch} ${sha} refs/heads/${branch} ${there}\n`);
  });
}

/** Run every part on whichever machine is free. `machines` may still be getting ready. Never stops at a failure. */
export async function drain(machines, parts, print = console.log) {
  const waiting = [...parts], results = [], running = new Set(), coming = new Set(machines.map(one => one.prepared).filter(Boolean));
  for (const one of coming) void one.then(() => coming.delete(one));
  for (;;) {
    for (const machine of machines) {
      if (!machine.usable) continue;
      for (let at; (at = waiting.findIndex(part => machine.takes(part))) >= 0;) {
        const [part] = waiting.splice(at, 1);
        machine.running.add(part);
        const job = machine.run(part).then(result => {
          machine.running.delete(part);
          running.delete(job);
          if (result.lost) { machine.usable = false; print(`Lost ${machine.name}. "${part.name}" goes to another machine.`); waiting.unshift(part); return; }
          results.push({ part, machine: machine.name, ...result, tail: machine.words(result.tail ?? "") });
          print(`${passed(part, result) ? "PASS" : "FAIL"} ${part.name} (${machine.name}, ${minutes(result.seconds)})`);
        });
        running.add(job);
      }
    }
    if (running.size === 0 && coming.size === 0) break;
    await Promise.race([...running, ...coming]);
  }
  // Nothing left could take these: either no machine has what they need, or the ones that do are gone.
  for (const part of waiting) results.push({ part, missing: machines.some(one => (part.needs ?? []).every(need => one.can.includes(need))) ? "lost" : "needs" });
  return results;
}

const minutes = seconds => seconds < 90 ? `${seconds} s` : `${Math.round(seconds / 6) / 10} min`;
const notRun = (part, result) => (part.files ?? []).filter(file => !result.report?.files?.includes(file));
const passed = (part, result) => result.code === 0 && (!part.report || result.report?.ok === true) && notRun(part, result).length === 0;

/** One entry per thing that failed, a repeated test counted once with how often. */
export function failuresOf(results) {
  const found = new Map();
  const add = (part, entry) => {
    const key = [part.id === "repeat" ? "repeat" : part.name, entry.file, entry.test].join("\0"), was = found.get(key);
    if (was) was.times++;
    else found.set(key, { ...entry, part: part.name, ...part.id === "repeat" ? { part: "repeats", of: part.of } : {}, id: part.id, times: 1 });
  };
  for (const result of results) {
    const { part } = result;
    if (result.missing === "lost") add(part, { file: "", test: "", why: "It never finished: its machine was lost." });
    if (result.missing || passed(part, result)) continue;
    const failed = result.report?.failed ?? [], missing = notRun(part, result);
    for (const one of failed) add(part, { ...one, machine: result.machine, log: result.log });
    if (result.report && missing.length > 0) add(part, { file: "", test: "", why: `${missing.length} test file${missing.length === 1 ? "" : "s"} never ran: ${missing.slice(0, 5).join(", ")}`, machine: result.machine, log: result.log });
    else if (failed.length === 0) add(part, { file: "", test: "", why: result.error ?? (part.report && !result.report?.ok ? "No passing test report." : result.tail.trim().split("\n").slice(-8).join("\n")), machine: result.machine, log: result.log });
  }
  return [...found.values()];
}

/** What the results say about each check main requires. */
export function verdicts(checks, results, skipped) {
  const failed = new Set(failuresOf(results).map(one => one.id)), missing = new Map(results.filter(one => one.missing === "needs").map(({ part }) => [part.id, part.needs]));
  const ran = new Set(results.filter(one => !one.missing).map(({ part }) => part.id));
  return checks.map(({ check, parts, gap, none, nightly }) => {
    if (nightly) return { check, state: "not needed", why: "GitHub runs it at night, not on pull requests." };
    if (none) return { check, state: "not covered", why: none };
    const needs = parts.filter(id => missing.has(id));
    if (parts.some(id => failed.has(id))) return { check, state: "failed" };
    if (needs.length > 0) return { check, state: "not covered", why: `No machine here has ${[...new Set(needs.flatMap(id => missing.get(id)))].join(" and ")}.` };
    const own = parts.filter(id => id !== "build");
    if (own.length > 0 && own.every(id => skipped[id])) return { check, state: "not needed", why: skipped[own[0]] };
    const unknown = own.filter(id => !ran.has(id) && !skipped[id]);
    if (unknown.length > 0) return { check, state: "not covered", why: `Nothing ran for ${unknown.join(", ")}.` };
    return { check, state: "passed", ...gap ? { why: gap } : {} };
  });
}

function report(checks, failures) {
  const lines = ["", ...checks.filter(one => one.state !== "not needed").map(({ check, state, why }) => `${{ passed: "PASS", failed: "FAIL", "not covered": "NOT COVERED" }[state]} ${check}${why ? ` — ${why}` : ""}`)];
  if (failures.length > 0) lines.push("", `${failures.length} failure${failures.length === 1 ? "" : "s"}:`);
  for (const { part, file, test, why, times, of, machine, log } of failures) {
    lines.push(`- ${[file, test].filter(Boolean).join(" › ") || part}${of ? ` (failed ${times} of ${of} repeats)` : ""}`);
    if (why) lines.push(...why.split("\n").map(line => `    ${line}`));
    if (log) lines.push(`    ${machine}: ${log}`);
  }
  return lines.join("\n");
}

/** GitHub's own list of required checks against REQUIRED. It lives in the repository's settings, where no test can see it. */
function listChanges(root) {
  try {
    const listed = execFileSync("gh", ["api", "repos/{owner}/{repo}/branches/main/protection/required_status_checks", "--jq", ".contexts[]"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000 }).trim().split("\n");
    return listed.filter(name => !Object.hasOwn(REQUIRED, name)).map(name => `GitHub also requires "${name}", which ready doesn't know. Add it to scripts/ready-checks.mjs.`);
  } catch { return ["GitHub's list of required checks couldn't be read, so it wasn't compared."]; }
}

/** Our own machines that run a job of GitHub's now, or null when GitHub can't be asked: only the repository's owner may. */
export function busyRunners(root) {
  try {
    return execFileSync("gh", ["api", "repos/{owner}/{repo}/actions/runners", "--jq", ".runners[] | select(.busy) | .name"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000 }).split("\n").filter(Boolean);
  } catch { return null; }
}

/** What to say when GitHub is running jobs on our own machines, or null. Tests with a time limit fail there under load. */
export function runnersNote(root) {
  const busy = busyRunners(root) ?? [];
  if (busy.length === 0) return null;
  return `GitHub is running ${busy.length === 1 ? "a job" : `${busy.length} jobs`} on your own runners (${busy.join(", ")}). If they share a machine with this run, its load can fail them. Wait for them to finish, or leave that machine out.`;
}

export async function openAll(machines, details, wait) {
  let told = false;
  for (;;) {
    const answers = await Promise.all(machines.map(machine => machine.open(details)));
    const open = machines.filter((machine, at) => {
      const { ready, busy } = answers[at], wrong = ready && !ready.node.startsWith(`v${NODE}.`);
      const error = wrong ? ready.node ? `Its Node is ${ready.node}, and the tests need ${NODE}.` : `It has no Node on its path.` : answers[at].error;
      Object.assign(machine, ready);
      if (ready && machine.iphone) machine.can = [...machine.can, "iphone"];
      if ((!ready || wrong) && !told) console.log(busy ? `${machine.name} is busy${busy.label ? ` with ${busy.label}` : ""}${busy.left ? `. Its run ended but left programs running (process group ${busy.groups.map(one => one.pid).join(", ")})` : ""}.` : `${machine.name} can't be used. ${error}`);
      return ready && !wrong;
    });
    await Promise.all(machines.filter(machine => !open.includes(machine)).map(machine => machine.close()));
    machines = machines.filter((_, at) => answers[at].busy);
    if (open.length > 0 || !wait || !machines.length) return open;
    if (!told) console.log("Waiting for a machine.");
    told = true;
    await new Promise(done => { setTimeout(done, 10_000); }); // guard: bound how often a busy machine is asked again
  }
}

/** `--repeat <times> <test file>…`, or null. A slip in it stops the run before anything starts. */
export function repeatOf(args, files) {
  const at = args.indexOf("--repeat");
  if (at < 0) return null;
  const [times, ...rest] = args.slice(at + 1), end = rest.findIndex(one => one.startsWith("--"));
  const named = [...new Set(end < 0 ? rest : rest.slice(0, end))], unknown = named.filter(one => !files.includes(one));
  if (!/^[1-9]\d?$/.test(times ?? "") || named.length === 0) throw Error("Say how often (1 to 99) and which test files: --repeat 5 src/a.test.ts");
  if (unknown.length > 0) throw Error(`There is no such test file: ${unknown.join(", ")}`);
  return { times: Number(times), files: named };
}

async function main(args) {
  const root = git(process.cwd(), "rev-parse", "--show-toplevel"), flag = name => args.includes(`--${name}`);
  if (!flag("plan") && git(root, "status", "--porcelain") !== "") { console.error("Commit your changes first. ready tests the last commit."); return 2; }
  try { git(root, "fetch", "--quiet", "origin", "main"); } catch { console.log("origin couldn't be reached. Comparing with the main you have."); }
  const sha = git(root, "rev-parse", "HEAD"), tree = treeOf(root), branch = git(root, "rev-parse", "--abbrev-ref", "HEAD");
  console.log(`Guard checks first against origin/main for commit ${sha.slice(0, 9)}.`);
  const mainTip = git(root, "rev-parse", "--verify", "refs/remotes/origin/main^{commit}");
  const judged = flag("plan") ? [] : judgeCommit(root, { sha, ref: mainTip });
  for (const { part, code, seconds } of judged) console.log(`${code === 0 ? "PASS" : "FAIL"} ${part.name} (${minutes(seconds)})`);
  if (judged.some(one => one.code !== 0)) {
    console.log(report([], failuresOf(judged)));
    console.log("\nNot ready. Nothing else ran.");
    return 1;
  }

  const repeat = repeatOf(args, inventory(root));
  const from = baseOf(root, flag("base") ? args[args.indexOf("--base") + 1] ?? "" : mainTip), base = from.sha;
  const behind = Number(git(root, "rev-list", "--count", `HEAD..${from.ref}`));
  if (behind > 0) console.log(`Main has ${behind} newer commit${behind === 1 ? "" : "s"}. GitHub wants them in this branch before it merges, and adding them needs a new proof.`);
  const plan = planOf(root, { sha, base, branch, repeat }), configs = readMachines();
  const lanes = configs.reduce((sum, one) => sum + one.workers, 0), work = plan.parts.reduce((sum, part) => sum + (part.work ?? 0), 0);
  console.log(`${sha.slice(0, 9)} against main ${base.slice(0, 9)}: ${plan.quick.length} quick checks, then ${plan.parts.length} parts on ${configs.map(one => one.name).join(" and ")}.`);
  console.log(`At CI's pace that is about ${Math.round(Math.max(work / lanes / 60, plan.parts.reduce((sum, part) => sum + (part.minutes ?? 0), 0) / configs.length))} minutes of tests${repeat ? `, ${repeat.files.length} test file${repeat.files.length === 1 ? "" : "s"} repeated ${repeat.times} times` : ""}.`);
  for (const line of listChanges(root)) console.log(line);
  for (const file of plan.silent) console.log(`No iPhone journey goes through what changed in ${file}.`);
  const checks = requiredChecks(plan.jobs);
  if (flag("plan")) {
    for (const part of [...plan.quick, ...plan.parts]) console.log(`  ${part.name}${part.files ? ` (${part.files.length} files, ${minutes(Math.round(part.work ?? 0))} of work)` : ""}`);
    for (const { check, gap, none } of checks) if (gap ?? none) console.log(`${none ? "NOT COVERED" : "PARTLY"} ${check} — ${none ?? gap}`);
    return 0;
  }

  const runners = runnersNote(root);
  if (runners !== null) console.log(runners);
  const run = new Date().toISOString().replaceAll(/[:.]/g, "-"), all = configs.map(one => new Machine(one));
  const controller = new AbortController();
  let hook = null;
  const close = async () => {
    controller.abort();
    await Promise.all([hook, ...all.map(one => one.close())]);
  };
  const stop = () => { console.log("\nStopping."); void close().then(() => process.exit(130)); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const machines = await openAll(all, { run, label: `${branch} at ${sha.slice(0, 9)}` }, flag("wait"));
    if (machines.length === 0) { console.error("No machine is free, so nothing ran."); return 2; }
    requireCopies(root, machines);
    const localCargo = join(git(root, "rev-parse", "--path-format=absolute", "--git-common-dir"), "toolroll-cargo");
    for (const machine of machines) {
      machine.cargo = machine.host ? join(machine.dir, "cargo") : localCargo;
      console.log(`Rust build folder: ${machine.cargo} (${machine.name})`);
    }
    const [first] = machines, checkedOut = new Map(machines.map(machine => [machine, checkOut(root, machine, { sha, base: mainTip })]));
    const engine = checkedOut.get(first).then(() => build(first, Promise.resolve(null)));
    for (const machine of machines) {
      const ready = machine === first ? engine : checkedOut.get(machine).then(() => build(machine, engine));
      machine.prepared = ready.then(() => { machine.usable = true; }, error => {
        if (!machine.stopping) console.log(`${machine.name} can't be used. ${error.message}`);
        return machine.close();
      });
    }
    // `prepared` says why when this fails.
    if (!await checkedOut.get(first).then(() => true, () => false)) { console.error("Nothing ran."); return 2; }
    const results = await Promise.all(plan.quick.map(async part => {
      if (part.needs?.some(one => !first.can.includes(one))) return { part, missing: "needs" };
      const result = await first.run(part);
      if (result.lost) return { part, missing: "lost" };
      console.log(`${passed(part, result) ? "PASS" : "FAIL"} ${part.name} (${minutes(result.seconds)})`);
      return { part, machine: first.name, ...result, tail: first.words(result.tail ?? "") };
    }));
    results.push(...judged);
    if (controller.signal.aborted) return 130;
    const early = failuresOf(results).length > 0;
    if (early) {
      for (const machine of machines) machine.stopping = true;
      console.log("Stopped before the tests. Fix the quick checks first.");
    } else {
      hook = hookPart(root, { sha, branch, signal: controller.signal });
      results.push(...await drain(machines, plan.parts));
    }
    if (hook !== null) {
      const result = await hook;
      console.log(`${result.code === 0 ? "PASS" : "FAIL"} ${result.part.name} (${minutes(result.seconds)})`);
      results.push(result);
    }
    if (controller.signal.aborted) return 130;
    const failures = failuresOf(results), found = early ? [] : verdicts(checks, results, plan.skipped);
    if (!early && !results.some(({ part, missing }) => part.id === "suite" && !missing)) failures.push({ part: "tests", file: "", test: "", why: "No machine could run them.", times: 1 });
    // No GitHub check stands for these, so they'd go unsaid.
    for (const { part, missing } of results) if (missing === "needs" && !checks.some(one => one.parts.includes(part.id))) found.push({ check: part.name, state: "not covered", why: `No machine here has ${part.needs.join(" and ")}.` });
    console.log(report(found, failures));
    const ok = failures.length === 0 && !early;
    writeProof(root, { tree, commit: sha, base, main: mainTip, scope: scopeOf(branch), finished: new Date().toISOString(), ok, checks: found, failures,
      ran: results.filter(one => !one.missing).map(result => ({ name: result.part.name, machine: result.machine, passed: passed(result.part, result), seconds: result.seconds })) });
    console.log(ok ? "\nReady to push." : "\nNot ready.");
    return ok ? 0 : 1;
  } finally { await close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 2; }
}
