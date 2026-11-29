/**
 * One file of a result's diff, cut into parts for the iPhone (`task.diff {file, part}`): each part's lines fit well
 * inside the framing's 1 MiB unary limit, so a large file streams to the phone part by part instead of failing whole.
 * Parts are cut from the same sealed patch every time (deterministic), on line boundaries; a hunk cut between two parts
 * carries its header in both, and the later part says `continues`. A line longer than a phone can show is shortened
 * (the file is then marked `linesTruncated`, as a capped file is).
 */
import type { ResultDiffFile } from "../contracts/engine-api.js";

/** The most line bytes one part carries (JSON), far under MAX_LOGICAL_UNARY_RESPONSE_BYTES with the envelope. */
export const DIFF_PART_BYTES = 192 * 1024;
/** The longest line a part sends whole. */
export const DIFF_LINE_CHARS = 2_000;

type Hunk = ResultDiffFile["file"]["hunks"][number];
type Line = Hunk["lines"][number];

export type PhoneDiffPart = ResultDiffFile & { part: number; parts: number; continues: boolean };

/** Every part of the file: lists of hunks (a hunk split across parts appears in each, with its own lines). */
export function diffParts(read: ResultDiffFile, budget = DIFF_PART_BYTES): { parts: Array<{ hunks: Hunk[]; continues: boolean }>; clipped: boolean } {
  const parts: Array<{ hunks: Hunk[]; continues: boolean }> = [];
  let clipped = false;
  let current: { hunks: Hunk[]; continues: boolean } = { hunks: [], continues: false };
  let used = 0;
  const close = (continues: boolean): void => {
    parts.push(current);
    current = { hunks: [], continues };
    used = 0;
  };
  for (const hunk of read.file.hunks) {
    let open: Hunk = { header: hunk.header, lines: [] };
    current.hunks.push(open);
    used += Buffer.byteLength(JSON.stringify(hunk.header), "utf8") + 32;
    for (const raw of hunk.lines) {
      let line: Line = raw;
      if (raw.text.length > DIFF_LINE_CHARS) {
        line = { ...raw, text: `${raw.text.slice(0, DIFF_LINE_CHARS)}…` };
        clipped = true;
      }
      const cost = Buffer.byteLength(JSON.stringify(line), "utf8") + 1;
      if (used + cost > budget && (open.lines.length > 0 || current.hunks.length > 1)) {
        // The rest of this hunk goes on in the next part, under its own header.
        if (open.lines.length === 0) current.hunks.pop();
        close(open.lines.length > 0);
        open = { header: hunk.header, lines: [] };
        current.hunks.push(open);
        used += Buffer.byteLength(JSON.stringify(hunk.header), "utf8") + 32;
      }
      open.lines.push(line);
      used += cost;
    }
  }
  if (current.hunks.length > 0 || parts.length === 0) parts.push(current);
  return { parts, clipped };
}

/** The part asked for (null: an app that asks for no part gets the first, marked cut when there are more). */
export function phoneDiffPart(read: ResultDiffFile, part: number | null): PhoneDiffPart {
  const { parts, clipped } = diffParts(read);
  const index = part ?? 0;
  const chosen = parts[index];
  if (chosen === undefined) throw Object.assign(new Error("No such part of this file."), { code: "not_found" });
  return {
    ...read,
    file: { ...read.file, hunks: chosen.hunks },
    linesTruncated: read.linesTruncated || clipped || (part === null && parts.length > 1),
    part: index, parts: parts.length, continues: chosen.continues,
  };
}
