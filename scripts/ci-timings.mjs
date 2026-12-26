#!/usr/bin/env node
/**
 * Timing-balanced shards for the unit suite (docs/plans/ci-speed.md). Vitest's own `--shard=i/K` splits the files by a
 * hash of their paths, so one shard could get every slow file (run 41634514443: macOS shards took 553–1037 s, Linux
 * 242–469 s). Here each file weighs what it took in CI, from test/timings.json, and the files go to the shards
 * longest first, each to the shard that would finish soonest. The plan depends only on the file list, the timings file
 * and the shard count, so every shard job of a run computes the same plan; the shards' join still checks that together
 * they ran every file once (scripts/ci-shards.mjs), so a plan that went wrong fails, it never drops a file.
 *
 *   node scripts/ci-timings.mjs refresh --from <downloaded artifacts folder> | --run <nightly run id>... [--repo <owner/name>]
 *   node <trusted copy>/scripts/ci-timings.mjs plan-macos-pr <candidate checkout> <base checkout>
 *   node scripts/ci-timings.mjs plan [--platform linux|darwin] [--shards <K>] [--lane all|macos|macos-pr]
 *
 * `refresh` prints per-file seconds from Node 22's nightly reports (medians for several runs). Only nightly saves
 * the snapshot. Each CI build restores it once into its shared dist artifact so all shards see the same weights.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SNAPSHOT = join(ROOT, "dist", "test", "timings.json");
/** Keep placement independent of reported cores. The short Mac lane overlaps waits for Git and child processes
 * with a fourth worker on each of its three runners. Vitest and the sequencer both read this count. */
export function planWorkers(lane = "all") {
  return { linux: 3, darwin: lane === "macos-pr" ? 4 : 2 };
}
/** What a file nobody has timed yet weighs: a typical file, never zero (a new file still costs its shard something). */
const UNKNOWN_SECONDS = 2;
/** Untimed .slow.test.ts files weigh more than a typical unit file so new slow tests don't pile onto one shard. */
const UNKNOWN_SLOW_SECONDS = 20;
/**
 * What every file costs its shard beyond its own time: Vitest's transform, setup and import of it, which the reports'
 * per-file times leave out. Measured on ci.yml run 43154559868's Duration lines: 1.4–2.1 s of worker time per file on
 * Linux, 1.6–2.1 s on macOS. Without it the plan saw a 0.1 s file as free and piled small files on the shards without a
 * slow one: Linux shards 1 and 2 got 199 and 232 files to the others' ~94, and shard 2 ran 7–12 minutes.
 */
export const FILE_OVERHEAD_SECONDS = 1.8;

/** Keep the PR measurements for files missing from nightly. For overlapping files give
 * the PR baseline and the last nightly equal weight, separately on each platform. */
export function readTimings(file = SNAPSHOT, baseline = file === SNAPSHOT ? join(ROOT, "test", "timings.json") : undefined) {
  const latest = readTable(file);
  if (!baseline) return latest;
  const checked = readTable(baseline);
  return {
    linux: medianTimes([checked.linux, latest.linux]),
    darwin: medianTimes([checked.darwin, latest.darwin]),
  };
}

function readTable(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    const clean = table => Object.fromEntries(Object.entries(table ?? {}).filter(([, value]) => typeof value === "number" && Number.isFinite(value) && value >= 0));
    return { linux: clean(parsed.linux), darwin: clean(parsed.darwin) };
  } catch { return { linux: {}, darwin: {} }; }
}

/** What `file` is expected to take on `platform`: its own time there, else on the other platform, else a typical file. */
export function weightOf(file, timings, platform) {
  const own = timings[platform === "darwin" ? "darwin" : "linux"] ?? {}, other = timings[platform === "darwin" ? "linux" : "darwin"] ?? {};
  return own[file] ?? other[file] ?? (file.endsWith(".slow.test.ts") ? UNKNOWN_SLOW_SECONDS : UNKNOWN_SECONDS);
}

