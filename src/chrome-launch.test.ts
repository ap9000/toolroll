import { approveStatic } from "../test/canvas-capture-fixture.js";
import { outsideTempDir } from "../test/short-temp.js";
import { chmodSync, existsSync, globSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { CanvasCaptureManager } from "./canvas-capture.js";
import { CHROME_NO_KEYCHAIN_ARGS, PLAYWRIGHT_MCP_CONFIG_PATH, chromeLaunchArgs, playwrightMcpEnv } from "./chrome-launch.js";
import { catalogTool } from "./project-tools.js";
import { scoutBrowserTool } from "./scout-browser.js";
import { scoutBrowserLaunch } from "./scout.js";
import { CHROME_NO_KEYCHAIN_ARGS as SCRIPT_NO_KEYCHAIN_ARGS, chromiumLaunchOptions } from "../scripts/chrome-launch.mjs";

// Model the account home without looking at the machine's login folders.
vi.mock("node:os", async importOriginal => {
  const os = await importOriginal<typeof import("node:os")>();
  return { ...os, userInfo: () => ({ ...os.userInfo(), homedir: os.homedir() }) };
});

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("shared Chromium launch flags", () => {
  test("ephemeral chromeLaunchArgs includes both flags without duplicates; persistent omits and strips both", () => {
    expect(CHROME_NO_KEYCHAIN_ARGS).toEqual(["--use-mock-keychain", "--password-store=basic"]);
    expect(SCRIPT_NO_KEYCHAIN_ARGS).toEqual(CHROME_NO_KEYCHAIN_ARGS);

    expect(chromeLaunchArgs(["--headless=new", "about:blank"], { ephemeral: true })).toEqual([
      "--use-mock-keychain",
      "--password-store=basic",
      "--headless=new",
      "about:blank",
    ]);
    expect(chromeLaunchArgs(["--use-mock-keychain", "--headless=new"], { ephemeral: true })).toEqual([
      "--password-store=basic",
      "--use-mock-keychain",
      "--headless=new",
    ]);

    vi.stubEnv("VITEST", undefined);
    const persistent = chromeLaunchArgs(["--headless=new", "--user-data-dir=/tmp/profile", "about:blank"], { ephemeral: false });
    expect(persistent).toEqual(["--headless=new", "--user-data-dir=/tmp/profile", "about:blank"]);
    expect(persistent).not.toContain("--use-mock-keychain");
    expect(persistent).not.toContain("--password-store=basic");

    expect(chromeLaunchArgs(["--use-mock-keychain", "--password-store=basic", "--headless=new"], { ephemeral: false })).toEqual([
      "--headless=new",
    ]);
  });

  test("chromiumLaunchOptions requires explicit mode and preserves login keychains", () => {
    expect(chromiumLaunchOptions({}, { ephemeral: true })).toEqual({
      args: ["--use-mock-keychain", "--password-store=basic"],
    });
    expect(chromiumLaunchOptions({ headless: true, args: ["--host-resolver-rules=MAP studio.lan 127.0.0.1"] }, { ephemeral: true })).toEqual({
      headless: true,
      args: ["--use-mock-keychain", "--password-store=basic", "--host-resolver-rules=MAP studio.lan 127.0.0.1"],
    });
    expect(chromiumLaunchOptions({ args: ["--password-store=basic", "--disable-gpu"] }, { ephemeral: true })).toEqual({
      args: ["--use-mock-keychain", "--password-store=basic", "--disable-gpu"],
    });

    vi.stubEnv("VITEST", undefined);
    expect(chromiumLaunchOptions({ headless: true }, { ephemeral: false })).toEqual({ headless: true });
    expect(chromiumLaunchOptions({ headless: true, args: ["--use-mock-keychain", "--password-store=basic", "--disable-gpu"] }, { ephemeral: false })).toEqual({
      headless: true,
      args: ["--disable-gpu"],
    });

    expect(() => chromiumLaunchOptions({}, {} as { ephemeral: boolean })).toThrow(TypeError);
  });

  test("every Toolroll Chrome launch goes through the keychain policy", () => {
    // Inspect source only. In particular never import a journey, which starts its browser at module load.
    const files = globSync(["src/**/*.{ts,tsx,js,mjs,cjs}", "scripts/**/*.{ts,js,mjs,cjs,sh}"]);
    const raw: string[] = [];
    const playwright: string[] = [];
    for (const file of files) {
      if (file.includes(".test.") || file.endsWith(".d.ts")) continue;
      const source = readFileSync(file, "utf8").replace(/^\s*(?:\/\/|\*).*$/gm, "");
      for (const call of source.matchAll(/(?:chromium|browserType\(\))\s*\.\s*launch(?:PersistentContext)?\s*\(\s*/g)) {
        playwright.push(file);
        const options = source.slice(call.index + call[0].length).split(";", 1)[0]!;
        if (file === "scripts/fixtures/pilot-scenarios.mjs") expect(options).toContain("JSON.stringify(CHROME_NO_KEYCHAIN_ARGS)");
        else expect(options, file).toMatch(/^chromiumLaunchOptions\([\s\S]*ephemeral:\s*true/);
      }
      for (const call of source.matchAll(/\b(?:spawn|execFile)(?:Sync)?\s*\(\s*(?:browser\w*|chrome\w*|chromium\w*|["'`][^"'\n`]*(?:chrome|chromium)["'`])\s*,\s*/gi)) {
        raw.push(file);
        expect(source.slice(call.index + call[0].length), file).toMatch(/^args\s*,/);
        expect(source.slice(0, call.index), file).toMatch(/const args = chromeLaunchArgs\([\s\S]*?\], \{ ephemeral: (?:true|false, home) \}\);\s*(?:await new Promise[^\n]*\n\s*)?const child = $/);
      }
    }
    expect(raw.sort()).toEqual(["src/browser-control.ts", "src/canvas-browser.ts", "src/canvas-capture.ts"]);
    expect(playwright).toContain("scripts/fixtures/pilot-scenarios.mjs");
    expect(playwright.filter(file => file === "scripts/speed-budget.mjs")).toHaveLength(2);
  });

  test("shared Playwright MCP config file carries both launch flags", () => {
    const parsed = JSON.parse(readFileSync(PLAYWRIGHT_MCP_CONFIG_PATH, "utf8")) as {
      browser?: { launchOptions?: { args?: string[] } };
    };
    expect(parsed.browser?.launchOptions?.args).toEqual(CHROME_NO_KEYCHAIN_ARGS);
  });

  test("MCP browser launchers use shared flags for isolated profiles and honor explicit config", () => {
    const devTools = catalogTool("chrome-devtools");
    expect(devTools?.args).toEqual(expect.arrayContaining([
      "--isolated",
      "--chrome-arg=--use-mock-keychain",
      "--chrome-arg=--password-store=basic",
    ]));

    const scout = scoutBrowserLaunch(scoutBrowserTool("/tmp/helpers"), "/tmp/images", "http://127.0.0.1:41999");
    expect(scout?.args).toEqual(expect.arrayContaining(["--isolated", "--config", PLAYWRIGHT_MCP_CONFIG_PATH]));

    const playwright = catalogTool("playwright")!;
    expect(playwright.args).toContain("--isolated");
    expect(playwrightMcpEnv(playwright)).toEqual({ PLAYWRIGHT_MCP_CONFIG: PLAYWRIGHT_MCP_CONFIG_PATH });

    vi.stubEnv("VITEST", undefined);
    // Non-isolated or explicit --user-data-dir Playwright MCP launches are persistent: keep normal OS keychain.
    expect(playwrightMcpEnv({ command: "npx", args: ["-y", "@playwright/mcp@0.0.82", "--headless"] })).toEqual({});
    expect(playwrightMcpEnv({ command: "npx", args: ["-y", "@playwright/mcp@0.0.82", "--isolated", "--user-data-dir", "/tmp/persist"] })).toEqual({});
    expect(playwrightMcpEnv({ command: "npx", args: ["-y", "@playwright/mcp@0.0.82", "--isolated", "--user-data-dir=/tmp/persist"] })).toEqual({});
    expect(playwrightMcpEnv(playwright, { PLAYWRIGHT_MCP_USER_DATA_DIR: "/tmp/persist" })).toEqual({});

    expect(playwrightMcpEnv({ command: "npx", args: ["-y", "@playwright/mcp@0.0.82", "--isolated", "--config", "/custom.json"] })).toEqual({});
    expect(playwrightMcpEnv(playwright, { PLAYWRIGHT_MCP_CONFIG: "/custom.json" })).toEqual({});
    expect(playwrightMcpEnv(catalogTool("sentry")!)).toEqual({});
  });

  test("ephemeral canvas capture launches Chrome with both flags and a disposable user-data-dir", async () => {
    const root = outsideTempDir("toolroll-chrome-canvas-");
    dirs.push(root);
    const repo = join(root, "repo");
    const fakeHome = join(root, "home");
    const argsLog = join(root, "args.jsonl");
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, ".youi", "screens"), { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
    writeFileSync(join(repo, "src", "serve.ts"), "// stub\n");
    writeFileSync(join(repo, ".youi", "screens", "screens.json"), JSON.stringify({ screens: [{ route: "/", path: "/" }] }));

    approveStatic(fakeHome, repo);
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const fakeBrowser = join(root, "fake-chrome.cjs");
    writeFileSync(
      fakeBrowser,
      `#!${process.execPath}\n` +
        `const fs = require("node:fs");\n` +
        `fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n` +
        `const shot = process.argv.find(a => a.startsWith("--screenshot="));\n` +
        `if (shot) fs.writeFileSync(shot.slice("--screenshot=".length), Buffer.from(${JSON.stringify(pngBase64)}, "base64"));\n`,
    );
    chmodSync(fakeBrowser, 0o755);

    let settleDone!: () => void;
    let settleFail!: (err: Error) => void;
    const done = new Promise<void>((resolve, reject) => {
      settleDone = resolve;
      settleFail = reject;
    });
    const manager = new CanvasCaptureManager({
      home: () => fakeHome,
      browser: () => fakeBrowser,
      onUpdated: () => {
        const st = manager.status("proj-1", repo);
        if (st.state === "done") settleDone();
        else if (st.state === "failed") settleFail(new Error(st.error ?? "capture failed"));
      },
    });
    manager.start({ projectId: "proj-1", repo, target: "web" });
    await done;

    const launches = readFileSync(argsLog, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
    expect(launches).toHaveLength(2);
    expect(launches[0]).toContain("--window-size=1440,900");
    expect(launches[1]).toContain("--window-size=390,844");
    for (const args of launches) {
      expect(args).toContain("--use-mock-keychain");
      expect(args).toContain("--password-store=basic");
      const profileArg = args.find(arg => arg.startsWith("--user-data-dir="));
      expect(profileArg).toBeDefined();
      const profileDir = profileArg!.slice("--user-data-dir=".length);
      expect(args.at(-1)).toBe(new URL("file://" + join(profileDir, "preview.html")).href);
      expect(args).not.toContain("--no-sandbox");
      expect(args).toContain("--proxy-bypass-list=<-loopback>");
      expect(args).toContain("--host-resolver-rules=MAP * ~NOTFOUND");
      expect(args).toContain("--proxy-server=http://offline.invalid:80");
      expect(args.some(arg => arg.includes(repo))).toBe(false);
      expect(profileDir.startsWith(tmpdir())).toBe(true);
      expect(profileDir).toContain("/so-cmd-");
      expect(existsSync(profileDir)).toBe(false);
    }
  });
});

test("the live browser intercepts before navigation, blocks other origins and serves a burst of same-origin assets", async () => {
  const { renderLive } = await import("./canvas-browser.js");
  const root = outsideTempDir("toolroll-chrome-pipe-");
  dirs.push(root);
  const fake = join(root, "chrome.cjs");
  const log = join(root, "commands");
  writeFileSync(fake, `#!${process.execPath}
    const fs = require("node:fs");
    const input = new (require("node:net").Socket)({ fd: 3, readable: true, writable: false });
    const reply = data => fs.writeSync(4, JSON.stringify({ sessionId: "canvas", ...data }) + "\\0");
    const origin = "http://127.0.0.1:5173";
    let pending = "", count = 0;
    input.on("data", chunk => {
      const messages = (pending + chunk).split("\\0");
      pending = messages.pop();
      for (const line of messages) {
        const { id, method, params } = JSON.parse(line);
        fs.appendFileSync(${JSON.stringify(log)}, method + " " + (params.requestId || "") + "\\n");
        const result = {
          "Target.createTarget": { targetId: "t" }, "Target.attachToTarget": { sessionId: "canvas" },
          "Page.navigate": { loaderId: "work" }, "Page.getFrameTree": { frameTree: { frame: { url: origin + "/" } } },
          "Page.captureScreenshot": { data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" },
        }[method];
        reply({ id, result });
        if (method === "Page.navigate") {
          const urls = [params.url, "http://127.0.0.1:4180/", ...Array.from({length: 40}, (_, i) => origin + "/" + i)];
          urls.forEach((url, i) => reply({ method: "Fetch.requestPaused", params: {
            requestId: String(i), resourceType: i ? "Script" : "Document", request: { url, method: "GET" },
          } }));
        }
        if (params.requestId && ++count === 42) reply({ method: "Page.lifecycleEvent", params: { name: "networkIdle", loaderId: "work" } });
      }
    });
  `, { mode: 0o700 });
  const paths: string[] = [];
  const bytes = await renderLive(fake, 5173, "/", "390,844", async path => {
    paths.push(path);
    return { status: 200, headers: {}, body: Buffer.from("app") };
  }, new AbortController().signal);
  expect(bytes.subarray(1, 4).toString()).toBe("PNG");
  const commands = readFileSync(log, "utf8").trim().split("\n");
  expect(commands.indexOf("Fetch.enable ")).toBeGreaterThan(-1);
  expect(commands.indexOf("Fetch.enable ")).toBeLessThan(commands.indexOf("Page.navigate "));
  expect(commands.filter(command => command.startsWith("Fetch.failRequest"))).toEqual(["Fetch.failRequest 1"]);
  expect(commands.join(" ")).not.toContain("Fetch.continue");
  expect(paths).toHaveLength(41);
});
