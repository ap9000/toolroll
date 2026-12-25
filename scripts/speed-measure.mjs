/** Shared phone measurements for speed-budget and the interleaved release comparison. */
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { Agent, request } from "node:http";
import { createSecureServer } from "node:http2";
import { join } from "node:path";
import { checkedEnv, freePort, ownRoot, spawnOwned } from "./e2e-kit.mjs";
import { isolatedEnvironment } from "./isolated-env.mjs";
import { makeTempRoot } from "./suite-lifecycle.mjs";

const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true };
const NETWORK = { offline: false, latency: 60, downloadThroughput: 10e6 / 8, uploadThroughput: 5e6 / 8 };
/** The second way the pages are timed (--profiles slow,recent): a recent iPhone on good Wi-Fi through Tailscale. Its CPU
 * is 1.5x slower than the reference computer (an Apple-silicon laptop): an iPhone 15's A16 is about as fast per core as
 * that laptop's chip, and the 1.5 covers Safari's engine and a phone's thermal limits; scaled by the same calibration as
 * the slow profile's 4x (on a computer slower than the reference, never below no throttle at all). 50 Mbps down, 20 up,
 * a 30 ms round trip. In speed-budget, reported beside the slow phone: the slow phone stays the budget's reference. */
const RECENT = { cpuSlowdown: 1.5, network: { offline: false, latency: 30, downloadThroughput: 50e6 / 8, uploadThroughput: 20e6 / 8 } };
const CRITICAL = new Set(["document", "stylesheet", "script"]);

export function speedPages(facts) {
  return [["Work", "/"], ["Work (board)", "/?view=board"], ["Task page", `/t/${encodeURIComponent(facts.probeTask)}`], ["Result tab", `/t/${encodeURIComponent(facts.resultTask)}?tab=result`],
    ["Chat", "/chat"], ["Agents", "/agents"], ["Agents Live", "/agents?view=live"], ["Settings", "/settings"], ["Settings: models", "/settings/models"],
    ["Settings: general", "/settings/general"], ["Settings: sessions", "/settings/sessions"], ["Spend", "/spend"], ["Flows", "/flows"], ["Projects", "/projects"],
    ["Search", "/search?q=checkout"]];
}

export function phoneShape(profile, reference, before) {
  const recent = profile === "recent";
  const slowdown = recent ? RECENT.cpuSlowdown : reference.cpuSlowdown;
  return { network: recent ? RECENT.network : NETWORK, rate: Math.min(8, Math.max(1, slowdown * reference.browserBenchMs / before.browserBenchMs)) };
}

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
  let buffered = "", errors = "";
  const ready = Promise.withResolvers();
  const deliver = line => {
    let value;
    try { value = JSON.parse(line); } catch { return; }
    if (value.ready === true) { ready.resolve(value); return; }
    if (typeof value.probe === "string") {
      const wait = waiting.get(value.probe);
      if (wait) { waiting.delete(value.probe); wait(value.cpuMs); } else seen.set(value.probe, value.cpuMs);
    }
  };
  child.stdout.on("data", chunk => { buffered += chunk; let at; while ((at = buffered.indexOf("\n")) >= 0) { deliver(buffered.slice(0, at)); buffered = buffered.slice(at + 1); } });
  child.stderr.on("data", chunk => { errors += chunk; });
  child.on("error", ready.reject);
  child.on("exit", code => ready.reject(new Error(`the speed world stopped (${code}):\n${errors.slice(-2000)}`)));
  return {
    ready: ready.promise,
    // guard: bound a read's CPU line arrives as its answer ends; one that never comes is a broken world, said, not waited on
    cpu: probe => seen.has(probe) ? Promise.resolve(seen.get(probe)) : new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiting.delete(probe); reject(new Error(`the speed world never reported the CPU of read ${probe}`)); }, 30_000);
      waiting.set(probe, value => { clearTimeout(timer); resolve(value); });
    }),
  };
}

export async function calibrate(browser) {
  const probe = await browser.newPage();
  const browserBenchMs = await probe.evaluate(bench);
  await probe.close();
  return { browserBenchMs, nodeBenchMs: bench() };
}

