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
 *     [--protocols h1,h2] [--strict-timings] [--write-reference] [--write-resource-ceilings]
 *
 * --write-reference prints this computer's calibration timings; --write-resource-ceilings rewrites the resource
 * ceilings from this run (measured plus RESOURCE_MARGIN). Both are deliberate re-basings: the file is a gate.
 */
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { Agent, request } from "node:http";
import { createSecureServer } from "node:http2";
import { dirname, join } from "node:path";
import { checkedEnv, freePort, here, flag, loadPlaywright, option, ownRoot, spawnOwned, stopOwned } from "./e2e-kit.mjs";
import { isolatedEnvironment } from "./isolated-env.mjs";
import { makeTempRoot } from "./suite-lifecycle.mjs";

const TASKS = Number(option("--tasks", "1000"));
const SAMPLES = Number(option("--samples", "5"));
const FIRST_SAMPLES = 3;
const SERVER_SAMPLES = 7;
/** Above the measured bytes, what a resource ceiling written from a run allows: masks and nonces move a few bytes. */
const RESOURCE_MARGIN = 0.03;
const CEILINGS_FILE = join(here, "test", "perf", "speed-ceilings.json");
const CEILINGS = JSON.parse(readFileSync(CEILINGS_FILE, "utf8"));
// A folder, as for every e2e script (e2e-kit.mjs keeps its process list there): the report is speed-budget.json in it.
const OUT = join(option("--output", join(here, "evidence", "speed-budget")), "speed-budget.json");
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true };
const NETWORK = { offline: false, latency: 60, downloadThroughput: 10e6 / 8, uploadThroughput: 5e6 / 8 };
const CRITICAL = new Set(["document", "stylesheet", "script"]);
const PROTOCOLS = option("--protocols", "h1,h2").split(",").filter(one => one === "h1" || one === "h2");

/** HTTP/2 over TLS in front of the console (the shape of Tailscale's HTTPS front): each h2 stream is one HTTP/1.1
 * request to the console, its answer streamed back. A throwaway certificate for 127.0.0.1, made with openssl. */
function h2Front(root, consolePort, env) {
  const key = join(root, "h2-key.pem"), cert = join(root, "h2-cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"],
    { env: checkedEnv(env), stdio: "ignore" });
  const agent = new Agent({ keepAlive: true });
  const HOP = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-connection", "http2-settings", "te", "host"]);
  const server = createSecureServer({ key: readFileSync(key), cert: readFileSync(cert), allowHTTP1: false });
  server.on("stream", (stream, headers) => {
    const forward = {};
    for (const [name, value] of Object.entries(headers)) if (!name.startsWith(":") && !HOP.has(name)) forward[name] = value;
    forward.host = headers[":authority"];
    const upstream = request({ host: "127.0.0.1", port: consolePort, method: headers[":method"], path: headers[":path"], headers: forward, agent }, answer => {
      const back = { ":status": answer.statusCode };
      for (const [name, value] of Object.entries(answer.headers)) if (!HOP.has(name)) back[name] = value;
      if (stream.destroyed) { answer.resume(); return; }
      stream.respond(back);
      answer.pipe(stream);
    });
    upstream.on("error", () => { if (!stream.destroyed) { if (!stream.headersSent) stream.respond({ ":status": 502 }); stream.end(); } });
    // A stream the browser ends (a closed page's live stream) ends its request too, or its socket would be held for good.
    stream.on("close", () => upstream.destroy());
    stream.on("error", () => upstream.destroy());
    stream.pipe(upstream);
  });
  // The browser trusts exactly this certificate (by its key), so the front is an ordinary valid HTTPS origin to it: a
  // certificate error would also turn off the HTTP cache, and a repeat visit would download everything again.
  const spki = createHash("sha256").update(createPublicKey(readFileSync(cert)).export({ type: "spki", format: "der" })).digest("base64");
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve({ port: server.address().port, spki, close: () => new Promise(done => { agent.destroy(); server.close(() => done()); }) })));
}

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

