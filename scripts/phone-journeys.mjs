#!/usr/bin/env node
/**
 * The whole group of paired iPhone journeys on a machine with a Simulator, and since when a failed one fails.
 *
 *   npm run e2e:phone:night [-- [--ref origin/main] [--hours 7] [--out <folder>]]
 *
 * Meant for the night. The machine is the one with an `iphone` in ready's machines file. Nothing runs there beside a
 * GitHub job, a release check or a `ready`: it waits for them, and stops at once and starts over when GitHub begins a job.
 *
 * A journey that failed runs again without the others. If it fails there too, only that journey runs on older commits, by
 * halves, from the last commit it passed on (or the last release) until one commit is left. What's known is written after
 * every step, so a night that ends early still leaves its results: summary.txt and results.json.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JOURNEYS } from "./journey-words.mjs";
import { build, busyRunners, checkOut, Machine, readMachines, requireCopies } from "./ready.mjs";

const git = (root, ...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }).trim();
const nap = ms => new Promise(done => { setTimeout(done, ms); }); // guard: bound how often to poll GitHub and the machine for competing jobs
const CHECKING = ["pgrep", "-f", "scripts/release-check"];
/** Who else uses the machine, or null. A runner's job runs in a virtual machine there, which only GitHub can look into. */
async function other(root, machine) {
  const runners = busyRunners(root);
  if (runners === null) return "GitHub can't say whether its runners are at work";
  if (runners.length > 0) return `GitHub runs a job on ${runners.join(" and ")}`;
  return (await machine.run({ name: "release checks", cwd: ".", argv: CHECKING })).code === 0 ? "a release check runs there" : null;
}
/** Each journey's name and how it went, whatever shard it ran in. The runner's own exit says only that one failed. */
const RUN = `set -o pipefail
bash ios/scripts/run-ui-journeys.sh "$@"; code=$?
for last; do :; done
cat "$last"/shard*/xcodebuild.log 2>/dev/null | grep -E "Test Case .* (passed|failed|exceeded execution time allowance) |error: -\\[" > "$last.tests"
exit $code`;

/** `Test Case '-[Tests.Journey testOne]' passed`, and the reasons above it. */
export function readTests(text) {
  const found = new Map(), why = new Map();
  for (const line of text.split("\n")) {
    const reason = /error: -\[(?:\w+\.)?(\w+) (test\w+)\] : (.+)/.exec(line);
    if (reason && !why.has(reason[2])) why.set(reason[2], reason[3].replace(/^failed - /, "").slice(0, 300));
    const end = /Test Case '-\[(?:\w+\.)?(\w+) (test\w+)\]' (passed|failed)/.exec(line);
    // One that hangs is stopped at its time limit, and says neither.
    const hung = /Test Case '-\[(?:\w+\.)?(\w+) (test\w+)\]' exceeded/.exec(line);
    if (hung) {
      found.set(hung[2], { filter: `ToolrollCompanionUITests/${hung[1]}/${hung[2]}`, passed: false });
      if (!why.has(hung[2])) why.set(hung[2], "It never ended, and was stopped at its time limit.");
    }
    if (end) found.set(end[2], { filter: `ToolrollCompanionUITests/${end[1]}/${end[2]}`, passed: end[3] === "passed" && found.get(end[2])?.passed !== false });
  }
  for (const [test, one] of found) if (!one.passed) one.why = why.get(test) ?? "It gave no reason.";
  return found;
}

/**
 * The commits one of which broke it. `commits`: oldest first; the one before them passed, and the last one fails.
 * `fails` answers true, false, or null when a commit can't tell (it doesn't build). One is left, or as few as can be told.
 */
export async function brokenIn(commits, fails) {
  let good = -1, bad = commits.length - 1;
  const silent = new Set();
  while (bad - good > 1) {
    const middle = (good + bad) / 2;
    const next = Array.from({ length: bad - good - 1 }, (_, at) => good + 1 + at).filter(at => !silent.has(at)).sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle))[0];
    if (next === undefined) break;
    const answer = await fails(commits[next]);
    if (answer === null) silent.add(next);
    else if (answer) bad = next;
    else good = next;
  }
  return commits.slice(good + 1, bad + 1);
}

/** What a commit changed that a journey can notice: the app and its server, or the journeys and the world they run in. */
export function sideOf(files) {
  const test = file => file.startsWith(`${JOURNEYS}/`) || /^(?:ios\/scripts\/run-ui-journeys\.sh|scripts\/(?:companion-e2e-|fixtures\/))/.test(file) || /\.test\.tsx?$/.test(file);
  const app = file => /^(?:ios|swift|src|tui)\//.test(file) && !test(file);
  if (files.some(app)) return files.some(test) ? "both the app and the journeys" : "the app, not the journeys";
  return files.some(test) ? "the journeys, not the app" : "neither the app nor the journeys";
}

