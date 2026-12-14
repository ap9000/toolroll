/**
 * Web screens for `npm run screens`: a throwaway `toolroll demo` from this checkout on a free port (scripted chat, sample
 * projects, nothing calls a model), signed in headless, each page at desktop and phone width in light and dark. The demo
 * is stopped and its sandbox removed afterwards.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { chromiumLaunchOptions } from "../chrome-launch.mjs";
import { loadPlaywright } from "../e2e-kit.mjs";

const WEB_PAGES = [
  { id: "home", label: "Home", path: "/" },
  { id: "chat", label: "Chat", path: "/chat" },
  { id: "roadmap", label: "Roadmap", path: "/roadmap" },
  { id: "settings", label: "Settings", path: "/settings" },
  { id: "settings-alerts", label: "Settings · Notifications", path: "/settings/alerts" },
  { id: "task", label: "Task", path: "/t/guard-payout-limiter" },
  { id: "flow", label: "Workflow", path: "/flows/3?card=6" },
];
const SIZES = [{ id: "desktop", width: 1280, height: 820 }, { id: "phone", width: 390, height: 844 }];

const freePort = () => new Promise((resolve, reject) => {
  const server = createServer();
  server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); });
  server.on("error", reject);
});

/** Starts the demo; resolves with its URL, login and sandbox once it prints them. */
function startDemo(root, port) {
  const child = spawn("npx", ["tsx", "src/cli.ts", "demo", "--port", String(port)], { cwd: root, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let said = "";
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`The demo didn't start in 120 s:\n${said.slice(-2000)}`)), 120_000);
    const read = chunk => {
      said += chunk;
      const login = said.match(/login\s+(\S+) \/ (\S+)/), sandbox = said.match(/sandbox\s+(\S+)/);
      if (login && sandbox) { clearTimeout(timer); resolve({ user: login[1], pass: login[2], sandbox: sandbox[1] }); }
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("exit", code => { clearTimeout(timer); reject(new Error(`The demo exited (${code}):\n${said.slice(-2000)}`)); });
  });
  return { child, ready };
}

async function stopDemo(child, sandbox) {
  if (child.exitCode === null) {
    try { process.kill(-child.pid, "SIGINT"); } catch { /* already gone */ }
    await new Promise(done => { const timer = setTimeout(done, 10_000); child.once("exit", () => { clearTimeout(timer); done(); }); });
    if (child.exitCode === null) try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ }
  }
  // The demo removes its own sandbox on Ctrl-C; only its own temp folder is ever removed here.
  if (sandbox && /\/toolroll-demo-[A-Za-z0-9]+$/.test(sandbox) && existsSync(sandbox)) rmSync(sandbox, { recursive: true, force: true });
}

export async function webScreens({ root, out, log = () => {} }) {
  const dir = join(out, "web");
  mkdirSync(dir, { recursive: true });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  log(`web: starting the demo on ${port}`);
  const { child, ready } = startDemo(root, port);
  let started = null;
  const shots = [];
  const pw = await loadPlaywright();
  const browser = await pw.chromium.launch(chromiumLaunchOptions({}, { ephemeral: true }));
  try {
    started = await ready;
    for (const size of SIZES) for (const mode of ["light", "dark"]) {
      const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, colorScheme: mode, deviceScaleFactor: 2 });
      const page = await context.newPage();
      for (let tries = 0; ; tries++) {
        try { await page.goto(`${base}/login`, { waitUntil: "load" }); break; } catch (error) { if (tries > 20) throw error; await page.waitForTimeout(1000); }
      }
      await page.fill("#login-name", started.user);
      await page.fill("#login-password", started.pass);
      await page.click("form.k-form button");
      await page.waitForURL(url => !url.pathname.startsWith("/login"), { timeout: 30_000 });
      for (const one of WEB_PAGES) {
        await page.goto(base + one.path, { waitUntil: "load" });
        await page.waitForTimeout(1200);
        const file = join(dir, `${one.id}-${size.id}-${mode}.png`);
        await page.screenshot({ path: file });
        shots.push({ platform: "web", screen: `${one.id}-${size.id}`, label: `${one.label} · ${size.id}`, mode, file });
        log(`web: ${one.id} ${size.id} ${mode}`);
      }
      await context.close();
    }
  } finally {
    await browser.close();
    await stopDemo(child, started?.sandbox);
  }
  return shots;
}
