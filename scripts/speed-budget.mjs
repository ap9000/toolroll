#!/usr/bin/env node
/**
 * The phone speed budget (`npm run test:perf:speed`; CI: .github/workflows/wire-budgets.yml, step "Phone speed
 * budget"). Every console page, at owner size (test/perf/speed-world.ts: the wire world with about 1,000 tasks, served
 * by the built console, no model, no network), in Chromium on a phone profile: 390x844, a 4x slower CPU, 10 Mbps down
 * and a 60 ms round trip. Ceilings: test/perf/speed-ceilings.json.
 *
 * Two kinds of numbers, held differently:
 * - The GATE is deterministic, the same on every computer: for each page's first visit (a cold cache), the bytes on its
 *   critical path (the document, stylesheets and scripts fetched before the app has taken the page over, as sent:
 *   compressed) and how many requests that takes, and the bytes before its first paint (the document and the
 *   stylesheets: the server draws the page, src/workspace-ssr.ts). A page over a ceiling fails the run, and so does a
 *   page whose document the server did not draw or whose markup the app could not hydrate as drawn (a mismatch). These
 *   move only when the code or the world does (a few bytes of masks and nonces aside, which the ceilings' margin covers).
 * - TIMINGS are reported, never gated in CI: on a first visit and on a repeat visit (the cache warm), the first paint
 *   (navigation to the first contentful paint: the server's drawing of the page) and the time the app has taken it
 *   over (hydrated: every part of it answers), the layout shift over the load, and the server's wall time and CPU time
 *   per read. Wall-clock times on a
 *   shared runner move with whatever else the machine does, so they say how fast, not whether a change passes. Each is
 *   a median (SAMPLES visits after a warm-up; SERVER_SAMPLES reads), with every sample in the report. --strict-timings
 *   (for a quiet computer of your own) makes a timing over its ceiling and the noise allowance fail too.
 *
 * Calibration: "4x slower" is relative to the computer the timing ceilings were set on. A fixed JavaScript workload is
 * timed in the browser and in Node before the pages and again after them; the CPU slowdown is 4 x (reference / this
 * computer), kept between 1 and 8, and server wall times are scaled the same way. If the two calibrations differ by
 * more than the ceilings file's calibrationTolerance, the machine's speed changed during the run: the timings are
 * marked unstable in the report and never judged, and the run says so. Every wait is for a fact (a ready line, the
 * page's own rendered event); nothing is retried.
 *
 * Two ways in, both timed: HTTP/1.1 straight to the console, and HTTP/2 over TLS through a local proxy in front of it,
 * as the owner reaches it (Tailscale's HTTPS front speaks h2 to the browser). The resource gate reads the HTTP/1.1 pass
 * (the bytes and requests are the same either way); the h2 timings are reported beside it.
 *
 *   node scripts/speed-budget.mjs [--tasks 1000] [--samples 5] [--output folder] [--playwright <index.mjs>]
 *     [--protocols h1,h2] [--profiles slow,recent] [--pages "Work,Chat"] [--trace] [--strict-timings] [--write-reference] [--write-resource-ceilings]
 *
 * --sizes-only judges the same gate from one first visit to each page (HTTP/1.1, no CPU slowdown) and times nothing:
 * what the pre-push hook runs, in seconds (`npm run test:perf:size`).
 * --assets-only reports bundled workspace bytes without a browser. It cannot judge a page or its timing.
 * --profiles slow,recent times every page a second way, as a recent iPhone on good Wi-Fi (RECENT below), reported beside
 * the slow phone under each page's `recent` and never judged.
 * --pages times only the pages named (by label; the resource gate then judges only those, and refuses to rewrite the
 * ceilings). --trace adds each page's first-visit waterfall to the report (every resource's start, first byte and end,
 * its size as sent, and the long tasks), for finding what a visit waits on.
 *
 * --write-reference prints this computer's calibration timings; --write-resource-ceilings rewrites the resource
 * ceilings from this run (measured plus RESOURCE_MARGIN). Both are deliberate re-basings: the file is a gate.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { checkedEnv, here, flag, loadPlaywright, option, stopOwned } from "./e2e-kit.mjs";
import { chromiumLaunchOptions } from "./chrome-launch.mjs";
import { calibrate, openPhone, phoneShape, speedPages, startWorld } from "./speed-measure.mjs";
import { calibrationDrift } from "./speed-stats.mjs";

const TASKS = Number(option("--tasks", "1000"));
const SIZES_ONLY = flag("--sizes-only");
const SAMPLES = Number(option("--samples", "5"));
const FIRST_SAMPLES = 3;
const SERVER_SAMPLES = 7;
/** Above the measured bytes, what a resource ceiling written from a run allows: masks and nonces move a few bytes. */
const RESOURCE_MARGIN = 0.03;
const CEILINGS_FILE = join(here, "test", "perf", "speed-ceilings.json");
const CEILINGS = JSON.parse(readFileSync(CEILINGS_FILE, "utf8"));
// A folder, as for every e2e script (e2e-kit.mjs keeps its process list there): the report is speed-budget.json in it.
const OUT = join(option("--output", join(here, "evidence", "speed-budget")), "speed-budget.json");
const PROFILES = option("--profiles", "slow").split(",").filter(one => one === "slow" || one === "recent");
if (!PROFILES.includes("slow")) throw new Error("--profiles: the slow phone is always timed (it is the budget's reference)");
const PROTOCOLS = SIZES_ONLY ? ["h1"] : option("--protocols", "h1,h2").split(",").filter(one => one === "h1" || one === "h2");
const ONLY = option("--pages", null)?.split(",").map(one => one.trim()).filter(Boolean) ?? null;
const TRACE = flag("--trace");
if (SIZES_ONLY && ["--strict-timings", "--write-reference", "--write-resource-ceilings"].some(flag)) throw new Error("--sizes-only times nothing and visits each page once: run without it for this");
if (ONLY !== null && flag("--write-resource-ceilings")) throw new Error("--write-resource-ceilings rewrites every page's ceiling: run it without --pages");