/**
 * The shard (0-based) each file goes to: longest first, each to the shard whose earliest-free worker slot is earliest
 * (ties: the lower total weight, then the lower index). Modelling each shard's `workers` parallel slots directly gives
 * a global LPT schedule across all `count * workers` workers, so a shard holding one very slow file still fills its
 * other workers instead of starving them while piling extra files onto sibling shards. A file costs its time plus
 * FILE_OVERHEAD_SECONDS. Files of equal weight are ordered by path, so the plan is the same for the same inputs
 * everywhere.
 */
export function planShards(files, timings, count, { platform = "linux", workers = planWorkers()[platform === "darwin" ? "darwin" : "linux"] } = {}) {
  if (!Number.isSafeInteger(count) || count < 1) throw new Error("no shard count");
  const slots = Math.max(1, Number.isSafeInteger(workers) ? workers : 1);
  const shards = Array.from({ length: count }, () => ({ total: 0, longest: 0, load: Array(slots).fill(0) }));
  const earliestSlot = one => {
    let minAt = 0;
    for (let i = 1; i < one.load.length; i++) if (one.load[i] < one.load[minAt]) minAt = i;
    return minAt;
  };
  const order = [...new Set(files)].map(file => ({ file, weight: weightOf(file, timings, platform) + FILE_OVERHEAD_SECONDS }))
    .sort((a, b) => b.weight - a.weight || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  const plan = new Map();
  for (const { file, weight } of order) {
    let best = 0;
    let bestSlot = earliestSlot(shards[0]);
    for (let at = 1; at < count; at++) {
      const slot = earliestSlot(shards[at]);
      const here = shards[at].load[slot], there = shards[best].load[bestSlot];
      if (here < there || (here === there && shards[at].total < shards[best].total)) {
        best = at;
        bestSlot = slot;
      }
    }
    shards[best].load[bestSlot] += weight;
    shards[best].total += weight;
    shards[best].longest = Math.max(shards[best].longest, weight);
    plan.set(file, best);
  }
  return { plan, shards: shards.map(({ total, longest, load }) => ({ total, longest, estimate: Math.max(longest, ...load) })) };
}

/** Each file's own time in seconds, from Vitest JSON reports (a file's end minus its start), by checkout-relative path. */
function timesFromReports(reports) {
  const times = {};
  for (const report of reports) {
    for (const one of report?.testResults ?? []) {
      const name = String(one?.name ?? "");
      const at = name.search(/\/(src|test)\//);
      if (at === -1 || typeof one.startTime !== "number" || typeof one.endTime !== "number") continue;
      const seconds = Math.round((one.endTime - one.startTime) / 100) / 10;
      if (Number.isFinite(seconds) && seconds >= 0) times[name.slice(at + 1)] = seconds;
    }
  }
  return times;
}

/** Each file's median over several runs' times (timesFromReports of each), rounded as they are. */
export function medianTimes(runs) {
  const seen = new Map();
  for (const times of runs) for (const [file, seconds] of Object.entries(times)) seen.set(file, [...(seen.get(file) ?? []), seconds]);
  const median = values => {
    const sorted = [...values].sort((a, b) => a - b), mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) * 5) / 10;
  };
  return Object.fromEntries([...seen].map(([file, values]) => [file, median(values)]));
}

/** The shard reports in a folder laid out as `gh run download` leaves it: `<artifact>/shard-report.json`.
 * When a run had retries (`-a1`, `-a2`), keeps only the newest attempt per shard. */
