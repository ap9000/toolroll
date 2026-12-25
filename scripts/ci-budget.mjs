#!/usr/bin/env node
/**
 * PR unit-lane cost report. The required join invokes this only AFTER its
 * coverage verifier succeeded, using the trusted base's policy and timings.
 * No candidate code executes here; a timing report cannot certify coverage.
 * Projected ceilings include the same per-file overhead as the shard planner.
 * Measured file seconds exclude setup/checkout and aren't elapsed wall time.
 * Begin in observe mode, calibrate on comparable runner samples, then ratchet
 * ceilings through a reviewed Gate-change. Nightly's full Mac lane is not a
 * PR budget. See docs/TESTING.md.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { inventory, laneFiles, macPrFiles, reportsIn } from "./ci-shards.mjs";
import { planShards, planWorkers, readTimings } from "./ci-timings.mjs";

const finite = value => typeof value === "number" && Number.isFinite(value) && value >= 0;
const seconds = value => Math.round(value * 10) / 10;
const pathText = value => JSON.stringify(value).replaceAll("~", "\\u007e").replaceAll("`", "\\u0060");

export function readBudget(base) {
  const value = JSON.parse(readFileSync(join(base, "scripts/ci-budgets.json"), "utf8"));
  if (value?.version !== 1 || !["observe", "enforce"].includes(value.mode)
      || !finite(value.growthPercent) || !value.lanes || typeof value.lanes !== "object") {
    throw new Error("invalid trusted CI budget");
  }
  for (const [lane, ceiling] of Object.entries(value.lanes)) {
    if (!ceiling || !["maxProjectedShardSeconds", "maxProjectedWorkerSeconds", "maxMeasuredFileSeconds"]
      .every(key => finite(ceiling[key]) && ceiling[key] > 0)) throw new Error("invalid trusted budget for " + lane);
  }
  return value;
}

/** Read only times for the verified inventory. Incomplete/duplicate time data
 * is inconclusive, never reported as a fast run or accepted in enforce mode. */
export function measuredFiles(reports, files, root) {
  const wanted = new Set(files), measured = new Map(), invalid = new Set();
  for (const report of reports.values()) {
    if (!report || report.success !== true || !Array.isArray(report.testResults)) continue;
    for (const one of report.testResults) {
      if (typeof one?.name !== "string" || !one.name.startsWith("/")) continue;
      const file = relative(root, one.name).split(sep).join("/");
      if (!wanted.has(file)) continue;
      if (!finite(one.startTime) || !finite(one.endTime) || one.endTime < one.startTime || measured.has(file)) {
        invalid.add(file);
        continue;
      }
      measured.set(file, (one.endTime - one.startTime) / 1000);
    }
  }
  for (const file of invalid) measured.delete(file);
  return { complete: measured.size === wanted.size, times: measured, missing: files.filter(file => !measured.has(file)) };
}

function planned(files, timings, platform, shards, workers) {
  const result = planShards(files, timings, shards, { platform, workers }).shards;
  return { files: files.length,
    workerSeconds: seconds(result.reduce((sum, shard) => sum + shard.total, 0)),
    shardSeconds: seconds(Math.max(...result.map(shard => shard.estimate))) };
}