/** Each checkout seeds and serves its own database with its own built console. The caller stops all owned children. */
export async function startWorld(dir, tasks, h2) {
  const root = realpathSync(makeTempRoot("so-speed-"));
  ownRoot(root);
  const { env } = isolatedEnvironment({ root });
  const port = await freePort();
  const front = h2 ? await h2Front(root, port, env) : null;
  try {
    const child = spawnOwned("speed world", process.execPath, [join(dir, "node_modules", "tsx", "dist", "cli.mjs"),
      join(dir, "test", "perf", "speed-world.ts"), root, String(port), String(tasks), front === null ? "" : `127.0.0.1:${front.port}`],
      { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
    const lines = worldLines(child);
    const facts = await lines.ready;
    return { base: `http://127.0.0.1:${port}`, facts, front, lines, env };
  } catch (error) {
    await front?.close();
    throw error;
  }
}

export async function openPhone(browser, { base, facts, front }, protocol, shape, traceEnabled = false) {
  const at = protocol === "h2" ? `https://127.0.0.1:${front.port}` : base;
  // Sign in once per way in; every visit reuses the session. The page signed in to says this phone's width to the
  // server (a cookie, as every page does), which draws the next pages for it, as it would for the owner's phone.
  const login = await browser.newContext(PHONE);
  const page0 = await login.newPage();
  await page0.goto(`${at}/login`);
  await page0.fill("#login-name", "alex");
  await page0.fill("#login-password", facts.people.alex);
  await Promise.all([page0.waitForURL(url => !url.pathname.startsWith("/login")), page0.press("#login-password", "Enter")]);
  await page0.waitForFunction(() => document.cookie.includes("so-vw="), null, { timeout: 30_000 });
  const signedIn = await login.storageState();
  // A cold visit has no note that this build's scripts are cached (browser-shell.ts SCRIPTS_CACHED_KEY, in localStorage).
  const storageState = { ...signedIn,
    origins: signedIn.origins.map(origin => ({ ...origin, localStorage: origin.localStorage.filter(one => one.name !== "so-scripts") })) };
  await login.close();
  const cookie = storageState.cookies.map(one => `${one.name}=${one.value}`).join("; ");

  /** One visit on the phone profile: its first paint, the time the app has taken the page over, the layout shift
   * meanwhile, whether the server drew it and the app hydrated it as drawn, and the critical path it took. */
  const visit = async (context, label, path) => {
    const page = await context.newPage();
    // The page says when it is interactive through a binding, so nothing polls it meanwhile (a waitForFunction
    // evaluates Playwright's own script in the page, some 20 ms at 4x CPU, in the middle of the hydration it times).
    let said;
    const interactive = new Promise(resolve => { said = resolve; });
    await page.exposeBinding("__speedInteractive", () => said());
    await page.addInitScript(() => {
      window.__rendered = 0; window.__interactive = 0; window.__paint = 0; window.__shift = 0;
      // Interactive: the app has taken the page over and the main thread is free for the first input, i.e. a task
      // queued at that moment has run (whatever the hydration's own commit left queued runs first).
      addEventListener("standing-orders:workspace-rendered", () => {
        if (window.__rendered) return;
        window.__rendered = performance.now();
        // The stylesheets the page was taken over on: the group's alone, or with today's two.
        const group = document.querySelector('link[rel="stylesheet"][data-so-styles]')?.getAttribute("data-so-styles");
        window.__styles = !group ? "all" : document.querySelectorAll('link[rel="stylesheet"]:not([data-so-styles])').length > 0 ? `${group}+all` : group;
        const channel = new MessageChannel();
        channel.port1.onmessage = () => { window.__interactive = performance.now(); window.__speedInteractive(); };
        channel.port2.postMessage(null);
      });
      new PerformanceObserver(list => { for (const one of list.getEntries()) if (one.name === "first-contentful-paint") window.__paint = one.startTime; }).observe({ type: "paint", buffered: true });
      new PerformanceObserver(list => { for (const one of list.getEntries()) if (!one.hadRecentInput) window.__shift += one.value; }).observe({ type: "layout-shift", buffered: true });
      window.__long = [];
      try { new PerformanceObserver(list => { for (const one of list.getEntries()) window.__long.push([Math.round(one.startTime), Math.round(one.duration)]); }).observe({ type: "longtask", buffered: true }); } catch { /* no long tasks here */ }
    });
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", shape.network);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: shape.rate });
    const fetched = [];
    page.on("request", one => { if (CRITICAL.has(one.resourceType())) fetched.push(one); });
    const answer = await page.goto(at + path, { waitUntil: "load" });
    if (answer === null || answer.status() !== 200) throw new Error(`${label} (${path}, ${protocol}) answered ${answer?.status()}`);
    // The fact waited on: the app has taken the page over (a page the server drew: hydrated in full).
    // guard: bound a page that never says it is interactive is a broken page, said, not waited on for good
    let timer;
    await Promise.race([interactive, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} (${path}, ${protocol}): the app never took the page over`)), 30_000); })]).finally(() => clearTimeout(timer));
    await page.waitForFunction(() => window.__interactive > 0 && window.__paint > 0, null, { timeout: 30_000 });
    // What was on the way before the page was taken over; a chunk the app asks for afterwards (the toasts' host) isn't.
    const origin = await page.evaluate(() => performance.timeOrigin + window.__rendered);
    // Counted by when it started: one still arriving now counts too, however fast this computer is.
    const critical = [];
    for (const one of [...fetched]) {
      // A request that failed has no response, start time or size.
      if (await one.response() !== null && one.timing().startTime < origin) critical.push(one);
    }
    await page.waitForFunction(() => document.fonts.status === "loaded", null, { timeout: 30_000 });
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    // A page on a group's sheet adds today's two in idle time once interactive (src/browser/styles.ts upgradeWhenIdle):
    // waited for, so every sheet it links is checked as loaded.
    await page.waitForFunction(() => {
      const links = [...document.querySelectorAll('link[rel="stylesheet"]')];
      const grouped = links.some(link => link.hasAttribute("data-so-styles"));
      return (!grouped || links.some(link => !link.hasAttribute("data-so-styles"))) && links.every(link => link.sheet !== null);
    }, null, { timeout: 30_000 });
    // From navigation to the page taken over by the app: not the load event, which also waits for the typefaces (they
    // swap in, text shows at once in the fallback face). The first paint is the server's drawing of the page.
    const seen = await page.evaluate(() => {
      const mount = document.getElementById("standing-orders-workspace");
      return { ms: window.__rendered, interactiveMs: window.__interactive, paintMs: window.__paint,
        // Which stylesheets the server gave the page (browser-shell.ts stylesFor), and whether it had to add today's two.
        // Every stylesheet the page links arrived and holds rules (a missing one would leave the page unstyled).
        sheets: [...document.querySelectorAll('link[rel="stylesheet"]')].every(link => { try { return link.sheet !== null && link.sheet.cssRules.length > 0; } catch { return false; } }),
        styles: window.__styles,
        // Today's two fetched before the page was interactive, on a page the group's sheet covered (they must wait for
        // idle time then).
        earlySheets: window.__styles === "all" || window.__styles.endsWith("+all") ? 0 : performance.getEntriesByType("resource")
          .filter(one => /\/assets\/workspace[-.][0-9a-f]{64}\.css$/.test(new URL(one.name).pathname) && one.startTime < window.__interactive).length,
        upgraded: document.querySelectorAll('link[rel="stylesheet"]:not([data-so-styles])').length > 0 && document.querySelector('link[rel="stylesheet"][data-so-styles]') !== null, shift: window.__shift, drawn: mount?.hasAttribute("data-render") === true,
        mismatches: Number(mount?.getAttribute("data-hydration-errors") ?? 0),
        http: performance.getEntriesByType("navigation")[0].nextHopProtocol };
    });
    // --trace: what the visit waited on, in order (a first visit's, kept per page).
    const trace = !traceEnabled ? null : await page.evaluate(() => {
      const short = name => { const path = new URL(name, location.href).pathname; return path.replace(/\.[0-9a-f]{64}\./, ".").slice(0, 60); };
      const nav = performance.getEntriesByType("navigation")[0];
      return {
        resources: [nav, ...performance.getEntriesByType("resource")].map(one => ({ name: one === nav ? "document" : short(one.name), type: one.initiatorType, start: Math.round(one.startTime), firstByte: Math.round(one.responseStart), end: Math.round(one.responseEnd), sent: one.transferSize, priority: one.renderBlockingStatus })),
        long: window.__long,
      };
    });
    // What was on the way before the page was taken over: the document, its stylesheets and scripts, as sent; and of
    // those, what its first paint waited on (the document and its stylesheets).
    let bytes = 0, paintBytes = 0;
    for (const one of critical) {
      const size = (await one.sizes()).responseBodySize;
      bytes += size;
      if (one.resourceType() !== "script") paintBytes += size;
    }
    const requests = critical.length;
    await page.close();
    return { ...seen, bytes, paintBytes, requests, trace };
  };
  return { cookie, visit, newContext: () => browser.newContext({ ...PHONE, storageState }) };
}