function reportsIn(folder) {
  const newest = { linux: new Map(), darwin: new Map() };
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const match = /^(macos-)?shard-(\d+)-(\d+)(?:-a([1-9]\d*))?$/.exec(entry.name);
    if (match === null || match[2] !== "22") continue;
    const file = join(folder, entry.name, "shard-report.json");
    if (!existsSync(file)) continue;
    const platform = match[1] ? "darwin" : "linux";
    const key = `${match[2]}-${match[3]}`;
    const attempt = Number(match[4] ?? 1);
    const prev = newest[platform].get(key);
    if (prev === undefined || attempt > prev.attempt) newest[platform].set(key, { attempt, file });
  }
  return {
    linux: [...newest.linux.values()].map(({ file }) => JSON.parse(readFileSync(file, "utf8"))),
    darwin: [...newest.darwin.values()].map(({ file }) => JSON.parse(readFileSync(file, "utf8"))),
  };
}

const flag = (args, name) => { const at = args.indexOf(`--${name}`); return at === -1 ? undefined : args[at + 1]; };
const flags = (args, name) => args.flatMap((arg, at) => (arg === `--${name}` && at + 1 < args.length ? [args[at + 1]] : []));

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "refresh") {
    const runs = flags(args, "run"), given = flag(args, "from"), repo = flag(args, "repo") ?? "ap9000/toolroll";
    if (runs.length === 0 && given === undefined) { console.error("refresh needs --run <id> (one or more) or --from <folder>"); process.exit(2); }
    if (runs.some(run => !/^\d+$/.test(run))) { console.error("--run takes a run id"); process.exit(2); }
    const folder = given ?? mkdtempSync(join(tmpdir(), "ci-timings-"));
    try {
      const sets = [];
      if (given !== undefined) sets.push(reportsIn(folder));
      else for (const run of runs) {
        const into = join(folder, run);
        execFileSync("gh", ["run", "download", run, "-R", repo, "-D", into, "--pattern", "*shard-22-*"], { stdio: ["ignore", 2, 2] });
        sets.push(reportsIn(into));
      }
      const { inventory } = await import("./ci-shards.mjs");
      const all = inventory(ROOT);
      const measured = platform => {
        const times = medianTimes(sets.map(set => timesFromReports(set[platform])));
        const timed = all.filter(file => times[file] !== undefined);
        if (timed.length <= all.length * 0.9) throw new Error(`Node 22 ${platform}: only ${timed.length}/${all.length} files timed`);
        return Object.fromEntries(timed.map(file => [file, times[file]]));
      };
      const source = `Node 22 nightly ${runs.join(", ") || process.env.GITHUB_RUN_ID || "reports"}`;
      console.log(JSON.stringify({ source, linux: measured("linux"), darwin: measured("darwin") }, null, 2));
    } finally { if (given === undefined) rmSync(folder, { recursive: true, force: true }); }
  } else if (command === "plan-macos-pr") {
    // The runner copies this manifest into the isolated checkout. Never overwrite a candidate path or follow a link.
    const { macPrFiles } = await import("./ci-shards.mjs");
    const [root, base] = args;
    writeFileSync(join(root, ".macos-pr.json"), JSON.stringify(macPrFiles(root, base)), { flag: "wx" });
  } else if (command === "plan") {
    const platform = flag(args, "platform") ?? "linux", count = Number(flag(args, "shards") ?? 4), lane = flag(args, "lane") ?? "all";
    const { inventory, laneFiles } = await import("./ci-shards.mjs");
    const files = lane === "all" ? inventory(ROOT) : laneFiles(ROOT, lane);
    const PLAN_WORKERS = planWorkers(lane);
    const { shards } = planShards(files, readTimings(), count, { platform, workers: PLAN_WORKERS[platform] });
    shards.forEach((one, at) => console.log(`shard ${at + 1}/${count}: ${one.total.toFixed(0)} s of files, about ${one.estimate.toFixed(0)} s on ${PLAN_WORKERS[platform]} workers (longest file ${one.longest.toFixed(0)} s)`));
  } else { console.error("usage: ci-timings.mjs refresh (--from <folder> | --run <id> [--run <id>]...) | plan [--platform linux|darwin] [--shards <K>] [--lane all|macos|macos-pr]"); process.exit(2); }
}
