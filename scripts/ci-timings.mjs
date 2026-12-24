#!/usr/bin/env node
/**
 * Timing-balanced shards for the unit suite (docs/plans/ci-speed.md). Vitest's own `--shard=i/K` splits the files by a
 * hash of their paths, so one shard could get every slow file (run 41634514443: macOS shards took 553–1037 s, Linux
 * 242–469 s). Here each file weighs what it took in CI, from test/timings.json, and the files go to the shards
 * longest first, each to the shard that would finish soonest. The plan depends only on the file list, the timings file
 * and the shard count, so every shard job of a run computes the same plan; the shards' join still checks that together
 * they ran every file once (scripts/ci-shards.mjs), so a plan that went wrong fails, it never drops a file.
 *
 *   node scripts/ci-timings.mjs refresh [--run <ci.yml run id>]... [--from <downloaded artifacts folder>] [--repo <owner/name>]
 *   node <trusted copy>/scripts/ci-timings.mjs plan-macos-pr <candidate checkout> <base checkout>
 *   node scripts/ci-timings.mjs plan [--platform linux|darwin] [--shards <K>] [--lane all|macos|macos-pr]
 *
 * `refresh` reads the shard reports a CI run uploaded (Vitest's JSON, one per shard, Linux and macOS) and writes
 * test/timings.json: each file's own time in seconds, per platform. Run it on recent green runs of main or pull
 * requests when the shards drift apart (`plan` prints what each shard would take). Several `--run`s give each file the
 * median of its times: one Mac runner can take half as long as another on the same files, so a single run's times are
 * noisy.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TIMINGS_FILE = join(ROOT, "test", "timings.json");
/** Keep the plan independent of the runner's reported core count. Only the short Mac lane uses all three cores. */
export function planWorkers(lane = "all") {
  return { linux: 3, darwin: lane === "macos-pr" ? 3 : 2 };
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

/** test/timings.json, or empty timings when it is missing or unreadable (the plan then weighs every file alike). */
export function readTimings(file = TIMINGS_FILE) {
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
      times[name.slice(at + 1)] = Math.round((one.endTime - one.startTime) / 100) / 10;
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
    if (match === null) continue;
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

const sorted = table => Object.fromEntries(Object.entries(table).sort(([a], [b]) => (a < b ? -1 : 1)));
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
        execFileSync("gh", ["run", "download", run, "-R", repo, "-D", into], { stdio: "inherit" });
        sets.push(reportsIn(into));
      }
      const previous = readTimings();
      // A lane that ran only some files (macOS runs its platform lane) keeps the earlier times of the rest.
      const measured = platform => medianTimes(sets.map(set => timesFromReports(set[platform])));
      const linux = { ...previous.linux, ...measured("linux") }, darwin = { ...previous.darwin, ...measured("darwin") };
      if (Object.keys(linux).length === 0) throw new Error("no Linux shard reports found");
      const source = runs.length === 0 ? "local reports" : `ci.yml run${runs.length === 1 ? "" : "s"} ${runs.join(", ")}${runs.length === 1 ? "" : " (each file's median)"}`;
      writeFileSync(TIMINGS_FILE, JSON.stringify({ source, linux: sorted(linux), darwin: sorted(darwin) }, null, 2) + "\n");
      console.log(`test/timings.json: ${Object.keys(linux).length} Linux and ${Object.keys(darwin).length} macOS files`);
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
  } else { console.error("usage: ci-timings.mjs refresh --run <id> [--run <id>]... | plan [--platform linux|darwin] [--shards <K>] [--lane all|macos|macos-pr]"); process.exit(2); }
}
