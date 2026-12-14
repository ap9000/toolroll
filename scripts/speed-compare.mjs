#!/usr/bin/env node
/** On a quiet machine, compare two built checkouts in one Chromium session.
 * node scripts/speed-compare.mjs --base ../previous --candidate . [--output folder] [--playwright <index.mjs>]
 *   [--only "Settings,Work"] [--profiles slow,recent] [--protocols h1,h2]  (a filtered run records its filter)
 */
import { accessSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { calibrationDrift, judgeTimings } from "./speed-stats.mjs";

const SAMPLES = 10;
const TASKS = 1000;
const BUILDS = ["base", "candidate"];
const METRICS = ["firstPaint", "firstInteractive", "repeatPaint"];

// A fresh context has a cold cache. Revisit in that same context, then discard it.
// The two builds never share cookies or cache, even though both use loopback.
async function sample(phone, page, protocol) {
  const context = await phone.newContext();
  try {
    const visit = async () => {
      const seen = await phone.visit(context, page, phone.pages.get(page));
      if (seen.http !== (protocol === "h2" ? "h2" : "http/1.1")) throw new Error(`${page} requested ${protocol}, got ${seen.http}`);
      return seen;
    };
    const first = await visit();
    const repeat = await visit();
    return { firstPaint: first.paintMs, firstInteractive: first.interactiveMs, repeatPaint: repeat.paintMs };
  } finally {
    await context.close();
  }
}

/** Only the adapter below needs Playwright. Tests supply the same visit interface with fixed observations. */
const PROFILES = ["slow", "recent"];
const PROTOCOLS = ["h1", "h2"];

/** `--only`, `--profiles`, `--protocols` as comma lists; unknown profiles or protocols are refused here, unknown pages
 * once the pages are known. An empty filter is the whole comparison.
 * @param {{ only?: string | string[], profiles?: string | string[], protocols?: string | string[] }} [asked]
 * @returns {Record<string, string[]>} */
export function filterOf({ only, profiles, protocols } = {}) {
  const list = value => value === undefined || value === null || value === "" ? undefined
    : (Array.isArray(value) ? value : String(value).split(",")).map(one => one.trim()).filter(Boolean);
  const filter = { only: list(only), profiles: list(profiles), protocols: list(protocols) };
  for (const [key, allowed] of [["profiles", PROFILES], ["protocols", PROTOCOLS]]) {
    const bad = filter[key]?.filter(one => !allowed.includes(one)) ?? [];
    if (bad.length) throw new Error(`Unknown ${key}: ${bad.join(", ")} (choose from ${allowed.join(", ")})`);
  }
  return Object.fromEntries(Object.entries(filter).filter(([, value]) => value !== undefined));
}

export async function compare({ calibrate, open, tolerance, load = loadavg, progress = () => {}, filter = {} }) {
  const before = { ...await calibrate(), loadAverage: load() };
  const measurements = [];
  for (const profile of filter.profiles ?? PROFILES) for (const protocol of filter.protocols ?? PROTOCOLS) {
    const phones = {};
    for (const build of BUILDS) phones[build] = await open(build, profile, protocol, before);
    const pages = phones.base.pages;
    if (!pages.size || pages.size !== phones.candidate.pages.size || [...pages.keys()].some(page => !phones.candidate.pages.has(page))) {
      throw new Error("Both builds must cover the same nonempty set of pages");
    }
    if (filter.only) {
      const missing = filter.only.filter(name => !pages.has(name));
      if (missing.length) throw new Error(`No such page: ${missing.join(", ")} (pages: ${[...pages.keys()].join(", ")})`);
    }
    for (const page of pages.keys()) {
      if (filter.only && !filter.only.includes(page)) continue;
      progress(profile, protocol, page);
      const samples = { base: [], candidate: [] };
      // Alternate the leader within each page: AB, BA, AB, BA... for equal exposure to drift.
      for (let round = 0; round < SAMPLES; round++) {
        for (const build of round % 2 ? ["candidate", "base"] : BUILDS) {
          samples[build].push(await sample(phones[build], page, protocol));
        }
      }
      for (const metric of METRICS) measurements.push({ page, profile, protocol, metric,
        base: samples.base.map(one => one[metric]), candidate: samples.candidate.map(one => one[metric]) });
    }
  }
  const after = { ...await calibrate(), loadAverage: load() };
  const drift = calibrationDrift(before, after);
  const stable = drift <= tolerance;
  // A filtered run says so in its evidence, so a partial comparison is never read as the whole one.
  return { samples: SAMPLES, ...(Object.keys(filter).length ? { filter } : {}), calibration: { before, after, drift, tolerance, stable }, ...judgeTimings(measurements, stable) };
}

function printReport({ calibration, rows, verdict }) {
  const { before, after, drift, tolerance, stable } = calibration;
  const percent = value => (100 * value).toFixed(1) + "%";
  console.log(`Load average (1, 5, 15 min) ${before.loadAverage.join(", ")} → ${after.loadAverage.join(", ")}`);
  console.log(`Calibration drift ${percent(drift)} (limit ${percent(tolerance)})`);
  if (!stable) console.log("Machine speed changed during the run. Repeat on a quiet machine.");
  const signed = value => (value > 0 ? "+" : "") + value.toFixed(1);
  const table = [["Profile", "HTTP", "Page", "Metric", "Base ms", "Candidate ms", "Δ ms", "Δ %", "95% CI (ms)", "MW p", "Holm p", "Verdict"]];
  for (const row of rows) table.push([row.profile, row.protocol, row.page, row.metric, row.baseMs.toFixed(1),
    row.candidateMs.toFixed(1), signed(row.deltaMs), signed(row.deltaPercent), `[${row.ci95Ms.map(signed).join(", ")}]`,
    row.p.toPrecision(4), row.holmP.toPrecision(4), row.verdict]);
  const widths = table[0].map((_, i) => Math.max(...table.map(line => line[i].length)));
  for (const line of table) console.log(line.map((cell, i) => i >= 4 && i <= 10 ? cell.padStart(widths[i]) : cell.padEnd(widths[i])).join("  ").trimEnd());
  console.log(verdict);
}

function checkout(path) {
  const dir = realpathSync(path);
  for (const file of ["dist/serve.js", "dist/browser/manifest.json", "test/perf/speed-world.ts", "node_modules/tsx/dist/cli.mjs"]) {
    accessSync(join(dir, file));
  }
  return { dir, version: JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version };
}

async function measureBuilds(builds, filter = {}) {
  const { checkedEnv, here, loadPlaywright, stopOwned } = await import("./e2e-kit.mjs");
  const { chromiumLaunchOptions } = await import("./chrome-launch.mjs");
  const { calibrate, openPhone, phoneShape, speedPages, startWorld } = await import("./speed-measure.mjs");
  const { reference, calibrationTolerance } = JSON.parse(readFileSync(join(here, "test/perf/speed-ceilings.json"), "utf8"));
  const worlds = {};
  try {
    for (const build of BUILDS) worlds[build] = await startWorld(builds[build].dir, TASKS, true);
    const { chromium } = await loadPlaywright();
    const keys = BUILDS.map(build => worlds[build].front.spki).join(",");
    const browser = await chromium.launch(chromiumLaunchOptions({ headless: true, env: checkedEnv(worlds.base.env),
      args: [`--ignore-certificate-errors-spki-list=${keys}`] }, { ephemeral: true }));
    try {
      return await compare({
        filter,
        tolerance: calibrationTolerance,
        calibrate: () => calibrate(browser),
        progress: (profile, protocol, page) => console.error(`Measuring ${profile} ${protocol} ${page}`),
        open: async (build, profile, protocol, before) => {
          const world = worlds[build];
          const phone = await openPhone(browser, world, protocol, phoneShape(profile, reference, before));
          return { ...phone, pages: new Map(speedPages(world.facts)) };
        },
      });
    } finally {
      await browser.close();
    }
  } finally {
    try {
      await Promise.all(Object.values(worlds).map(world => world.front.close()));
    } finally {
      await stopOwned();
    }
  }
}

/** Replace stale evidence even when a visit fails. Only a measured regression exits 1.
 * @param {{ base: string, candidate: string, output: string, only?: string, profiles?: string, protocols?: string }} options
 * @param {typeof measureBuilds} [measure] */
export async function runComparison({ base, candidate, output, only, profiles, protocols }, measure = measureBuilds) {
  const at = new Date().toISOString();
  const out = output ?? join(import.meta.dirname, "..", "evidence", "speed-compare");
  mkdirSync(out, { recursive: true });
  const file = join(out, "speed-compare.json");
  let builds, result;
  try {
    builds = { base: checkout(base), candidate: checkout(candidate) };
    result = await measure(builds, filterOf({ only, profiles, protocols }));
  } catch (error) {
    result = { verdict: "INCONCLUSIVE", rows: [], error: error instanceof Error ? error.message : String(error) };
  }
  writeFileSync(file, JSON.stringify({ at, builds, tasks: TASKS, ...result }, null, 2) + "\n");
  console.log(`Report saved to ${file}`);
  if ("error" in result) console.error(`INCONCLUSIVE — ${result.error}`);
  else printReport(result);
  return result.verdict === "REGRESSION" ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: {
    base: { type: "string" }, candidate: { type: "string" }, output: { type: "string" }, playwright: { type: "string" },
    only: { type: "string" }, profiles: { type: "string" }, protocols: { type: "string" },
  } });
  if (!values.base || !values.candidate) {
    throw new Error("Usage: node scripts/speed-compare.mjs --base <dir> --candidate <dir> [--only \"Settings,Work\"] [--profiles slow,recent] [--protocols h1,h2]");
  }
  process.exitCode = await runComparison(values);
}