const median = values => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.floor((sorted.length - 1) / 2)]; };
let probes = 0;
function serverRead(base, path, cookie) {
  const probe = String(++probes);
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const req = request(base + path, { headers: { cookie, accept: "text/html", "accept-encoding": "br, gzip", "x-speed-probe": probe } }, response => {
      response.resume();
      response.on("end", () => resolve({ ms: performance.now() - started, status: response.statusCode, probe }));
    });
    req.on("error", reject);
    req.end();
  });
}

if (flag("--assets-only")) {
  const { brotliCompressSync, gzipSync } = await import("node:zlib");
  const { WORKSPACE_STYLE } = await import("../dist/browser-shell.js");
  const folder = join(here, "dist", "browser");
  const { assets } = JSON.parse(readFileSync(join(folder, "manifest.json"), "utf8"));
  function reportBytes(name, bytes) {
    console.log(name, bytes.length, gzipSync(bytes).length, brotliCompressSync(bytes).length);
  }
  console.log("Workspace assets only (raw, gzip, Brotli bytes). No page budget or timing verdict.");
  WORKSPACE_STYLE.serve({ headers: {} }, { writeHead() {}, end(bytes) { reportBytes("workspace style", bytes); } });
  for (const name of ["workspace.css", "workspace.js"]) reportBytes(name, readFileSync(join(folder, assets[name].file)));
  process.exit(0);
}

