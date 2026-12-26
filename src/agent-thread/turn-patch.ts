import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { redactLivePatch } from "../engine-reads.js";
import { EVIDENCE_CAPS } from "../evidence.js";
import { capLive } from "../live-records.js";
import type { DirectChatDiffSummary } from "./providers.js";

const MAX_DIFF_BYTES = 40_000;
export const DIFF_CUT = "… (diff truncated)";

// Keep only whole lines. A cut through a credential can make it unrecognizable.
export function boundedPatch(text: string): string {
  if (Buffer.byteLength(text) <= MAX_DIFF_BYTES) return text;
  const prefix = capLive(text, MAX_DIFF_BYTES - Buffer.byteLength(DIFF_CUT));
  return prefix.slice(0, prefix.lastIndexOf("\n") + 1) + DIFF_CUT;
}

export function chatPatch(raw: string): string {
  return boundedPatch(redactLivePatch(raw, boundedPatch));
}

export function saveTurnDiff(path: string, diff: DirectChatDiffSummary, failed: boolean): void {
  const json = JSON.stringify(diff);
  writeFileSync(path, json, { mode: 0o600 });
  // Keep the full path list for Changes. Only oversized failures need a separate, small chat copy.
  if (failed && Buffer.byteLength(json) > EVIDENCE_CAPS["terminal-diff"]) {
    writeFileSync(path + ".patch", JSON.stringify({ dirty: diff.dirty, diffText: diff.diffText }), { mode: 0o600, flag: "wx" });
  }
}

/** Only saved snapshots, newest first, within one terminal diff's budget for the entire read.
 * Never fall back to today's checkout or the cumulative changes of a single-turn thread. */
export function failedTurnPatches(ids: string[], pathOf: (id: string) => string): Map<string, string> {
  const patches = new Map<string, string>();
  let remaining = EVIDENCE_CAPS["terminal-diff"];
  for (const id of ids.slice(0, 40)) {
    if (!/^[a-f0-9]{32}$/.test(id)) continue;
    try {
      let path = pathOf(id);
      let file = lstatSync(path);
      if (file.isFile() && file.size > EVIDENCE_CAPS["terminal-diff"]) {
        path += ".patch";
        file = lstatSync(path);
      }
      if (!file.isFile() || file.size > remaining) continue;
      remaining -= file.size;
      const saved = JSON.parse(readFileSync(path, "utf8"));
      if (saved?.dirty !== true || typeof saved.diffText !== "string" || !saved.diffText.startsWith("diff --git ")) continue;
      patches.set(id, chatPatch(saved.diffText));
    } catch { /* A missing or damaged snapshot leaves the failure reason alone. */ }
  }
  return patches;
}