/** The world's stdout: its ready line, then one line per probed read with that read's server CPU time. */
function worldLines(child) {
  const waiting = new Map(), seen = new Map();
  let buffered = "", errors = "", ready = null, readyWaiter = null, failed = null;
  const deliver = line => {
    let value;
    try { value = JSON.parse(line); } catch { return; }
    if (value.ready === true) { ready = value; readyWaiter?.resolve(value); return; }
    if (typeof value.probe === "string") {
      const wait = waiting.get(value.probe);
      if (wait) { waiting.delete(value.probe); wait(value.cpuMs); } else seen.set(value.probe, value.cpuMs);
    }
  };
  child.stdout.on("data", chunk => { buffered += chunk; let at; while ((at = buffered.indexOf("\n")) >= 0) { deliver(buffered.slice(0, at)); buffered = buffered.slice(at + 1); } });
  child.stderr.on("data", chunk => { errors += chunk; });
  child.on("exit", code => { failed = new Error(`the speed world stopped (${code}):\n${errors.slice(-2000)}`); readyWaiter?.reject(failed); });
  return {
    ready: () => ready !== null ? Promise.resolve(ready) : failed !== null ? Promise.reject(failed) : new Promise((resolve, reject) => { readyWaiter = { resolve, reject }; }),
    // guard: bound a read's CPU line arrives as its answer ends; one that never comes is a broken world, said, not waited on
    cpu: probe => seen.has(probe) ? Promise.resolve(seen.get(probe)) : new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiting.delete(probe); reject(new Error(`the speed world never reported the CPU of read ${probe}`)); }, 30_000);
      waiting.set(probe, value => { clearTimeout(timer); resolve(value); });
    }),
  };
}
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

