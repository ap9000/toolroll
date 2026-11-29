#!/usr/bin/env node
/**
 * The phone speed budget (`npm run test:perf:speed`, CI: .github/workflows/wire-budgets.yml, job "phone speed budget").
 * Every console page, at owner size (test/perf/speed-world.ts: the wire world with about 1,000 tasks, served by the
 * built console, no model, no network), in Chromium on a phone profile: 390x844, a 4x slower CPU, 10 Mbps down and a
 * 60 ms round trip. It fails when a page takes longer than its budget (test/perf/speed-ceilings.json): 500 ms from
 * navigation to the page drawn by the app (repeat visit, the browser's cache warm, as a person who uses the console),
 * and 100 ms of server time; a page over the bar today has its own ceiling there, with the reason.
 *
 * Built never to flake:
 * - Medians, never one reading: each page's phone time is the median of SAMPLES visits after one warm-up visit, and its
 *   server time the median of SERVER_SAMPLES unthrottled reads after a warm-up. Nothing is retried and nothing waits a
 *   fixed time: every wait is for a fact (the page's own "rendered" event, a ready line).
 * - The phone is the same phone on every computer: "4x slower" is relative to the computer the budgets were set on.
 *   Before measuring, a fixed JavaScript workload is timed (median of 7) in the browser and in Node, and compared with
 *   the reference timings in the ceilings file: the browser's CPU slowdown becomes 4 x (reference / this computer),
 *   kept between 1 and 8, and server times are scaled by the same ratio for Node. A shared CI runner half as fast as
 *   the reference then emulates the same phone (a 2x slowdown) instead of an eight-times-slower one.
 * - The network is emulated by the browser itself (latency and throughput are fixed, not measured).
 * - Pages run one at a time, nothing else runs in the job.
 * - A noise allowance (the ceilings file's `noiseAllowance`, 15%): a median over its ceiling but within the allowance
 *   is reported as over the bar and does not fail; past it, it fails. A shared runner's jitter stays inside it; a real
 *   regression (a bigger bundle, a slower read) goes past it.
 * A failure prints every page's numbers; the report goes to <--output>/speed-budget.json (default: evidence/speed-budget/).
 *
 *   node scripts/speed-budget.mjs [--tasks 1000] [--samples 5] [--output folder] [--playwright <index.mjs>] [--write-reference]
 *
 * --write-reference prints this computer's calibration timings (to set the reference when the budgets are re-based).
 */
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { freePort, here, flag, loadPlaywright, option, ownRoot, spawnOwned, stopOwned } from "./e2e-kit.mjs";
import { isolatedEnvironment } from "./isolated-env.mjs";
import { makeTempRoot } from "./suite-lifecycle.mjs";

const TASKS = Number(option("--tasks", "1000"));
const SAMPLES = Number(option("--samples", "5"));
const SERVER_SAMPLES = 7;
const CEILINGS = JSON.parse(readFileSync(join(here, "test", "perf", "speed-ceilings.json"), "utf8"));
// A folder, as for every e2e script (e2e-kit.mjs keeps its process list there): the report is speed-budget.json in it.
const OUT = join(option("--output", join(here, "evidence", "speed-budget")), "speed-budget.json");
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true };
const NETWORK = { offline: false, latency: 60, downloadThroughput: 10e6 / 8, uploadThroughput: 5e6 / 8 };

const median = values => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.floor((sorted.length - 1) / 2)]; };
/** A fixed CPU workload (objects, strings, a sort), timed 7 times, the median: the same function runs in Node and, sent
 * as its source, in the page. */
function bench() {
  const times = [];
  for (let round = 0; round < 7; round++) {
    const started = performance.now();
    const rows = [];
    for (let i = 0; i < 200000; i++) rows.push({ i, s: "k" + (i * 7919 % 100003) });
    rows.sort((a, b) => a.s < b.s ? -1 : a.s > b.s ? 1 : 0);
    let n = 0;
    for (const row of rows) n += row.s.length;
    if (n === 0) throw new Error("the workload did nothing");
    times.push(performance.now() - started);
  }
  times.sort((a, b) => a - b);
  return times[3];
}

function readyLine(child) {
  return new Promise((resolve, reject) => {
    let buffered = "", errors = "";
    child.stdout.on("data", chunk => {
      buffered += chunk;
      const line = buffered.split("\n").find(one => one.startsWith("{"));
      if (line !== undefined) { try { resolve(JSON.parse(line)); } catch (error) { reject(error); } }
    });
    child.stderr.on("data", chunk => { errors += chunk; });
    child.on("exit", code => reject(new Error(`the speed world stopped (${code}) before it listened:\n${errors.slice(-2000)}`)));
  });
}
function serverRead(base, path, cookie) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const req = request(base + path, { headers: { cookie, accept: "text/html", "accept-encoding": "br, gzip" } }, response => {
      response.resume();
      response.on("end", () => resolve({ ms: performance.now() - started, status: response.statusCode }));
    });
    req.on("error", reject);
    req.end();
  });
}