const report = { at: new Date().toISOString(), tasks: TASKS, samples: SAMPLES, protocols: PROTOCOLS, calibration: null, pages: [], violations: [], timingNotes: [] };
/** The gate: each page's bytes and requests against its ceilings, and that the server drew what the app then kept. */
function judgeSizes() {
  const resources = CEILINGS.resources ?? {};
  for (const row of report.pages) {
    const ceiling = resources[row.label];
    if (ceiling === undefined) { report.violations.push(`${row.label}: no resource ceiling (add one: --write-resource-ceilings)`); continue; }
    if (row.criticalBytes > ceiling.criticalBytes) report.violations.push(`${row.label}: ${row.criticalBytes} bytes on the critical path, over its ${ceiling.criticalBytes}`);
    if (row.criticalRequests > ceiling.criticalRequests) report.violations.push(`${row.label}: ${row.criticalRequests} critical requests, over its ${ceiling.criticalRequests}`);
    if (ceiling.paintBytes !== undefined && row.paintBytes > ceiling.paintBytes) report.violations.push(`${row.label}: ${row.paintBytes} bytes before its first paint, over its ${ceiling.paintBytes}`);
    // The page paints before its scripts arrive only when the server drew it, and the app keeps that drawing only when
    // its own first render matches it: either failing is a bug, whatever the timings.
    for (const protocol of PROTOCOLS) {
      if (!row[protocol].drawn) report.violations.push(`${row.label} (${protocol}): the server did not draw the page (no data-render on its workspace)`);
      if (!row[protocol].sheets) report.violations.push(`${row.label} (${protocol}): a stylesheet it links did not load`);
      if (row[protocol].earlySheets > 0) report.violations.push(`${row.label} (${protocol}): today's stylesheets were fetched before the page was interactive`);
      if (!row[protocol].upgraded) report.violations.push(`${row.label} (${protocol}): today's stylesheets were not added once the page was idle`);
      if (row[protocol].mismatches > 0) report.violations.push(`${row.label} (${protocol}): ${row[protocol].mismatches} hydration mismatches (React drew part of the page again)`);
    }
  }
}
let front = null;
const strictTimings = flag("--strict-timings");
try {
  const world = await startWorld(here, TASKS, PROTOCOLS.includes("h2"));
  front = world.front;
  const { base, facts, lines } = world;
  const { chromium } = await loadPlaywright();
  const browser = await chromium.launch(chromiumLaunchOptions({ headless: true, env: checkedEnv(world.env) }, { ephemeral: true })), mainBrowser = browser;
  measuring: try {
    const pages = speedPages(facts).filter(([label]) => ONLY === null || ONLY.includes(label));
    if (ONLY !== null && pages.length !== ONLY.length) throw new Error(`--pages names a page the budget doesn't time: ${ONLY.join(", ")}`);
    if (SIZES_ONLY) {
      const { visit, newContext } = await openPhone(browser, world, "h1", { ...phoneShape("slow", CEILINGS.reference, CEILINGS.reference), rate: 1 });
      for (const [label, path] of pages) {
        const cold = await newContext(), one = await visit(cold, label, path);
        await cold.close();
        report.pages.push({ label, path, criticalBytes: one.bytes, criticalRequests: one.requests, paintBytes: one.paintBytes, h1: { ...one, upgraded: one.upgraded || one.styles === "all" } });
      }
      judgeSizes();
      if (report.violations.length === 0) console.log(`${report.pages.length} pages are within their sizes.`);
      break measuring;
    }
    const before = await calibrate(browser);
    if (flag("--write-reference")) console.log(`reference for this computer: ${JSON.stringify({ browserBenchMs: Math.round(before.browserBenchMs * 10) / 10, nodeBenchMs: Math.round(before.nodeBenchMs * 10) / 10 })}`);
    const reference = CEILINGS.reference;
    const cpuRate = phoneShape("slow", reference, before).rate;
    const recentRate = phoneShape("recent", reference, before).rate;
    const serverScale = reference.nodeBenchMs / before.nodeBenchMs;
    console.log(`calibration: browser workload ${before.browserBenchMs.toFixed(1)} ms (reference ${reference.browserBenchMs}) -> CPU slowdown ${cpuRate.toFixed(2)}x; node ${before.nodeBenchMs.toFixed(1)} ms (reference ${reference.nodeBenchMs}) -> server wall times x${serverScale.toFixed(2)}`);

    const rows = new Map();
    for (const profile of PROFILES) for (const protocol of PROTOCOLS) {
      const shape = phoneShape(profile, reference, before);
      // The slow phone's first way in reads the server and the resources; a second profile only times the visits.
      const primary = profile === "slow" && protocol === PROTOCOLS[0];
      // The h2 pass has a browser of its own that trusts the front's certificate.
      const browser = protocol === "h2" ? await chromium.launch(chromiumLaunchOptions({ headless: true, env: checkedEnv(world.env), args: [`--ignore-certificate-errors-spki-list=${front.spki}`] }, { ephemeral: true })) : mainBrowser;
      const { cookie, visit, newContext } = await openPhone(browser, world, protocol, shape, TRACE);

      for (const [label, path] of pages) {
        const wall = [], cpu = [];
        if (primary) {
          await serverRead(base, path, cookie);
          for (let i = 0; i < SERVER_SAMPLES; i++) {
            const read = await serverRead(base, path, cookie);
            if (read.status !== 200) throw new Error(`${label} (${path}) answered ${read.status}`);
            wall.push(read.ms);
            cpu.push(await lines.cpu(read.probe));
          }
        }
        const first = [];
        for (let i = 0; i < FIRST_SAMPLES; i++) {
          const cold = await newContext();
          first.push(await visit(cold, label, path));
          await cold.close();
        }
        if (first.some(one => one.http !== (protocol === "h2" ? "h2" : "http/1.1"))) throw new Error(`${label}: the ${protocol} pass was served over ${first.map(one => one.http).join(", ")}`);
        const warm = await newContext();
        await visit(warm, label, path);
        const repeat = [];
        for (let i = 0; i < SAMPLES; i++) repeat.push(await visit(warm, label, path));
        await warm.close();
        const row = rows.get(label) ?? { label, path };
        if (primary) Object.assign(row, {
          criticalBytes: median(first.map(one => one.bytes)), criticalRequests: Math.max(...first.map(one => one.requests)), paintBytes: median(first.map(one => one.paintBytes)),
          serverMs: Math.round(median(wall) * serverScale), serverCpuMs: Math.round(median(cpu) * 10) / 10,
        });
        const visits = [...first, ...repeat];
        const timed = {
          firstPaintMs: Math.round(median(first.map(one => one.paintMs))), firstMs: Math.round(median(first.map(one => one.ms))),
          firstInteractiveMs: Math.round(median(first.map(one => one.interactiveMs))),
          repeatPaintMs: Math.round(median(repeat.map(one => one.paintMs))), repeatMs: Math.round(median(repeat.map(one => one.ms))),
          repeatInteractiveMs: Math.round(median(repeat.map(one => one.interactiveMs))),
          layoutShift: Math.round(Math.max(...visits.map(one => one.shift)) * 1e4) / 1e4,
          styles: first[0].styles, sheets: visits.every(one => one.sheets), earlySheets: Math.max(...visits.map(one => one.earlySheets)), upgraded: visits.every(one => one.upgraded || one.styles === "all"),
          drawn: visits.every(one => one.drawn), mismatches: Math.max(...visits.map(one => one.mismatches)),
          samples: { firstPaint: first.map(one => Math.round(one.paintMs)), first: first.map(one => Math.round(one.ms)), firstInteractive: first.map(one => Math.round(one.interactiveMs)),
            repeatPaint: repeat.map(one => Math.round(one.paintMs)), repeat: repeat.map(one => Math.round(one.ms)), repeatInteractive: repeat.map(one => Math.round(one.interactiveMs)), bytes: first.map(one => one.bytes), paintBytes: first.map(one => one.paintBytes) },
        };
        if (TRACE) timed.trace = first[first.length - 1].trace;
        if (profile === "slow") row[protocol] = timed; else (row[profile] ??= {})[protocol] = timed;
        if (primary) Object.assign(row, { firstPaintMs: row[protocol].firstPaintMs, firstMs: row[protocol].firstMs, repeatMs: row[protocol].repeatMs, samples: { ...row[protocol].samples, serverWall: wall.map(Math.round), serverCpu: cpu.map(one => Math.round(one * 10) / 10) } });
        rows.set(label, row);
        const out = timed;
        console.log(`${profile === "slow" ? "" : `${profile} `}${protocol} ${label.padEnd(20)} critical ${String(Math.round(median(first.map(one => one.bytes)) / 1024)).padStart(4)} KB in ${String(Math.max(...first.map(one => one.requests))).padStart(2)} requests (paint ${String(Math.round(median(first.map(one => one.paintBytes)) / 1024)).padStart(3)} KB)   first paint ${String(out.firstPaintMs).padStart(4)} ms, hydrated ${String(out.firstMs).padStart(5)} ms, interactive ${String(out.firstInteractiveMs).padStart(5)} ms   repeat ${String(out.repeatPaintMs).padStart(4)} / ${String(out.repeatMs).padStart(4)} / ${String(out.repeatInteractiveMs).padStart(4)} ms   shift ${out.layoutShift}   styles ${out.styles}${out.drawn ? "" : "   NOT DRAWN BY THE SERVER"}${out.mismatches > 0 ? `   ${out.mismatches} HYDRATION MISMATCHES` : ""}${primary ? `   server ${String(row.serverMs).padStart(4)} ms (cpu ${row.serverCpuMs})` : ""}`);
      }
      if (browser !== mainBrowser) await browser.close();
    }
    report.pages = [...rows.values()];
    const after = await calibrate(browser);
    const drift = calibrationDrift(before, after);
    const stable = drift <= CEILINGS.calibrationTolerance;
    report.calibration = { before, after, drift, stable, cpuRate, serverScale, ...(PROFILES.includes("recent") ? { recentRate } : {}) };
    console.log(`calibration after: browser ${after.browserBenchMs.toFixed(1)} ms, node ${after.nodeBenchMs.toFixed(1)} ms (drift ${(drift * 100).toFixed(1)}%: ${stable ? "stable" : "UNSTABLE, timings not judged"})`);

    if (flag("--write-resource-ceilings")) {
      CEILINGS.resources = Object.fromEntries(report.pages.map(row => [row.label, { criticalBytes: Math.ceil(row.criticalBytes * (1 + RESOURCE_MARGIN)), criticalRequests: row.criticalRequests, paintBytes: Math.ceil(row.paintBytes * (1 + RESOURCE_MARGIN)) }]));
      writeFileSync(CEILINGS_FILE, `${JSON.stringify(CEILINGS, null, 2)}\n`);
      console.log(`rewrote the resource ceilings in ${CEILINGS_FILE}`);
    }
    // The gate: resources. Then the timings, reported (judged only with --strict-timings, and only when stable).
    judgeSizes();
    const timings = CEILINGS.timings;
    for (const row of report.pages) {
      const own = timings.pages[row.label] ?? {};
      const checks = [["server time", row.serverMs, own.serverMs ?? timings.budget.serverMs]];
      for (const protocol of PROTOCOLS) checks.push([`${protocol} first paint`, row[protocol].firstPaintMs, own.firstPaintMs ?? timings.budget.firstPaintMs],
        [`${protocol} repeat visit`, row[protocol].repeatMs, own.phoneLoadMs ?? timings.budget.phoneLoadMs], [`${protocol} first visit`, row[protocol].firstMs, own.firstVisitMs ?? timings.budget.firstVisitMs],
        [`${protocol} repeat visit interactive`, row[protocol].repeatInteractiveMs, own.repeatInteractiveMs ?? timings.budget.interactiveMs],
        [`${protocol} first visit interactive`, row[protocol].firstInteractiveMs, own.firstInteractiveMs ?? timings.budget.interactiveMs]);
      for (const [what, value, ceiling] of checks) {
        if (value <= ceiling) continue;
        const allowed = Math.round(ceiling * (1 + timings.noiseAllowance));
        const line = `${row.label}: ${what} ${value} ms, over its ${ceiling} ms${value > allowed ? ` and the noise allowance (${allowed} ms)` : ""}`;
        if (strictTimings && stable && value > allowed) report.violations.push(line); else report.timingNotes.push(line);
      }
    }
    if (strictTimings && !stable) report.violations.push(`calibration drifted ${(drift * 100).toFixed(1)}% during the run: this computer's speed changed, so its timings can't be judged`);
  } finally {
    await browser.close();
  }
} finally {
  await front?.close();
  await stopOwned();
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
}
if (report.timingNotes.length > 0) console.log(`\nTimings over their bar (reported${strictTimings ? "" : ", not gated"}):\n${report.timingNotes.map(one => `  ${one}`).join("\n")}`);
if (report.violations.length > 0) {
  console.error(`\nOver budget:\n${report.violations.map(one => `  ${one}`).join("\n")}\nRaising a ceiling is deliberate: edit test/perf/speed-ceilings.json with its reason (a Gate-change trailer discloses it).`);
  process.exitCode = 1;
}
