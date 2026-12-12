/**
 * Shared Chromium/Chrome launch flags for Toolroll's test, journey, and benchmark scripts.
 *
 * Reads the one authored list from `src/chrome-launch-config.json` (the same file `src/chrome-launch.ts` uses)
 * so ephemeral Playwright and raw-Chrome launches suppress macOS "Keychain Not Found" and Linux keyring prompts,
 * while persistent profiles in the login home outside tests keep the OS keychain.
 */
import { readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";

const config = JSON.parse(readFileSync(new URL("../src/chrome-launch-config.json", import.meta.url), "utf8"));

/** Keychain-free flags for disposable profiles, isolated homes and tests. */
export const CHROME_NO_KEYCHAIN_ARGS = Object.freeze([...config.browser.launchOptions.args]);

/**
 * Merge Chromium launch flags into Playwright's `chromium.launch(options)` options.
 *
 * Requires an explicit `{ ephemeral: boolean }` so the credential-storage choice is visible at each call site:
 * - `ephemeral: true`: prepends `CHROME_NO_KEYCHAIN_ARGS` without duplicates.
 * - `ephemeral: false`: keeps the OS keychain only in the login home outside tests.
 *
 * @param {Record<string, unknown> & { args?: readonly string[], env?: Record<string, string | undefined> }} options
 * @param {{ ephemeral: boolean }} mode
 */
export function chromiumLaunchOptions(options, mode) {
  if (typeof mode?.ephemeral !== "boolean") {
    throw new TypeError("chromiumLaunchOptions requires an explicit { ephemeral: boolean } option.");
  }
  const extra = options?.args ?? [];
  const home = options?.env?.HOME ?? homedir();
  if (!mode.ephemeral && process.env.VITEST === undefined && options?.env?.VITEST === undefined && home === userInfo().homedir) {
    const filtered = extra.filter(flag => !CHROME_NO_KEYCHAIN_ARGS.includes(flag));
    return filtered.length === 0 && options?.args === undefined
      ? { ...options }
      : { ...options, args: filtered };
  }
  return {
    ...options,
    args: [...CHROME_NO_KEYCHAIN_ARGS.filter(flag => !extra.includes(flag)), ...extra],
  };
}