const root = realpathSync(makeTempRoot("so-speed-"));
ownRoot(root);
const iso = isolatedEnvironment({ root });
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const report = { at: new Date().toISOString(), tasks: TASKS, samples: SAMPLES, calibration: null, pages: [], violations: [], overBar: [] };
try {
  const world = spawnOwned("speed world", process.execPath, [join(here, "node_modules", "tsx", "dist", "cli.mjs"), join(here, "test", "perf", "speed-world.ts"), root, String(port), String(TASKS)],
    { cwd: here, env: iso.env, stdio: ["ignore", "pipe", "pipe"] });
  const facts = await readyLine(world);
  const { chromium } = await loadPlaywright();
  const browser = await chromium.launch({ headless: true });
  try {
    // Calibration: this computer against the reference the budgets were set on.
    const nodeBench = bench();
    const probe = await browser.newPage();
    const browserBench = await probe.evaluate(bench);
    await probe.close();
    if (flag("--write-reference")) console.log(`reference for this computer: ${JSON.stringify({ browserBenchMs: Math.round(browserBench * 10) / 10, nodeBenchMs: Math.round(nodeBench * 10) / 10 })}`);
    const reference = CEILINGS.reference;
    const cpuRate = Math.min(8, Math.max(1, reference.cpuSlowdown * reference.browserBenchMs / browserBench));
    const serverScale = reference.nodeBenchMs / nodeBench;
    report.calibration = { browserBenchMs: browserBench, nodeBenchMs: nodeBench, cpuRate, serverScale };
    console.log(`calibration: browser workload ${browserBench.toFixed(1)} ms (reference ${reference.browserBenchMs}) -> CPU slowdown ${cpuRate.toFixed(2)}x; node ${nodeBench.toFixed(1)} ms (reference ${reference.nodeBenchMs}) -> server times x${serverScale.toFixed(2)}`);

    // Sign in once; every visit reuses the session.
    const login = await browser.newContext(PHONE);
    const page0 = await login.newPage();
    await page0.goto(`${base}/login`);
    await page0.fill("#login-name", "alex");
    await page0.fill("#login-password", facts.people.alex);
    await Promise.all([page0.waitForURL(url => !url.pathname.startsWith("/login")), page0.press("#login-password", "Enter")]);
    const storageState = await login.storageState();
    await login.close();
    const cookie = storageState.cookies.map(one => `${one.name}=${one.value}`).join("; ");

    const pages = [["Work", "/"], ["Work (board)", "/?view=board"], ["Task page", `/t/${encodeURIComponent(facts.probeTask)}`], ["Result tab", `/t/${encodeURIComponent(facts.resultTask)}?tab=result`],
      ["Chat", "/chat"], ["Agents", "/agents"], ["Agents Live", "/agents?view=live"], ["Settings", "/settings"], ["Settings: models", "/settings/models"],
      ["Settings: general", "/settings/general"], ["Settings: sessions", "/settings/sessions"], ["Spend", "/spend"], ["Flows", "/flows"], ["Projects", "/projects"],
      ["Search", "/search?q=checkout"]];
    for (const [label, path] of pages) {
      await serverRead(base, path, cookie);
      const server = [];
      for (let i = 0; i < SERVER_SAMPLES; i++) {
        const read = await serverRead(base, path, cookie);
        if (read.status !== 200) throw new Error(`${label} (${path}) answered ${read.status}`);
        server.push(read.ms);
      }
      const context = await browser.newContext({ ...PHONE, storageState });
      const visit = async () => {
        const page = await context.newPage();
        await page.addInitScript(() => { window.__rendered = 0; addEventListener("standing-orders:workspace-rendered", () => { if (!window.__rendered) window.__rendered = performance.now(); }); });
        const cdp = await context.newCDPSession(page);
        await cdp.send("Network.enable");
        await cdp.send("Network.emulateNetworkConditions", NETWORK);
        await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpuRate });
        const answer = await page.goto(base + path, { waitUntil: "load" });
        if (answer === null || answer.status() !== 200) throw new Error(`${label} (${path}) answered ${answer?.status()}`);
        // The fact waited on: the app has drawn the page.
        await page.waitForFunction(() => window.__rendered > 0, null, { timeout: 30_000 });
        const ms = await page.evaluate(() => Math.max(performance.getEntriesByType("navigation")[0].loadEventEnd, window.__rendered));
        await page.close();
        return ms;
      };
      await visit();
      const phone = [];
      for (let i = 0; i < SAMPLES; i++) phone.push(await visit());
      await context.close();
      const own = CEILINGS.pages[label] ?? {};
      const row = { label, path, phoneMs: Math.round(median(phone)), serverMs: Math.round(median(server) * serverScale),
        phoneCeiling: own.phoneLoadMs ?? CEILINGS.budget.phoneLoadMs, serverCeiling: own.serverMs ?? CEILINGS.budget.serverMs, phoneSamples: phone.map(Math.round), serverSamples: server.map(Math.round) };
      report.pages.push(row);
      const allowed = ceiling => Math.round(ceiling * (1 + CEILINGS.noiseAllowance));
      const judge = (what, value, ceiling) => {
        if (value > allowed(ceiling)) report.violations.push(`${label}: ${what} ${value} ms, over its ${ceiling} ms and the noise allowance (${allowed(ceiling)} ms)`);
        else if (value > ceiling) report.overBar.push(`${label}: ${what} ${value} ms, over its ${ceiling} ms but inside the noise allowance`);
      };
      judge("phone load", row.phoneMs, row.phoneCeiling);
      judge("server time", row.serverMs, row.serverCeiling);
      console.log(`${label.padEnd(20)} phone ${String(row.phoneMs).padStart(5)} ms (ceiling ${row.phoneCeiling}; ${Math.min(...row.phoneSamples)}-${Math.max(...row.phoneSamples)})   server ${String(row.serverMs).padStart(4)} ms (ceiling ${row.serverCeiling})`);
    }
  } finally {
    await browser.close();
  }
} finally {
  await stopOwned();
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
}
if (report.overBar.length > 0) console.log(`\nOver the bar, inside the noise allowance:\n${report.overBar.map(one => `  ${one}`).join("\n")}`);
if (report.violations.length > 0) {
  console.error(`\nOver budget:\n${report.violations.map(one => `  ${one}`).join("\n")}\nRaising a ceiling is deliberate: edit test/perf/speed-ceilings.json with its reason (a Gate-change trailer discloses it).`);
  process.exitCode = 1;
}
