/**
 * Shared Chromium/Chrome launch flags for every browser Toolroll launches itself.
 *
 * On macOS a Chromium/Chrome launched with a throwaway HOME looks up its "Safe Storage" entry in a keychain that does
 * not exist and pops a modal "Keychain Not Found" dialog; on Linux `--password-store=basic` avoids keyring prompts.
 * The one authored list lives in `chrome-launch-config.json` beside this file (copied into `dist/` by
 * scripts/postbuild.mjs), which is also a valid `@playwright/mcp` `--config` file. Scripts read the same file through
 * `scripts/chrome-launch.mjs`.
 *
 * Only applied to browsers Toolroll launches itself — never to the person's own Chrome profile.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Path to the shared Playwright MCP JSON config carrying the keychain-free Chromium launch args. */
export const PLAYWRIGHT_MCP_CONFIG_PATH = join(import.meta.dirname, "chrome-launch-config.json");

const config = JSON.parse(readFileSync(PLAYWRIGHT_MCP_CONFIG_PATH, "utf8")) as {
  browser: { launchOptions: { args: string[] } };
};

/** Flags passed to every Chromium/Chrome process Toolroll launches itself. */
export const CHROME_NO_KEYCHAIN_ARGS: readonly string[] = Object.freeze([...config.browser.launchOptions.args]);

/** Return Chromium/Chrome launch args with the keychain-free flags prepended (without duplicates). */
export function chromeLaunchArgs(extra: readonly string[] = []): string[] {
  return [...CHROME_NO_KEYCHAIN_ARGS.filter(flag => !extra.includes(flag)), ...extra];
}

/** Env override for `@playwright/mcp` stdio launches when neither `--config` nor `PLAYWRIGHT_MCP_CONFIG` is already set. */
export function playwrightMcpEnv(
  spec: { command: string | null; args: readonly string[] },
  existingEnv: Readonly<Record<string, string | undefined>> = {},
): Record<string, string> {
  const isPlaywrightMcp = (spec.command !== null && /(?:^|[/\\])playwright-mcp$/.test(spec.command))
    || spec.args.some(arg => /(?:^|\/)@playwright\/mcp(?:@|$)/.test(arg));
  if (!isPlaywrightMcp) return {};
  if (existingEnv["PLAYWRIGHT_MCP_CONFIG"] !== undefined) return {};
  if (spec.args.some(arg => arg === "--config" || arg.startsWith("--config="))) return {};
  return { PLAYWRIGHT_MCP_CONFIG: PLAYWRIGHT_MCP_CONFIG_PATH };
}
