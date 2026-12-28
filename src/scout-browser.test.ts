/**
 * The scout's real browser (run 2356, review 828): the worker starts the pinned Playwright, installed in Toolroll's
 * helpers folder with its own Chrome for Testing, outside the agent fence under its launch contract (sandbox parity
 * C4), Chrome's own sandbox on, behind the scout's public-web-only proxy; a client inside the fence (as the scout is)
 * reaches it only by its loopback address, opens a public page and saves a screenshot in the image folder. The helper
 * is installed once into a test-only folder in the system temp folder and reused. Skipped, with the reason, where the
 * running Node has no npm beside it or the machine no web, or when this test itself runs inside a sandbox (Chrome's sandbox can't start there;
 * that is the failure the preflight reports).
 */
import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { run } from "./exec.js";
import { PLAYWRIGHT_MCP_CONFIG_PATH } from "./chrome-launch.js";
import { readReportImage, scoutBrowserLaunch, scoutProxyEnv } from "./scout.js";
import { startScoutProxy, type ScoutProxy } from "./scout-net.js";
import { installDenied, linuxFenceAvailable, macosFenceAvailable, NO_GRANTS, sandboxedSpawn } from "./agent-fence.js";
import { ownNpm, SCOUT_BROWSER_ENV, scoutBrowserHelper, scoutBrowserTool, startContractedBrowser, startScoutBrowser, type BrowserLaunch, type ScoutBrowserServer } from "./scout-browser.js";

describe("a browser that can't start", () => {
  let folder = "";
  beforeAll(() => { folder = realpathSync(mkdtempSync(join(tmpdir(), "toolroll-scout-nobrowser-"))); });
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  const tool = (source: string): BrowserLaunch => {
    const script = join(folder, `tool-${Math.random().toString(36).slice(2)}.cjs`);
    writeFileSync(script, source);
    return { command: process.execPath, args: [script] };
  };

  test("is said in one line, with the tool's own last word", async () => {
    const started = await startScoutBrowser(tool("process.stderr.write('Chromium distribution \\'chrome\\' is not found\\n'); process.exit(1);"), { env: process.env, folder });
    expect(started).toEqual({ ok: false, reason: "the browser tool stopped (exit 1): Chromium distribution 'chrome' is not found" });
  });

  test("is said with a last word that comes after it ended", async () => {
    const started = await startScoutBrowser(tool(`require("node:child_process").spawn("/bin/sh", ["-c", "sleep 0.6; echo 'No Chrome here' >&2"], { stdio: ["ignore", "ignore", "inherit"] }); process.exit(1);`), { env: process.env, folder });
    expect(started).toEqual({ ok: false, reason: "the browser tool stopped (exit 1): No Chrome here" });
  });

  test("that never answers is given up on within the time limit", async () => {
    const at = Date.now();
    const started = await startScoutBrowser(tool("setInterval(() => undefined, 1000);"), { env: process.env, folder, timeoutMs: 2_000 });
    expect(started).toEqual({ ok: false, reason: "the browser did not start within 2 seconds" });
    expect(Date.now() - at).toBeLessThan(10_000);
  });
});

test("the npm beside Toolroll's Node is found in an official build's layout and in Homebrew's keg, never elsewhere", () => {
  const prefix = (lib: string[] | null): string => {
    const at = realpathSync(mkdtempSync(join(tmpdir(), "toolroll-own-npm-")));
    if (lib !== null) { mkdirSync(join(at, ...lib, "node_modules", "npm", "bin"), { recursive: true }); writeFileSync(join(at, ...lib, "node_modules", "npm", "bin", "npm-cli.js"), ""); }
    return at;
  };
  const official = prefix(["lib"]), keg = prefix(["libexec", "lib"]), bare = prefix(null);
  expect(ownNpm(join(official, "bin", "node"))).toBe(join(official, "lib", "node_modules", "npm", "bin", "npm-cli.js"));
  expect(ownNpm(join(keg, "bin", "node"))).toBe(join(keg, "libexec", "lib", "node_modules", "npm", "bin", "npm-cli.js"));
  expect(ownNpm(join(bare, "bin", "node"))).toBeNull();
  for (const one of [official, keg, bare]) rmSync(one, { recursive: true, force: true });
});

