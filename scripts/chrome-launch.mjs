/**
 * Shared Chromium/Chrome launch flags for Toolroll's test, journey, and benchmark scripts.
 *
 * Reads the one authored list from `src/chrome-launch-config.json` (the same file `src/chrome-launch.ts` uses)
 * so every Playwright or raw-Chrome launch suppresses macOS "Keychain Not Found" and Linux keyring prompts.
 */
import { readFileSync } from "node:fs";

const config = JSON.parse(readFileSync(new URL("../src/chrome-launch-config.json", import.meta.url), "utf8"));

/** Flags passed to every Chromium/Chrome process launched by Toolroll scripts. */
export const CHROME_NO_KEYCHAIN_ARGS = Object.freeze([...config.browser.launchOptions.args]);

/** Merge the keychain-free flags into Playwright's `chromium.launch(options)` options. */
export function chromiumLaunchOptions(options = {}) {
  const extra = options.args ?? [];
  return {
    ...options,
    args: [...CHROME_NO_KEYCHAIN_ARGS.filter(flag => !extra.includes(flag)), ...extra],
  };
}
