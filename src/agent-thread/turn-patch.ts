import { lstatSync, readFileSync } from "node:fs";
import { redactLivePatch } from "../engine-reads.js";
import { EVIDENCE_CAPS } from "../evidence.js";
import { capLive, HIDDEN_LINE } from "../live-records.js";

const MAX_DIFF_BYTES = 40_000;
export const DIFF_CUT = "… (diff truncated)";

// Keep only whole lines. A cut through a credential can make it unrecognizable.
function bounded(text: string): string {
  if (Buffer.byteLength(text) <= MAX_DIFF_BYTES) return text;
  const prefix = capLive(text, MAX_DIFF_BYTES - Buffer.byteLength(DIFF_CUT));
  return prefix.slice(0, prefix.lastIndexOf("\n") + 1) + DIFF_CUT;
}

/** Run shownPatch before line-by-line display cleaning can erase a private key's opening marker. */
export function chatPatch(raw: string): string {
  // PuTTY files have no closing key marker. Omit the file body, including short key lines.
  const patch = bounded(raw).split(/^(?=diff --git )/m).map(file => {
    const start = file.search(/^[-+ ](?:PuTTY-User-Key-File-\d+:|Private-Lines:)/m);
    return start < 0 ? file : file.slice(0, start) + "[key hidden]\n";
  }).join("");
  return bounded(redactLivePatch(patch));
}

/** Only saved snapshots, newest first, within one terminal diff's budget for the entire read.
 * Never fall back to today's checkout or the cumulative changes of a single-turn thread. */
export function failedTurnPatches(ids: string[], pathOf: (id: string) => string): Map<string, string> {
  const patches = new Map<string, string>();
  let remaining = EVIDENCE_CAPS["terminal-diff"];
  for (const id of ids.slice(0, 40)) {
    if (!/^[a-f0-9]{32}$/.test(id)) continue;
    try {
      const path = pathOf(id);
      const file = lstatSync(path);
      if (!file.isFile() || file.size > remaining) continue;
      remaining -= file.size;
      const saved = JSON.parse(readFileSync(path, "utf8"));
      if (saved?.dirty !== true || typeof saved.diffText !== "string" || !saved.diffText.startsWith("diff --git ")) continue;
      // Old captures replaced entire lines, including the +/- and key boundaries. Their bodies aren't safe to infer.
      if (saved.diffText.split("\n").includes(HIDDEN_LINE)) continue;
      patches.set(id, chatPatch(saved.diffText));
    } catch { /* A missing or damaged snapshot leaves the failure reason alone. */ }
  }
  return patches;
}
