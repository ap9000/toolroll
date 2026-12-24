import { readFileSync } from "node:fs";
import { parseChangelog } from "../whats-new.js";

let packaged: ReturnType<typeof parseChangelog> | undefined;

/** The running package never changes under a process. Cache even the missing-file case. */
export function packagedChangelog() {
  if (!packaged) {
    let text = "";
    try { text = readFileSync(new URL("../../CHANGELOG.md", import.meta.url), "utf8"); }
    catch { /* Leave the link to all release notes available. */ }
    packaged = parseChangelog(text);
  }
  return packaged;
}
