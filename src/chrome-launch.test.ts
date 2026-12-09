import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { CHROME_NO_KEYCHAIN_ARGS, PLAYWRIGHT_MCP_CONFIG_PATH, chromeLaunchArgs, playwrightMcpEnv } from "./chrome-launch.js";
import { catalogTool } from "./project-tools.js";
import { scoutBrowserTool } from "./scout-browser.js";
import { CHROME_NO_KEYCHAIN_ARGS as SCRIPT_NO_KEYCHAIN_ARGS, chromiumLaunchOptions } from "../scripts/chrome-launch.mjs";

describe("shared Chromium launch flags", () => {
  test("include --use-mock-keychain and --password-store=basic in both runtime and script helpers", () => {
    expect(CHROME_NO_KEYCHAIN_ARGS).toEqual(["--use-mock-keychain", "--password-store=basic"]);
    expect(SCRIPT_NO_KEYCHAIN_ARGS).toEqual(CHROME_NO_KEYCHAIN_ARGS);
    expect(chromeLaunchArgs(["--headless=new", "about:blank"])).toEqual([
      "--use-mock-keychain",
      "--password-store=basic",
      "--headless=new",
      "about:blank",
    ]);
    expect(chromeLaunchArgs(["--use-mock-keychain", "--headless=new"])).toEqual([
      "--password-store=basic",
      "--use-mock-keychain",
      "--headless=new",
    ]);
  });

  test("chromiumLaunchOptions merges flags with existing Playwright launch options without duplicates", () => {
    expect(chromiumLaunchOptions()).toEqual({ args: ["--use-mock-keychain", "--password-store=basic"] });
    expect(chromiumLaunchOptions({ headless: true, args: ["--host-resolver-rules=MAP studio.lan 127.0.0.1"] })).toEqual({
      headless: true,
      args: ["--use-mock-keychain", "--password-store=basic", "--host-resolver-rules=MAP studio.lan 127.0.0.1"],
    });
    expect(chromiumLaunchOptions({ args: ["--password-store=basic", "--disable-gpu"] })).toEqual({
      args: ["--use-mock-keychain", "--password-store=basic", "--disable-gpu"],
    });
  });

  test("shared Playwright MCP config file carries both launch flags", () => {
    const parsed = JSON.parse(readFileSync(PLAYWRIGHT_MCP_CONFIG_PATH, "utf8")) as {
      browser?: { launchOptions?: { args?: string[] } };
    };
    expect(parsed.browser?.launchOptions?.args).toEqual(CHROME_NO_KEYCHAIN_ARGS);
  });

  test("MCP browser launchers wire the shared flags and config", () => {
    const devTools = catalogTool("chrome-devtools");
    expect(devTools?.args).toEqual(expect.arrayContaining([
      "--chrome-arg=--use-mock-keychain",
      "--chrome-arg=--password-store=basic",
    ]));

    const scout = scoutBrowserTool("/tmp/helpers");
    expect(scout.args).toEqual(expect.arrayContaining(["--config", PLAYWRIGHT_MCP_CONFIG_PATH]));

    const playwright = catalogTool("playwright")!;
    expect(playwrightMcpEnv(playwright)).toEqual({ PLAYWRIGHT_MCP_CONFIG: PLAYWRIGHT_MCP_CONFIG_PATH });
    expect(playwrightMcpEnv({ command: "npx", args: ["-y", "@playwright/mcp@0.0.82", "--config", "/custom.json"] })).toEqual({});
    expect(playwrightMcpEnv(playwright, { PLAYWRIGHT_MCP_CONFIG: "/custom.json" })).toEqual({});
    expect(playwrightMcpEnv(catalogTool("sentry")!)).toEqual({});
  });
});