/**
 * @typedef {{ test: string, filter: string, why: string, alone?: "fails" | "passes", before?: string, since?: { sha: string, title: string, side: string }[] }} Failure
 * @typedef {{ ref: string, sha: string, tests: Record<string, boolean>, failed: Failure[], unfinished: string }} Results
 */

/** One line for each thing to know in the morning. @param {Results} results */
export function summary({ ref, sha, tests, failed, unfinished }) {
  const count = Object.keys(tests).length, lines = [`iPhone journeys on ${ref} at ${sha.slice(0, 9)}: ${count - failed.length} passed, ${failed.length} failed.`];
  for (const one of failed) {
    lines.push(`- ${one.test}: ${one.why}`);
    if (one.alone === "passes") lines.push("    It passes without the others, so it depends on what ran before it, or on chance.");
    else if (one.since?.length === 1) lines.push(`    Since ${one.since[0].sha.slice(0, 9)} “${one.since[0].title}”, which changed ${one.since[0].side}.`);
    else if (one.since?.length > 1) lines.push(`    Since one of these ${one.since.length}: ${one.since.map(({ sha: id, title }) => `${id.slice(0, 9)} “${title}”`).join(", ")}. The commits between them couldn't be run.`);
    else if (one.before) lines.push(`    It failed on ${one.before} already, and no commit is known where it passed.`);
  }
  if (unfinished) lines.push(unfinished);
  return lines.join("\n");
}

/**
 * `machine`: where to run. `until`: when to stop, as a time. `state`: the last commit each journey passed on.
 * `save` gets the results after every step. `busy` says who else uses the machine, and `wait` is how often it's asked.
 * @param {{ root: string, machine: Machine, ref: string, until: number, state?: Record<string, string>, save?: (results: Results, state: Record<string, string>) => void,
 *   log?: (line: string) => void, busy?: () => Promise<string | null>, wait?: number, now?: () => number }} options
 */
