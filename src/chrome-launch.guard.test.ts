import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { afterEach, expect, test, vi } from "vitest";
import { BrowserControlManager } from "./browser-control.js";
import { chromeLaunchArgs, playwrightMcpEnv, PLAYWRIGHT_MCP_CONFIG_PATH } from "./chrome-launch.js";
import { chromiumLaunchOptions } from "../scripts/chrome-launch.mjs";

const login = vi.hoisted(() => vi.fn());
vi.mock("node:os", async importOriginal => ({ ...await importOriginal<typeof import("node:os")>(), userInfo: login }));
vi.mock("node:child_process", () => ({ spawn: vi.fn(() => { throw new Error("recorded launch"); }) }));
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    mkdirSync: vi.fn(), chmodSync: vi.fn(), readdirSync: vi.fn(() => []),
    readFileSync: vi.fn((path: string | URL) => {
      if (String(path).endsWith("chrome-launch-config.json")) return fs.readFileSync(path, "utf8");
      throw new Error("no saved origins");
    }),
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

const flags = ["--use-mock-keychain", "--password-store=basic"];
test.each([
  { reason: "different HOME", same: false, vitest: undefined, protect: false },
  { reason: "Vitest even with matching HOME", same: true, vitest: "true", protect: false },
  { reason: "login home outside tests", same: true, vitest: undefined, protect: true },
])("Chrome credential storage for $reason", async ({ same, vitest, protect }) => {
  vi.stubEnv("VITEST", vitest);
  login.mockReturnValue({ homedir: same ? homedir() : "/tmp/other-login" });
  const manager = new BrowserControlManager({ browserPath: () => "/stub/browser" });
  await expect(manager.openSession({ profile: "work" })).rejects.toThrow("recorded launch");
  expect(spawn).toHaveBeenCalledTimes(1);
  const [, args, options] = vi.mocked(spawn).mock.calls[0]!;
  expect(options?.env?.HOME).toBe(homedir());
  const persistent = { ephemeral: false };
  for (const actual of [args, chromeLaunchArgs([], persistent), chromiumLaunchOptions({ args: [] }, persistent).args]) {
    for (const flag of flags) expect(actual?.includes(flag)).toBe(!protect);
  }
  expect(playwrightMcpEnv({ command: "playwright-mcp", args: [] }, { HOME: homedir() }))
    .toEqual(protect ? {} : { PLAYWRIGHT_MCP_CONFIG: PLAYWRIGHT_MCP_CONFIG_PATH });
});

test("Playwright's child HOME takes precedence over the parent's login home", () => {
  vi.stubEnv("VITEST", undefined);
  login.mockReturnValue({ homedir: homedir() });
  const env = { HOME: "/tmp/isolated-browser" };
  expect(chromiumLaunchOptions({ env }, { ephemeral: false }).args).toEqual(flags);
  expect(playwrightMcpEnv({ command: "playwright-mcp", args: [] }, env)).toEqual({ PLAYWRIGHT_MCP_CONFIG: PLAYWRIGHT_MCP_CONFIG_PATH });
});