const root = realpathSync(makeTempRoot("so-speed-"));
ownRoot(root);
const iso = isolatedEnvironment({ root });
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const report = { at: new Date().toISOString(), tasks: TASKS, samples: SAMPLES, protocols: PROTOCOLS, calibration: null, pages: [], violations: [], timingNotes: [] };
let front = null;
const strictTimings = flag("--strict-timings");
try {
  // The HTTP/2 front first: the console is told the address it answers on there.
  if (PROTOCOLS.includes("h2")) front = await h2Front(root, port, iso.env);
  const world = spawnOwned("speed world", process.execPath, [join(here, "node_modules", "tsx", "dist", "cli.mjs"), join(here, "test", "perf", "speed-world.ts"), root, String(port), String(TASKS), front === null ? "" : `127.0.0.1:${front.port}`],
    { cwd: here, env: iso.env, stdio: ["ignore", "pipe", "pipe"] });
  const lines = worldLines(world);
  const facts = await lines.ready();
  const { chromium } = await loadPlaywright();
  const browser = await chromium.launch({ headless: true }), mainBrowser = browser;
  try {
    const calibrate = async () => {
      const probe = await browser.newPage();
      const browserBenchMs = await probe.evaluate(bench);
      await probe.close();
      return { browserBenchMs, nodeBenchMs: bench() };
    };
    const before = await calibrate();
    if (flag("--write-reference")) console.log(`reference for this computer: ${JSON.stringify({ browserBenchMs: Math.round(before.browserBenchMs * 10) / 10, nodeBenchMs: Math.round(before.nodeBenchMs * 10) / 10 })}`);
    const reference = CEILINGS.reference;
    const cpuRate = Math.min(8, Math.max(1, reference.cpuSlowdown * reference.browserBenchMs / before.browserBenchMs));
    const serverScale = reference.nodeBenchMs / before.nodeBenchMs;
    console.log(`calibration: browser workload ${before.browserBenchMs.toFixed(1)} ms (reference ${reference.browserBenchMs}) -> CPU slowdown ${cpuRate.toFixed(2)}x; node ${before.nodeBenchMs.toFixed(1)} ms (reference ${reference.nodeBenchMs}) -> server wall times x${serverScale.toFixed(2)}`);

    const pages = [["Work", "/"], ["Work (board)", "/?view=board"], ["Task page", `/t/${encodeURIComponent(facts.probeTask)}`], ["Result tab", `/t/${encodeURIComponent(facts.resultTask)}?tab=result`],
      ["Chat", "/chat"], ["Agents", "/agents"], ["Agents Live", "/agents?view=live"], ["Settings", "/settings"], ["Settings: models", "/settings/models"],
      ["Settings: general", "/settings/general"], ["Settings: sessions", "/settings/sessions"], ["Spend", "/spend"], ["Flows", "/flows"], ["Projects", "/projects"],
      ["Search", "/search?q=checkout"]];
    const rows = new Map();
    for (const protocol of PROTOCOLS) {
      const at = protocol === "h2" ? `https://127.0.0.1:${front.port}` : base;
      const contextOptions = PHONE;
      // The h2 pass has a browser of its own that trusts the front's certificate.
      const browser = protocol === "h2" ? await chromium.launch({ headless: true, args: [`--ignore-certificate-errors-spki-list=${front.spki}`] }) : mainBrowser;
      // Sign in once per way in; every visit reuses the session. The page signed in to says this phone's width to the
      // server (a cookie, as every page does), which draws the next pages for it, as it would for the owner's phone.
      const login = await browser.newContext(contextOptions);
      const page0 = await login.newPage();
      await page0.goto(`${at}/login`);
      await page0.fill("#login-name", "alex");
      await page0.fill("#login-password", facts.people.alex);
      await Promise.all([page0.waitForURL(url => !url.pathname.startsWith("/login")), page0.press("#login-password", "Enter")]);
      await page0.waitForFunction(() => document.cookie.includes("so-vw="), null, { timeout: 30_000 });
      const storageState = await login.storageState();
      await login.close();
      const cookie = storageState.cookies.map(one => `${one.name}=${one.value}`).join("; ");

      /** One visit on the phone profile: its first paint, the time the app has taken the page over, the layout shift
       * meanwhile, whether the server drew it and the app hydrated it as drawn, and the critical path it took. */
      const visit = async (context, label, path) => {
        const page = await context.newPage();
        await page.addInitScript(() => {
          window.__rendered = 0; window.__paint = 0; window.__shift = 0;
          addEventListener("standing-orders:workspace-rendered", () => { if (!window.__rendered) window.__rendered = performance.now(); });
          new PerformanceObserver(list => { for (const one of list.getEntries()) if (one.name === "first-contentful-paint") window.__paint = one.startTime; }).observe({ type: "paint", buffered: true });
          new PerformanceObserver(list => { for (const one of list.getEntries()) if (!one.hadRecentInput) window.__shift += one.value; }).observe({ type: "layout-shift", buffered: true });
        });
        const cdp = await context.newCDPSession(page);
        await cdp.send("Network.enable");
        await cdp.send("Network.emulateNetworkConditions", NETWORK);
        await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpuRate });
        const fetched = [];
        page.on("requestfinished", one => { if (CRITICAL.has(one.resourceType())) fetched.push({ one }); });
        const answer = await page.goto(at + path, { waitUntil: "load" });
        if (answer === null || answer.status() !== 200) throw new Error(`${label} (${path}, ${protocol}) answered ${answer?.status()}`);
        // The fact waited on: the app has taken the page over (a page the server drew: hydrated in full).
        await page.waitForFunction(() => window.__rendered > 0 && window.__paint > 0, null, { timeout: 30_000 });
        // From navigation to the page taken over by the app: not the load event, which also waits for the typefaces (they
        // swap in, text shows at once in the fallback face). The first paint is the server's drawing of the page.
        const seen = await page.evaluate(() => {
          const mount = document.getElementById("standing-orders-workspace");
          return { ms: window.__rendered, paintMs: window.__paint, shift: window.__shift, drawn: mount?.hasAttribute("data-render") === true,
            mismatches: Number(mount?.getAttribute("data-hydration-errors") ?? 0),
            http: performance.getEntriesByType("navigation")[0].nextHopProtocol };
        });
        // What was on the way before the page was taken over: the document, its stylesheets and scripts, as sent; and of
        // those, what its first paint waited on (the document and its stylesheets).
        let bytes = 0, paintBytes = 0;
        for (const { one } of fetched) {
          const size = (await one.sizes()).responseBodySize;
          bytes += size;
          if (one.resourceType() !== "script") paintBytes += size;
        }
        const requests = fetched.length;
        await page.close();
        return { ...seen, bytes, paintBytes, requests };
      };

      for (const [label, path] of pages) {
        const wall = [], cpu = [];
        if (protocol === PROTOCOLS[0]) {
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
          const cold = await browser.newContext({ ...contextOptions, storageState });
          first.push(await visit(cold, label, path));
          await cold.close();
        }
        if (first.some(one => one.http !== (protocol === "h2" ? "h2" : "http/1.1"))) throw new Error(`${label}: the ${protocol} pass was served over ${first.map(one => one.http).join(", ")}`);
        const warm = await browser.newContext({ ...contextOptions, storageState });
        await visit(warm, label, path);
        const repeat = [];
        for (let i = 0; i < SAMPLES; i++) repeat.push(await visit(warm, label, path));
        await warm.close();
        const row = rows.get(label) ?? { label, path };
        if (protocol === PROTOCOLS[0]) Object.assign(row, {
          criticalBytes: median(first.map(one => one.bytes)), criticalRequests: Math.max(...first.map(one => one.requests)), paintBytes: median(first.map(one => one.paintBytes)),
          serverMs: Math.round(median(wall) * serverScale), serverCpuMs: Math.round(median(cpu) * 10) / 10,
        });
        const visits = [...first, ...repeat];
        row[protocol] = {
          firstPaintMs: Math.round(median(first.map(one => one.paintMs))), firstMs: Math.round(median(first.map(one => one.ms))),
          repeatPaintMs: Math.round(median(repeat.map(one => one.paintMs))), repeatMs: Math.round(median(repeat.map(one => one.ms))),
          layoutShift: Math.round(Math.max(...visits.map(one => one.shift)) * 1e4) / 1e4,
          drawn: visits.every(one => one.drawn), mismatches: Math.max(...visits.map(one => one.mismatches)),
          samples: { firstPaint: first.map(one => Math.round(one.paintMs)), first: first.map(one => Math.round(one.ms)), repeatPaint: repeat.map(one => Math.round(one.paintMs)), repeat: repeat.map(one => Math.round(one.ms)), bytes: first.map(one => one.bytes), paintBytes: first.map(one => one.paintBytes) },
        };
        if (protocol === PROTOCOLS[0]) Object.assign(row, { firstPaintMs: row[protocol].firstPaintMs, firstMs: row[protocol].firstMs, repeatMs: row[protocol].repeatMs, samples: { ...row[protocol].samples, serverWall: wall.map(Math.round), serverCpu: cpu.map(one => Math.round(one * 10) / 10) } });
        rows.set(label, row);
        const out = row[protocol];
        console.log(`${protocol} ${label.padEnd(20)} critical ${String(Math.round(median(first.map(one => one.bytes)) / 1024)).padStart(4)} KB in ${String(Math.max(...first.map(one => one.requests))).padStart(2)} requests (paint ${String(Math.round(median(first.map(one => one.paintBytes)) / 1024)).padStart(3)} KB)   first paint ${String(out.firstPaintMs).padStart(4)} ms, hydrated ${String(out.firstMs).padStart(5)} ms   repeat ${String(out.repeatPaintMs).padStart(4)} / ${String(out.repeatMs).padStart(4)} ms   shift ${out.layoutShift}${out.drawn ? "" : "   NOT DRAWN BY THE SERVER"}${out.mismatches > 0 ? `   ${out.mismatches} HYDRATION MISMATCHES` : ""}${protocol === PROTOCOLS[0] ? `   server ${String(row.serverMs).padStart(4)} ms (cpu ${row.serverCpuMs})` : ""}`);
      }
      if (browser !== mainBrowser) await browser.close();
    }
    report.pages = [...rows.values()];
    const after = await calibrate();
    const drift = Math.max(Math.abs(after.browserBenchMs - before.browserBenchMs) / Math.min(after.browserBenchMs, before.browserBenchMs),
      Math.abs(after.nodeBenchMs - before.nodeBenchMs) / Math.min(after.nodeBenchMs, before.nodeBenchMs));
    const stable = drift <= CEILINGS.calibrationTolerance;
    report.calibration = { before, after, drift, stable, cpuRate, serverScale };
    console.log(`calibration after: browser ${after.browserBenchMs.toFixed(1)} ms, node ${after.nodeBenchMs.toFixed(1)} ms (drift ${(drift * 100).toFixed(1)}%: ${stable ? "stable" : "UNSTABLE, timings not judged"})`);

    if (flag("--write-resource-ceilings")) {
      CEILINGS.resources = Object.fromEntries(report.pages.map(row => [row.label, { criticalBytes: Math.ceil(row.criticalBytes * (1 + RESOURCE_MARGIN)), criticalRequests: row.criticalRequests, paintBytes: Math.ceil(row.paintBytes * (1 + RESOURCE_MARGIN)) }]));
      writeFileSync(CEILINGS_FILE, `${JSON.stringify(CEILINGS, null, 2)}\n`);
      console.log(`rewrote the resource ceilings in ${CEILINGS_FILE}`);
    }
    // The gate: resources. Then the timings, reported (judged only with --strict-timings, and only when stable).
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
        if (row[protocol].mismatches > 0) report.violations.push(`${row.label} (${protocol}): ${row[protocol].mismatches} hydration mismatches (React drew part of the page again)`);
      }
    }
    const timings = CEILINGS.timings;
    for (const row of report.pages) {
      const own = timings.pages[row.label] ?? {};
      const checks = [["server time", row.serverMs, own.serverMs ?? timings.budget.serverMs]];
      for (const protocol of PROTOCOLS) checks.push([`${protocol} first paint`, row[protocol].firstPaintMs, own.firstPaintMs ?? timings.budget.firstPaintMs],
        [`${protocol} repeat visit`, row[protocol].repeatMs, own.phoneLoadMs ?? timings.budget.phoneLoadMs], [`${protocol} first visit`, row[protocol].firstMs, own.firstVisitMs ?? timings.budget.firstVisitMs]);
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
