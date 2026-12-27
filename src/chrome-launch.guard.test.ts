import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { BrowserControlManager } from "./browser-control.js";
import { chromeLaunchArgs, playwrightMcpEnv, PLAYWRIGHT_MCP_CONFIG_PATH } from "./chrome-launch.js";
import { chromiumLaunchOptions } from "../scripts/chrome-launch.mjs";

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
  { reason: "isolated environment", disposable: "1", vitest: undefined, protect: false },
  { reason: "Vitest", disposable: undefined, vitest: "true", protect: false },
  { reason: "persistent outside tests", disposable: undefined, vitest: undefined, protect: true },
])("Chrome credential storage for $reason", async ({ disposable, vitest, protect }) => {
  vi.stubEnv("VITEST", vitest);
  vi.stubEnv("TOOLROLL_DISPOSABLE_BROWSER", disposable);
  const manager = new BrowserControlManager({ browserPath: () => "/stub/browser" });
  await expect(manager.openSession({ profile: "work" })).rejects.toThrow("recorded launch");
  expect(spawn).toHaveBeenCalledTimes(1);
  const [, args, options] = vi.mocked(spawn).mock.calls[0]!;
  // A Linux system's launcher takes options from the home folder, which a build can write. The Mac keychain needs it.
  expect(options?.env?.HOME).toBe(process.platform === "darwin" ? homedir() : join(homedir(), ".local/share/toolroll/browser-profiles/work"));
  const persistent = { ephemeral: false };
  for (const actual of [args, chromeLaunchArgs([], persistent), chromiumLaunchOptions({ args: [] }, persistent).args]) {
    for (const flag of flags) expect(actual?.includes(flag)).toBe(!protect);
  }
  expect(playwrightMcpEnv({ command: "playwright-mcp", args: [] }, { HOME: homedir() }))
    .toEqual(protect ? {} : { PLAYWRIGHT_MCP_CONFIG: PLAYWRIGHT_MCP_CONFIG_PATH });
});

test("a disposable child environment is explicit, independent of HOME", () => {
  vi.stubEnv("VITEST", undefined);
  vi.stubEnv("TOOLROLL_DISPOSABLE_BROWSER", undefined);
  const env = { HOME: "/tmp/isolated-browser", TOOLROLL_DISPOSABLE_BROWSER: "1" };
  expect(chromiumLaunchOptions({ env: { HOME: env.HOME }, args: [] }, { ephemeral: false }).args).toEqual([]);
  expect(chromiumLaunchOptions({ env }, { ephemeral: false }).args).toEqual(flags);
  expect(playwrightMcpEnv({ command: "playwright-mcp", args: [] }, env)).toEqual({ PLAYWRIGHT_MCP_CONFIG: PLAYWRIGHT_MCP_CONFIG_PATH });
});