export async function night({ root, machine, ref, until, state = {}, save = () => {}, log = console.log, busy = () => other(root, machine), wait = 30_000, now = Date.now }) {
  requireCopies(root, [machine]);
  const sha = git(root, "rev-parse", "--verify", `${ref}^{commit}`);
  /** @type {Results} */
  const results = { ref, sha, tests: {}, failed: [], unfinished: "" };
  const late = () => now() >= until;
  let count = 0;

  /** One run on one commit, alone on the machine: each test's answer, or null when the commit can't be run or time is up. */
  async function run(commit, filters) {
    for (let told = false; !late(); await nap(wait)) {
      const opened = await machine.open({ run: `journeys-${commit.slice(0, 9)}-${++count}`, label: "the night's iPhone journeys" });
      if (opened.error) {
        await machine.close();
        throw Error(`${machine.name} can't be used. ${opened.error}`);
      }
      const taken = opened.busy ? `${opened.busy.label ?? "another run"} is using it` : await busy();
      if (taken !== null) {
        if (!told) log(`Waiting for ${machine.name}: ${taken}.`);
        told = true;
        await machine.close();
        continue;
      }
      Object.assign(machine, opened.ready);
      let over = false, stopped = null;
      const watch = (async () => {
        while (!over) {
          await nap(wait);
          const why = over || late() ? null : await busy();
          if (over) return;
          if (why === null && !late()) continue;
          stopped = why === null ? "Time is up." : `Stopped on ${machine.name}: ${why}. Starting over when it's free.`;
          // Closing stops everything the run started there.
          await machine.close();
          return;
        }
      })();
      let found = null, problem = null;
      try {
        await checkOut(root, machine, { sha: commit, base: commit });
        await build(machine, Promise.resolve(null));
        const part = { name: "journeys", argv: ["bash", "-c", RUN, "journeys", "{iphone}", ...filters, "--out", "{out}"] };
        const ended = await machine.run(part);
        if (!ended.lost) found = readTests(Buffer.from((await machine.send({ get: `runs/journeys-${commit.slice(0, 9)}-${count}/journeys.tests` })).data ?? "", "base64").toString("utf8"));
        if (found?.size === 0) problem = machine.words(ended.tail ?? "").split("\n").slice(-3).join(" ");
      } catch (error) { problem = error.message.split("\n").slice(0, 3).join(" "); }
      over = true;
      if (!stopped) await machine.close();
      await watch;
      if (stopped) { log(stopped); continue; }
      if (problem !== null) { log(`${commit.slice(0, 9)} can't be run. ${problem}`); return null; }
      return found;
    }
    return null;
  }

  log(`iPhone journeys on ${sha.slice(0, 9)}.`);
  const all = await run(sha, []);
  if (all === null) {
    results.unfinished = late() ? "Not run: the machine wasn't free in time." : `${sha.slice(0, 9)} couldn't be built or run there.`;
    save(results, state);
    return results;
  }
  for (const [test, { filter, passed, why }] of all) {
    results.tests[test] = passed;
    if (passed) state[test] = sha;
    else results.failed.push({ test, filter, why });
  }
  save(results, state);

  // Without the others, all in one run: each still follows only the pairing.
  const asked = new Map(), failing = results.failed;
  const ask = async (commit, tests) => {
    const known = asked.get(commit) ?? new Map();
    asked.set(commit, known);
    const open = tests.filter(one => !known.has(one.test));
    if (open.length === 0) return known;
    const found = await run(commit, open.map(one => one.filter));
    // One that isn't in that commit yet can't fail there.
    for (const { test } of open) known.set(test, found === null ? null : found.get(test)?.passed === false);
    return known;
  };
  if (failing.length > 0) {
    log(`${failing.length} failed. Running ${failing.length === 1 ? "it" : "them"} without the others.`);
    const alone = await ask(sha, failing);
    for (const one of failing) if (alone.get(one.test) !== null) one.alone = alone.get(one.test) ? "fails" : "passes";
    save(results, state);
  }
  const release = () => { try { return git(root, "describe", "--tags", "--abbrev=0", "--match", "v*", `${sha}^`); } catch { return null; } };
  const reaches = commit => { try { git(root, "merge-base", "--is-ancestor", commit, sha); return true; } catch { return false; } };
  const searched = failing.filter(one => one.alone === "fails");
  for (const one of searched) {
    if (late()) break;
    let start = state[one.test] !== undefined && reaches(state[one.test]) ? state[one.test] : null;
    if (start === null) {
      const tag = release();
      if (tag === null) continue;
      const before = (await ask(git(root, "rev-parse", `${tag}^{commit}`), searched.filter(other => !other.since && state[other.test] === undefined))).get(one.test);
      if (before !== false) { if (before) one.before = tag; continue; }
      start = tag;
    }
    const commits = git(root, "rev-list", "--first-parent", "--reverse", `${start}..${sha}`).split("\n").filter(Boolean);
    log(`Looking for the commit that broke ${one.test}, among ${commits.length}.`);
    const left = await brokenIn(commits, async commit => late() ? null : (await ask(commit, [one])).get(one.test));
    if (late()) break;
    one.since = left.map(commit => ({ sha: commit, title: git(root, "log", "-1", "--format=%s", commit), side: sideOf(git(root, "diff", "--name-only", "--no-renames", `${commit}^1`, commit).split("\n")) }));
    save(results, state);
  }
  if (late() && searched.some(one => !one.since && !one.before)) results.unfinished = "Time ran out before every failure had its commit.";
  save(results, state);
  return results;
}

async function main(args) {
  const value = (name, fallback) => { const at = args.indexOf(name); return at === -1 ? fallback : args[at + 1] ?? fallback; };
  const root = fileURLToPath(new URL("..", import.meta.url)), config = readMachines().find(one => one.iphone !== undefined);
  if (config === undefined) throw Error("No machine has an iphone in ready's machines file. See CONTRIBUTING.md.");
  const hours = Number(value("--hours", "7"));
  if (!(hours > 0)) throw Error("--hours takes a number above 0.");
  const kept = resolve(root, git(root, "rev-parse", "--git-common-dir"), "toolroll-journeys"), out = resolve(value("--out", join(kept, new Date().toISOString().slice(0, 10)))), history = join(kept, "passed.json");
  mkdirSync(out, { recursive: true });
  mkdirSync(kept, { recursive: true });
  let state = {};
  try { state = JSON.parse(readFileSync(history, "utf8")); } catch (error) { if (error.code !== "ENOENT") throw error; }
  const save = (results, passed) => {
    writeFileSync(join(out, "results.json"), JSON.stringify(results, null, 2) + "\n");
    writeFileSync(join(out, "summary.txt"), summary(results) + "\n");
    writeFileSync(history, JSON.stringify(passed, null, 2) + "\n");
  };
  const ref = value("--ref", "origin/main"), remote = /^origin\/(.+)$/.exec(ref)?.[1];
  if (remote !== undefined) git(root, "fetch", "--quiet", "--tags", "origin", remote);
  const results = await night({ root, machine: new Machine(config), ref, until: Date.now() + hours * 3_600_000, state, save });
  console.log(`\n${summary(results)}\n${out}`);
  return results.failed.length === 0 && !results.unfinished ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 2; }
}
