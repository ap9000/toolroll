import type { ResultDiff, ResultEvidenceSummary } from "./contracts/engine-api.js";
import { pairBeforeAfterShots, sideNamed } from "./card-presentation.js";
import { cleanTerminalLine } from "./terminal-text.js";
import { scanForSecrets } from "./evidence.js";
import { parseReviewDiff } from "./result-projection.js";

type Shot = { artifact: number; caption: string };
type File = ResultDiff["files"][number];

// Bound encoded bytes too, since the phone can receive forty cards in one reply.
function short(raw: string): string {
  const text = cleanTerminalLine(raw);
  const hit = scanForSecrets(text)[0];
  if (hit) return `[redacted: ${hit.name}]`;
  if (text.length <= 159 && Buffer.byteLength(JSON.stringify(text)) <= 161) return text;
  let shown = "", bytes = 0;
  for (const char of text) {
    bytes += char === '"' || char === "\\" ? 2 : Buffer.byteLength(char);
    if (bytes > 156) break;
    shown += char;
  }
  return shown + "…";
}

export function leadScreenshots(shots: Shot[]): ResultEvidenceSummary["screenshots"] {
  const pair = pairBeforeAfterShots(shots.map(shot => ({ ...shot, src: "", href: "" }))).pairs[0];
  const ref = (shot: Shot, side: "before" | "after" | "main") => ({ artifact: shot.artifact, side, caption: short(shot.caption) });
  if (pair) return [ref(pair.before, "before"), ref(pair.after, "after")];
  const main = shots.find(shot => sideNamed(shot.caption) !== "before");
  return main ? [ref(main, "main")] : [];
}

const secondary = ({ path }: File) =>
  /(?:^|\/)(?:__tests__|tests?|specs?|generated|dist|build|vendor|node_modules)\//i.test(path)
  || /[._-](?:test|spec|generated|gen|min|g)\.|(?:Tests?|Generated)\.swift$|\.snap$|\.lock$|(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml)$/i.test(path);

// Prefer source, then tests and generated files. Within a group take one hunk per file
// before returning for more, in patch order. Share the lines so one large edit can't crowd out the rest.
export function previewChanges(files: File[], parts: string[]) {
  const ranked = [...files].sort((a, b) => Number(secondary(a)) - Number(secondary(b)));
  const shown = ranked.slice(0, 10);
  const candidates = shown.flatMap(file => {
    if (file.binary || !file.hunks) return [];
    const hunks = parseReviewDiff(parts[file.file]!).files[0]?.hunks ?? [];
    return hunks.slice(0, 3).map((hunk, index) => ({ file, hunk, rank: Number(secondary(file)) * 3 + index }));
  }).filter(one => one.hunk.lines.length > 0).sort((a, b) => a.rank - b.rank).slice(0, 3);
  let remaining = 40, shortenedLines = 0;
  const hunks = candidates.map(({ file, hunk }, i) => {
    const lines = hunk.lines.slice(0, Math.ceil(remaining / (candidates.length - i))).map(line => {
      const sign = line.kind === "addition" ? "+" : line.kind === "deletion" ? "-" : line.kind === "context" ? " " : "";
      const text = short(line.text);
      if (text !== line.text && text.endsWith("…")) shortenedLines++;
      return sign + text;
    });
    remaining -= lines.length;
    return { file: file.file, header: short(hunk.header), lines };
  });
  // Count even the lines past the full review parser's display cap.
  let lineCount = 0;
  for (const part of parts) {
    const start = part.search(/^@@ -/m);
    if (start >= 0) lineCount += part.slice(start).split("\n").filter(line => !line.startsWith("@@ ")).length;
  }
  return {
    files: shown.map(file => ({ ...file, path: short(file.path), oldPath: file.oldPath === null ? null : short(file.oldPath) })),
    hunks,
    omittedFiles: files.length - shown.length,
    omittedHunks: files.reduce((n, file) => n + file.hunks, 0) - hunks.length,
    omittedLines: lineCount - (40 - remaining),
    shortenedLines,
  };
}
