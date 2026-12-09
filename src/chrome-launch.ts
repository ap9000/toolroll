/**
 * Shared Chromium/Chrome launch flags for ephemeral Toolroll-launched browsers.
 *
 * On macOS, a Chromium/Chrome launched with a throwaway HOME or temporary profile looks up its "Safe Storage" entry in
 * a keychain that does not exist and pops a modal "Keychain Not Found" dialog; on Linux, `--password-store=basic`
 * avoids system keyring prompts. Because `--password-store=basic` stores passwords in plain text on Linux and
 * `--use-mock-keychain` uses a constant key on macOS, these flags apply ONLY to ephemeral/throwaway profiles (tests,
 * journeys, shadow runs, scout, canvas capture, isolated MCP browsers) and NEVER to persistent named profiles (such as
 * Browser Control, which retains sign-in cookies and supports human login) or the person's own Chrome profile.
 *
 * The one authored list lives in `chrome-launch-config.json` beside this file (copied into `dist/` by
 * scripts/postbuild.mjs), which is also a valid `@playwright/mcp` `--config` file. Scripts read the same file through
 * `scripts/chrome-launch.mjs`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Path to the shared Playwright MCP JSON config carrying the ephemeral keychain-free Chromium launch args. */
export const PLAYWRIGHT_MCP_CONFIG_PATH = join(import.meta.dirname, "chrome-launch-config.json");

const config = JSON.parse(readFileSync(PLAYWRIGHT_MCP_CONFIG_PATH, "utf8")) as {
  browser: { launchOptions: { args: string[] } };
};

/** Keychain-free flags for ephemeral/throwaway Chromium/Chrome launches only. */
export const CHROME_NO_KEYCHAIN_ARGS: readonly string[] = Object.freeze([...config.browser.launchOptions.args]);

/**
 * Return Chromium/Chrome launch args.
 *
 * Requires an explicit `{ ephemeral: boolean }` so the credential-storage choice is visible at each call site:
 * - `ephemeral: true` (disposable/throwaway profiles): prepends `CHROME_NO_KEYCHAIN_ARGS` without duplicates.
 * - `ephemeral: false` (persistent named profiles): returns args without either flag so the OS keychain / keyring
 *   protects stored cookies and credentials.
 */
export function chromeLaunchArgs(extra: readonly string[], options: { ephemeral: boolean }): string[] {
  if (!options.ephemeral) return extra.filter(flag => !CHROME_NO_KEYCHAIN_ARGS.includes(flag));
  return [...CHROME_NO_KEYCHAIN_ARGS.filter(flag => !extra.includes(flag)), ...extra];
}

/**
 * Env override for ephemeral `@playwright/mcp` stdio launches when neither `--config` nor `PLAYWRIGHT_MCP_CONFIG` is
 * already set.
 *
 * Applies only when `@playwright/mcp` runs in `--isolated` mode without `--user-data-dir` /
 * `PLAYWRIGHT_MCP_USER_DATA_DIR`; persistent Playwright MCP profiles keep the normal OS keychain / keyring.
 */
export function playwrightMcpEnv(
  spec: { command: string | null; args: readonly string[] },
  existingEnv: Readonly<Record<string, string | undefined>> = {},
): Record<string, string> {
  const isPlaywrightMcp = (spec.command !== null && /(?:^|[/\\])playwright-mcp$/.test(spec.command))
    || spec.args.some(arg => /(?:^|\/)@playwright\/mcp(?:@|$)/.test(arg));
  if (!isPlaywrightMcp) return {};
  if (existingEnv["PLAYWRIGHT_MCP_CONFIG"] !== undefined) return {};
  if (spec.args.some(arg => arg === "--config" || arg.startsWith("--config="))) return {};
  const isIsolated = spec.args.includes("--isolated")
    || existingEnv["PLAYWRIGHT_MCP_ISOLATED"] === "true"
    || existingEnv["PLAYWRIGHT_MCP_ISOLATED"] === "1";
  const hasUserDataDir = spec.args.some(arg => arg === "--user-data-dir" || arg.startsWith("--user-data-dir="))
    || existingEnv["PLAYWRIGHT_MCP_USER_DATA_DIR"] !== undefined;
  if (!isIsolated || hasUserDataDir) return {};
  return { PLAYWRIGHT_MCP_CONFIG: PLAYWRIGHT_MCP_CONFIG_PATH };
}
