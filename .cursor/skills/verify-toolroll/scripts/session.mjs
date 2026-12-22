#!/usr/bin/env node
// verify-toolroll session helper: launch, doctor, drive, cleanup.
//   node .cursor/skills/verify-toolroll/scripts/session.mjs launch [--repo <checkout>] [--name <label>] [--shots <dir>]
//   node .cursor/skills/verify-toolroll/scripts/session.mjs doctor  --state <state.json>
//   node .cursor/skills/verify-toolroll/scripts/session.mjs drive   --state <state.json> [--feature <id|all>] [--label <prefix>]
//   node .cursor/skills/verify-toolroll/scripts/session.mjs cleanup --state <state.json>
// Every instance gets its own temp root (HOME, bin, project) and a free port, so runs can go side by side.
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, openSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { installScriptedClaude } from "./scripted-claude.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const command = args[0];
const option = (name, fallback = null) => { const at = args.indexOf(name); return at >= 0 && args[at + 1] !== undefined ? args[at + 1] : fallback; };
const shellWord = text => "'" + String(text).replace(/'/g, "'\\''") + "'";
const sleep = ms => new Promise(done => setTimeout(done, ms));
const log = (...parts) => console.log(...parts);
const DEFAULT_SHOTS = "/workspace/toolroll-garden/ui-shots";
const VIEWPORTS = { desktop: { width: 1280, height: 800 }, phone: { width: 390, height: 844 } };

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

function readState() {
  const path = option("--state");
  if (path === null || !existsSync(path)) throw new Error("pass --state <state.json> printed by launch");
  return { path, ...JSON.parse(readFileSync(path, "utf8")) };
}

async function loadPlaywright(repo) {
  const candidates = [option("--playwright"), process.env.VERIFY_PLAYWRIGHT].filter(Boolean);
  try {
    const kit = await import(pathToFileURL(join(repo, "scripts/e2e-kit.mjs")).href);
    return await kit.loadPlaywright();
  } catch (error) {
    for (const one of [...candidates, "/workspace/toolroll-garden/pw/node_modules/playwright/index.mjs"]) {
      const loaded = await import(pathToFileURL(resolve(one)).href).catch(() => null);
      if (loaded?.chromium) return loaded;
    }
    throw new Error("No Playwright found: run 'npx playwright install chromium' or pass --playwright <path to playwright/index.mjs> (" + error.message + ")");
  }
}


async function launch() {
  const repo = realpathSync(resolve(option("--repo", process.cwd())));
  const name = option("--name", "verify");
  const shots = resolve(option("--shots", DEFAULT_SHOTS));
  const { makeTempRoot } = await import(pathToFileURL(join(repo, "scripts/suite-lifecycle.mjs")).href);
  const { isolatedEnvironment } = await import(pathToFileURL(join(repo, "scripts/isolated-env.mjs")).href);
  const { freePort, signInOpenerStandIn } = await import(pathToFileURL(join(repo, "scripts/e2e-kit.mjs")).href);
  if (!existsSync(join(repo, "dist/bin.js")) || !existsSync(join(repo, "dist/engine")) || args.includes("--build")) {
    log("building dist/ ...");
    execFileSync("npm", ["run", "build"], { cwd: repo, stdio: "inherit" });
  }
  // keep: true, because this process exits while the server keeps running; cleanup removes the root.
  const root = realpathSync(makeTempRoot("tr-verify-", { keep: true, parent: "/tmp" }));
  const home = join(root, "home"), shop = join(root, "shop"), bin = join(root, "bin"), opened = join(root, "opened.html"), uplog = join(root, "terminal.log");
  for (const one of [home, shop, bin]) mkdirSync(one, { recursive: true });
  const computer = isolatedEnvironment({ root });
  signInOpenerStandIn(bin, opened);
  writeFileSync(join(bin, "open-browser"), "#!/bin/sh\nexit 0\n"); chmodSync(join(bin, "open-browser"), 0o755);
  // A laptop console is protected loopback only when no tailnet names exist: answer "Tailscale isn't running".
  writeFileSync(join(bin, "tailscale"), "#!/bin/sh\necho '{\"BackendState\":\"Stopped\"}'\n"); chmodSync(join(bin, "tailscale"), 0o755);
  installScriptedClaude({ bin });
  writeFileSync(join(shop, "package.json"), JSON.stringify({ name: "shop", version: "1.0.0", type: "module", scripts: { test: "node --test" } }, null, 2) + "\n");
  mkdirSync(join(shop, "src"));
  writeFileSync(join(shop, "src/math.js"), "export const add = (a, b) => a + b;\n");
  writeFileSync(join(shop, "README.md"), "# Shop\n\nA tiny shop library.\n");
  const git = (...a) => execFileSync("git", ["-C", shop, ...a], { stdio: "ignore" });
  git("init", "-q", "-b", "main"); git("add", ".");
  git("-c", "user.name=Sam Rivera", "-c", "user.email=sam@example.invalid", "commit", "-qm", "First version");
  const env = { ...computer.env, LANG: "en_US.UTF-8", TERM: "xterm-256color", TOOLROLL_BROWSER_COMMAND: join(bin, "open-browser"), TOOLROLL_NO_PLAN_PROBE: "1" };
  const port = await freePort();
  const base = "http://127.0.0.1:" + port;
  const up = [process.execPath, join(repo, "dist/bin.js"), "up", "--laptop", "--port", String(port), "--for", String(45 * 60_000)].map(shellWord).join(" ");
  // setsid puts the server in its own session so it outlives this command (a plain detached child spawned by node is
  // reaped when the launching shell ends on this box). Its pid leads the process group cleanup stops.
  const logFd = openSync(uplog, "a");
  const child = spawn("setsid", ["script", "-qec", "exec " + up, "/dev/null"], { cwd: home, env, detached: true, stdio: ["ignore", logFd, logFd] });
  child.unref();
  // setsid forks when its caller leads a process group, so its own pid is not the server's: find the \`script\`
  // process serving this port (unique to this run) and record that, which leads the server's process group.
  let pid = null;
  for (let i = 0; i < 40 && pid === null; i++) {
    await sleep(250);
    const found = execFileSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" }).split("\n")
      .find(line => line.includes("script -qec") && line.includes("'--port' '" + port + "'"));
    if (found) pid = Number(found.trim().split(/\s+/)[0]);
  }
  if (pid === null) throw new Error("toolroll up did not start; see " + uplog);
  mkdirSync(shots, { recursive: true });
  const state = { name, repo, root, home, shop, bin, opened, uplog, port, base, pid, shots, startedAt: new Date().toISOString() };
  const statePath = join(root, "verify-state.json");
  writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
  log("STATE=" + statePath);
  log("BASE=" + base);
  log("ROOT=" + root);
  log("SHOTS=" + shots);
}

async function doctor() {
  const s = readState();
  const problems = [];
  if (!alive(s.pid)) problems.push("server process " + s.pid + " is gone; see " + s.uplog);
  if (!existsSync(join(s.repo, "dist/bin.js"))) problems.push("dist/bin.js missing in " + s.repo);
  let status = null;
  try { const res = await fetch(s.base + "/login", { redirect: "manual" }); status = res.status; } catch (error) { problems.push("console not answering at " + s.base + ": " + error.message); }
  let listeners = "";
  try { listeners = execFileSync("sh", ["-c", "ss -ltnp 2>/dev/null | grep ':" + s.port + " ' || true"], { encoding: "utf8" }).trim(); } catch {}
  const version = (() => { try { return JSON.parse(readFileSync(join(s.repo, "package.json"), "utf8")).version; } catch { return "?"; } })();
  const head = (() => { try { return execFileSync("git", ["-C", s.repo, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim(); } catch { return "?"; } })();
  log(JSON.stringify({ base: s.base, loginStatus: status, portListeners: listeners, version, head, home: s.home, scriptedClaude: existsSync(join(s.bin, "claude")), problems }, null, 2));
  if (problems.length > 0 || status === null) { log("doctor: NOT READY"); process.exit(1); }
  log("doctor: ready");
}

// Signs in through the one-time link 'up' handed the opener stand-in, finishes the laptop welcome
// (Claude signed in, sample project), and returns a signed-in page.
async function signIn(browser, s, viewport) {
  const { signInLinkFrom } = await import(pathToFileURL(join(s.repo, "scripts/e2e-kit.mjs")).href);
  let link = null;
  for (let i = 0; i < 240 && link === null; i++) { try { link = signInLinkFrom(s.opened); } catch (error) { throw error; } if (link === null) await sleep(500); }
  if (link === null) throw new Error("up did not hand over a sign-in page: " + (existsSync(s.uplog) ? readFileSync(s.uplog, "utf8").slice(-800) : "no log"));
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  page.on("pageerror", error => log("pageerror", String(error).slice(0, 200)));
  await page.goto(link, { waitUntil: "domcontentloaded", timeout: 120_000 });
  if (!s.onboarded) {
    await page.goto(s.base + "/welcome");
    await page.locator("[data-welcome]").waitFor({ timeout: 180_000 });
    const signed = async () => (await page.locator('[data-agent="claude"][data-state="signed-in"]').count()) === 1;
    for (let i = 0; i < 60 && !(await signed()); i++) {
      const csrf = await page.locator('input[name="csrf"]').first().getAttribute("value").catch(() => null);
      if (csrf) await page.request.post(s.base + "/engine/agents/check", { form: { csrf }, headers: { accept: "application/json", origin: s.base }, maxRedirects: 0 }).catch(() => null);
      await sleep(1000); await page.reload();
    }
    if (!(await signed())) throw new Error("scripted Claude never showed as signed in on /welcome");
    const use = page.locator('[data-agent="claude"] button', { hasText: "Use this one" });
    if (await use.count() > 0) await Promise.all([page.waitForNavigation(), use.click()]);
    const sample = page.locator('form[action="/welcome/sample"] button');
    if (await sample.count() > 0) { await Promise.all([page.waitForNavigation(), sample.click()]); await sleep(3000); }
    const state = JSON.parse(readFileSync(s.path, "utf8")); state.onboarded = true; writeFileSync(s.path, JSON.stringify(state, null, 2) + "\n");
  }
  return page;
}

const overflow = page => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

async function shoot(page, s, label, feature, results) {
  for (const [device, viewport] of Object.entries(VIEWPORTS)) {
    await page.setViewportSize(viewport);
    await sleep(800);
    const file = join(s.shots, label + "-" + feature + "-" + device + ".png");
    await page.screenshot({ path: file });
    const over = await overflow(page);
    results.push({ feature, device, file, horizontalOverflowPx: over });
    if (device === "phone" && over > 0) results.failures.push(feature + " overflows horizontally on phone by " + over + "px");
  }
  await page.setViewportSize(VIEWPORTS.desktop);
}

async function openDirectChat(page, s) {
  await page.goto(s.base + "/direct-chats");
  const existing = page.locator('a[href^="/direct-chats/"]').filter({ hasNot: page.locator("[data-direct-chat-new-composer]") });
  await page.locator("#dc-new-prompt").waitFor({ timeout: 120_000 });
  for (let i = 0; i < 100 && !(await page.locator("[data-direct-chat-new-composer] button[type=submit]").isEnabled()); i++) await sleep(300);
  await page.fill("#dc-new-prompt", "Audit the discount math");
  await Promise.all([page.waitForURL(/\/direct-chats\/[0-9a-f]{32}$/, { timeout: 120_000 }), page.locator("[data-direct-chat-new-composer] button[type=submit]").click()]);
  await page.locator("[data-turn]").first().locator("h2", { hasText: "Discount check" }).waitFor({ timeout: 180_000 });
  void existing;
  return page.url();
}

const FEATURES = {
  home: async (page, s) => { await page.goto(s.base + "/"); await page.waitForLoadState("networkidle").catch(() => {}); },
  "direct-chat": async (page, s) => { await openDirectChat(page, s); },
  chat: async (page, s) => { await page.goto(s.base + "/chat"); await page.waitForLoadState("networkidle").catch(() => {}); },
  roadmap: async (page, s) => { await page.goto(s.base + "/roadmap"); await page.waitForLoadState("networkidle").catch(() => {}); },
  settings: async (page, s) => { await page.goto(s.base + "/settings"); await page.waitForLoadState("networkidle").catch(() => {}); },
};

async function drive() {
  const s = readState();
  const label = option("--label", s.name);
  const want = option("--feature", "all");
  const ids = want === "all" ? Object.keys(FEATURES) : want.split(",");
  for (const id of ids) if (!(id in FEATURES)) throw new Error("unknown feature " + id + "; known: " + Object.keys(FEATURES).join(", "));
  mkdirSync(s.shots, { recursive: true });
  const pw = await loadPlaywright(s.repo);
  const { chromiumLaunchOptions } = await import(pathToFileURL(join(s.repo, "scripts/chrome-launch.mjs")).href);
  const browser = await pw.chromium.launch(chromiumLaunchOptions({}, { ephemeral: true }));
  const results = []; results.failures = [];
  try {
    const page = await signIn(browser, s, VIEWPORTS.desktop);
    for (const id of ids) {
      try { await FEATURES[id](page, s); await shoot(page, s, label, id, results); }
      catch (error) { results.failures.push(id + ": " + String(error.message ?? error).split("\n")[0]); }
    }
  } finally { await browser.close(); }
  const report = join(s.shots, label + "-report.json");
  writeFileSync(report, JSON.stringify({ base: s.base, results, failures: results.failures }, null, 2) + "\n");
  for (const one of results) log(one.device.padEnd(7), one.feature.padEnd(12), "overflow=" + one.horizontalOverflowPx + "px", one.file);
  log("report: " + report);
  if (results.failures.length > 0) { for (const f of results.failures) log("FAIL " + f); process.exit(1); }
  log("drive: ok");
}

async function cleanup() {
  const s = readState();
  // Stop only the process group this launch started (its pid is recorded in the state file), never by process name.
  try { process.kill(-s.pid, "SIGTERM"); } catch { try { process.kill(s.pid, "SIGTERM"); } catch {} }
  for (let i = 0; i < 20 && alive(s.pid); i++) await sleep(250);
  try { process.kill(-s.pid, "SIGKILL"); } catch {}
  await sleep(500);
  // Only this session's own root, which launch made under /tmp with the tr-verify- prefix.
  if (/^\/tmp\/tr-verify-/.test(s.root)) rmSync(s.root, { recursive: true, force: true });
  const left = existsSync(s.root);
  log("cleanup: server stopped; temp root " + (left ? "STILL PRESENT " : "removed ") + s.root + "; evidence kept in " + s.shots);
  if (left) process.exit(1);
}

const run = { launch, doctor, drive, cleanup }[command];
if (!run) { console.error("usage: session.mjs launch|doctor|drive|cleanup [--state <file>]"); process.exit(2); }
run().catch(error => { console.error(error?.stack ?? error); process.exit(1); });
