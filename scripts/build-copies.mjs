import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Beside the hook, so refreshing its tools keeps it, and never in the repository: one address to a line, as Git has it. */
export const COPIES = "toolroll-build-copies";
/**
 * Whether this push only copies commits to a build folder the person named. `address` is where Git will really send it,
 * after its own rewriting of addresses, and has to be the same, letter for letter. GitHub can't be named.
 */
export function buildCopy(address, list = join(import.meta.dirname, "..", COPIES)) {
  if (!address || /(?:^|[@/.])github\.com(?:[:/]|$)/i.test(address)) return false;
  let named = "";
  try { named = readFileSync(list, "utf8"); } catch (error) { if (error.code !== "ENOENT") throw error; }
  return named.split(/\r?\n/).some(line => line !== "" && line === address);
}