const online = await lookup("example.com").then(() => true, () => false);
const why =
  ownNpm() === null ? "the Node running these tests has no npm beside it (the one the helper is installed with)"
  : !online ? "this machine can't reach the web"
  : process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec") && !macosFenceAvailable() ? "this test runs inside a sandbox, where Chrome's own sandbox can't start; run it from an unsandboxed shell"
  : null;
if (why !== null) console.warn(`The scout's real browser tests are skipped: ${why}.`);

/** For a failure only: this session, then the pinned Chrome started by itself, as the scout starts it and without one
 * part at a time (the product keeps one line). Which of them start says what this machine refuses it. */
async function launchLog(helpers: string, timeoutMs: number): Promise<string> {
  const { folder, browsers } = scoutBrowserHelper(helpers);
  const script = `
    const { chromium } = require(${JSON.stringify(join(folder, "node_modules", "playwright"))});
    const said = (file, ...args) => { const ran = require("node:child_process").spawnSync(file, args, { encoding: "utf8", timeout: 5000 }); return ((ran.stdout ?? "") + (ran.stderr ?? "")).trim(); };
    const start = async (name, options, lines) => {
      try { const one = await chromium.launch({ chromiumSandbox: true, timeout: 8000, ...options }); console.log(name + ": starts, " + one.version()); await one.close(); }
      catch (error) { console.log(name + ": " + String(error.message).split("\\n").filter(line => /\\[err\\]|did exit|Timeout/.test(line)).map(line => line.replace(/^[ -]+/, "").slice(0, 240)).filter((line, at, all) => all.lastIndexOf(line) === at).slice(-lines).join("\\n  ")); }
    };
    (async () => {
      console.log("macOS " + said("/usr/bin/sw_vers", "-productVersion") + ", " + said("/bin/launchctl", "managername") + " session, uid " + process.getuid());
      for (const name of ["DARWIN_USER_CACHE_DIR", "DARWIN_USER_TEMP_DIR"]) console.log(name + " " + said("/usr/bin/getconf", name));
      await start("no sandbox", { chromiumSandbox: false }, 3);
      await start("GPU in the browser's process", { args: ["--in-process-gpu"] }, 3);
      await start("network in the browser's process", { args: ["--enable-features=NetworkServiceInProcess2"] }, 3);
      await start("full Chrome", { channel: "chromium" }, 3);
      await start("as the scout starts it", { args: ["--enable-logging=stderr", "--v=1"] }, 25);
    })();`;
  const ran = await run(process.execPath, ["-e", script], { env: { PATH: "/usr/bin:/bin", HOME: homedir(), TMPDIR: tmpdir(), PLAYWRIGHT_BROWSERS_PATH: browsers }, envAllowlist: [], timeoutMs });
  return `${ran.stdout}\n${ran.stderr}`.trim().slice(0, 9_000);
}