export function assessBudget({ baseFiles, files, timings, platform, lane, shards, policy, measured }) {
  const workers = planWorkers(lane)[platform];
  if (!workers || !files.length || !baseFiles.length) throw new Error("missing unit lane inventory");
  const baseline = planned(baseFiles, timings, platform, shards, workers);
  const candidate = planned(files, timings, platform, shards, workers);
  const trustedTimes = platform === "darwin" ? timings.darwin : timings.linux;
  const other = platform === "darwin" ? timings.linux : timings.darwin;
  const before = new Set(baseFiles);
  const added = files.filter(file => !before.has(file));
  const hasTime = file => finite(trustedTimes[file]) || finite(other[file]);
  const untimed = files.filter(file => !hasTime(file));
  const timedBasePercent = seconds(baseFiles.filter(hasTime).length * 100 / baseFiles.length);
  const measuredSeconds = measured.complete ? seconds([...measured.times.values()].reduce((sum, time) => sum + time, 0)) : null;
  // Use only same-platform measurements, not the planner's cross-platform fallbacks, to compare file costs.
  const regressions = [...measured.times.entries()].filter(([file]) => finite(trustedTimes[file]))
    .map(([file, actual]) => ({ file, actual: seconds(actual), baseline: trustedTimes[file], delta: seconds(actual - trustedTimes[file]) }))
    .filter(one => one.delta > 0).sort((a, b) => b.delta - a.delta || a.file.localeCompare(b.file)).slice(0, 5);
  const growth = seconds((candidate.workerSeconds / baseline.workerSeconds - 1) * 100);
  const ceiling = policy.lanes[platform + ":" + lane];
  const violations = [];
  if (ceiling) {
    if (timedBasePercent < 90) violations.push("trusted timing model covers only " + timedBasePercent + "% of the baseline inventory");
    if (growth > policy.growthPercent) violations.push("projected worker cost grew " + growth + "% (budget " + policy.growthPercent + "%)");
    if (candidate.shardSeconds > ceiling.maxProjectedShardSeconds) violations.push("projected longest shard exceeds " + ceiling.maxProjectedShardSeconds + " s");
    if (candidate.workerSeconds > ceiling.maxProjectedWorkerSeconds) violations.push("projected total worker cost exceeds " + ceiling.maxProjectedWorkerSeconds + " s");
    if (measuredSeconds === null) violations.push("measured file times are incomplete");
    else if (measuredSeconds > ceiling.maxMeasuredFileSeconds) violations.push("measured file cost exceeds " + ceiling.maxMeasuredFileSeconds + " s");
  }
  return { baseline, candidate, growth, added, untimed, timedBasePercent, measuredSeconds, missing: measured.missing, regressions, violations,
    verdict: !ceiling ? "not budgeted" : violations.length === 0 ? "within budget" : policy.mode === "enforce" ? "over budget (blocked)" : "over budget (observed)",
    blocked: !!ceiling && policy.mode === "enforce" && violations.length > 0 };
}

export function renderBudget(result, platform, lane) {
  const { baseline: b, candidate: c } = result;
  return [
    "", "### CI unit cost: " + platform + " / " + lane, "",
    "**" + result.verdict + "** — projected from trusted base timings; not a wall-clock or coverage verdict.", "",
    "| Metric | Base | Candidate |", "|---|---:|---:|",
    "| Required files | " + b.files + " | " + c.files + " |",
    "| Projected worker seconds, incl. file overhead | " + b.workerSeconds + " | " + c.workerSeconds + " (" + result.growth + "%) |",
    "| Projected longest shard (seconds) | " + b.shardSeconds + " | " + c.shardSeconds + " |",
    "", "Measured file seconds (no queue/setup): " + (result.measuredSeconds ?? "inconclusive") + ". Added files: " + result.added.length + "; timed baseline: " + result.timedBasePercent + "%; untimed estimate: " + result.untimed.length + "; missing measurements: " + result.missing.length + ".",
    ...(result.violations.length ? ["", ...result.violations.map(one => "- " + one)] : []),
    ...(result.regressions.length ? ["", "Largest increases vs. historical same-platform file medians (investigate; load can vary):", "",
      ...result.regressions.map(one => "- `" + pathText(one.file) + "`: " + one.baseline + " → " + one.actual + " s (+" + one.delta + " s)")] : []),
    ...(result.added.length ? ["", "New lane files (justify new coverage and give measured cost):", "", ...result.added.slice(0, 20).map(file => "- `" + pathText(file) + "`")] : []),
    "",
  ].join("\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const flag = name => args.includes("--" + name) ? args[args.indexOf("--" + name) + 1] : undefined;
  try {
    const root = resolve(flag("root") ?? "."), base = resolve(flag("base") ?? "."),
      reports = flag("reports"), platform = flag("platform"), lane = flag("lane"), shards = Number(flag("shards")), node = flag("node");
    if (!["linux", "darwin"].includes(platform) || !["all", "macos-pr"].includes(lane)
        || !Number.isSafeInteger(shards) || shards < 1 || !reports || !node || !flag("base")) throw new Error("invalid CI budget arguments");
    const baseFiles = lane === "all" ? inventory(base) : laneFiles(base, lane);
    const files = lane === "all" ? inventory(root) : macPrFiles(root, base);
    const policy = readBudget(base), timings = readTimings(join(base, "test/timings.json"));
    const result = assessBudget({ baseFiles, files, timings, platform, lane, shards, policy,
      measured: measuredFiles(reportsIn(reports, node), files, root) });
    const summary = renderBudget(result, platform, lane);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    else if (process.env.GITHUB_ACTIONS !== "true") process.stdout.write(summary + "\n");
    else throw new Error("missing GitHub step summary");
    if (result.blocked) process.exitCode = 1;
  } catch (error) {
    // A broken checker or missing policy is not evidence that a budget passed.
    console.error("CI cost report unavailable:", (error instanceof Error ? error.message : String(error)).replace(/[\r\n]/g, " "));
    process.exitCode = 1;
  }
}