describe.skipIf(why !== null)(`the scout's real browser${why === null ? "" : ` (skipped: ${why})`}`, () => {
  let root = "";
  let folder = "";
  let proxy: ScoutProxy;
  let server: ScoutBrowserServer | null = null;
  const refused: string[] = [], refusals: string[] = [];

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "toolroll-scout-browser-")));
    folder = mkdtempSync(join(root, "images-"));
    proxy = await startScoutProxy({ refused: (target, why) => { refused.push(target); refusals.push(`${target}: ${why}`); } });
  });
  afterAll(async () => {
    await server?.close();
    await proxy?.close();
    rmSync(root, { recursive: true, force: true });
  });

  test("starts outside the fence and passes its preflight through the proxy within a minute", async () => {
    const began = Date.now();
    // A test-only helpers folder, kept between runs (the pinned tool and its Chrome are a large download).
    const helpers = join(tmpdir(), `toolroll-test-scout-helpers-${process.getuid?.() ?? "user"}`);
    mkdirSync(helpers, { recursive: true, mode: 0o700 });
    chmodSync(helpers, 0o700);
    const launch = scoutBrowserLaunch(scoutBrowserTool(helpers), folder, proxy.url);
    if (launch === null) throw new Error("no browser launch");
    expect(launch.args).not.toContain("--no-sandbox");
    const env = { ...Object.fromEntries(SCOUT_BROWSER_ENV.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]])), ...scoutProxyEnv(proxy.url) };
    const contract = { helpers, proxy: proxy.url };
    // The first run installs the pinned helper (its own time limit), then the start is held to its minute.
    await startContractedBrowser({ command: "/bin/false", args: [] }, { env, folder, contract });
    const at = Date.now();
    const started = await startContractedBrowser(launch, { env, folder, contract });
    expect(started, started.ok ? "" : [started.reason, ...refusals, await launchLog(helpers, Math.max(1_000, began + 85_000 - Date.now()))].join("\n")).toMatchObject({ ok: true, server: { url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/) } });
    expect(Date.now() - at).toBeLessThan(65_000);
    server = started.ok ? started.server : null;
    // The preflight's own screenshot and notes are gone: the folder is the scout's.
    expect(readdirSync(folder)).toEqual([]);
  }, 90_000);

  test("a scout inside the fence opens a public page and saves its screenshot in the image folder", async () => {
    if (server === null) throw new Error("the browser did not start");
    const secret = mkdtempSync(join(root, "fenced-"));
    const databaseFile = join(root, "state", "orders.db");
    mkdirSync(join(root, "state"));
    writeFileSync(databaseFile, "private");
    const client = join(root, "client.mts");
    writeFileSync(client, `
      import { openSession } from ${JSON.stringify(resolve("src/scout-browser.ts"))};
      const session = openSession(process.argv[2], Date.now() + 90_000, "late");
      const steps = [await session.start()];
      for (const [tool, input] of [
        ["browser_navigate", { url: "https://example.com/" }],
        ["browser_take_screenshot", { filename: "home.png", type: "png" }],
        ["browser_take_screenshot", { filename: process.argv[3] + "/stolen.png", type: "png" }],
        ["browser_navigate", { url: "http://127.0.0.1:65000/" }],
        ["browser_navigate", { url: "file:///etc/hosts" }],
      ]) steps.push(await session.call(tool, input));
      await session.close();
      console.log(JSON.stringify(steps.map(step => step.ok ? "ok" : step.reason)));
    `);
    // The guard hides Toolroll's installed code and loaders. Give the test client its own copy.
    const bundled = join(root, "client.mjs");
    await build({ entryPoints: [client], bundle: true, platform: "node", format: "esm", outfile: bundled });
    copyFileSync(PLAYWRIGHT_MCP_CONFIG_PATH, join(root, "chrome-launch-config.json"));
    let { file, args, env: added } = { file: process.execPath, args: [bundled, server.url, secret], env: {} as Record<string, string> };
    if (macosFenceAvailable() || linuxFenceAvailable()) ({ file, args, env: added } = sandboxedSpawn(file, args, [secret], installDenied({ ...NO_GRANTS, guard: { databaseFile, hidden: [secret] } }, process.cwd(), homedir())));
    const env = { ...process.env, ...scoutProxyEnv(proxy.url, server.url), ...added };
    const output = await new Promise<string>((done, fail) => {
      const child = spawn(file, args, { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
      let text = "";
      let errors = "";
      child.stdout.on("data", chunk => { text += String(chunk); });
      child.stderr.on("data", chunk => { errors += String(chunk); });
      child.on("error", fail);
      child.on("exit", code => (code === 0 ? done(text) : fail(new Error(`the fenced client failed (${code}): ${errors}`))));
    });
    const steps = JSON.parse(output.trim().split("\n").at(-1)!) as string[];
    expect(steps.slice(0, 3)).toEqual(["ok", "ok", "ok"]);
    // Nowhere but the image folder (the fenced folder is outside the browser's roots).
    expect(steps[3]).toMatch(/outside allowed roots/);
    expect(readdirSync(secret)).toEqual([]);
    // The proxy still turns this machine away, and file: never opens.
    expect(refused).toContain("http://127.0.0.1:65000");
    expect(steps[5]).toMatch(/file/);
    expect(readReportImage(folder, "home.png")).toMatchObject({ ok: true, kind: "png" });
  }, 120_000);
});
