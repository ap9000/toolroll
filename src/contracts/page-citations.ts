/** Page v1. Match on the whole saved body, before option selection or Markdown rendering.
 * Offsets and the 160-unit label limit are UTF-16 on both clients. The ordinal, never
 * the label or a client-provided id, selects the citation on the engine. */
export type Citation = { start: number; end: number; label: string; kind: string; run: number; file: number | null };
export type EvidenceLine = { kind: "added" | "removed" | "same" | "fold"; text: string };
export type PageEvidence = { title: string; commit?: string; shortened?: boolean } & (
  | { kind: "run"; task: string; status: string; finishedAt: number; durationSeconds: number }
  | { kind: "check"; command: string; exitCode?: number; status?: string }
  | { kind: "pr"; status: string; url: string }
  | { kind: "file"; lines: EvidenceLine[]; parts: number }
);

export function pageCitations(body: string): Citation[] {
  const found: Citation[] = [];
  if (!body.includes("[[")) return found;
  let fence = "", ticks = 0, brackets = 0, destination = 0;
  for (const line of body.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/g)) {
    const raw = line[0].replace(/[\r\n]+$/, "");
    const text = raw.replace(/^(?: {0,3}>[ \t]?)+/, "");
    const marker = /^ {0,3}(`{3,}|~{3,})([\s\S]*)$/.exec(text);
    if (fence) {
      if (marker?.[1]?.startsWith(fence) && /^[ \t]*$/.test(marker[2]!)) fence = "";
      continue;
    }
    if (/^[ \t]*$/.test(text)) { ticks = brackets = destination = 0; continue; }
    if (marker && !(marker[1]![0] === "`" && marker[2]!.includes("`"))) {
      fence = marker[1]!; ticks = brackets = destination = 0; continue;
    }
    if (/^(?: {4}|\t| {0,3}\[[^\]]+\]:)/.test(text)) continue;
    for (let i = 0; i < raw.length;) {
      const ch = raw[i++]!;
      if (!ticks && ch === "\\") { i++; continue; }
      if (ch === "`") {
        const start = i - 1;
        while (raw[i] === "`") i++;
        if (!ticks || ticks === i - start) ticks = ticks ? 0 : i - start;
        continue;
      }
      if (ticks) continue;
      if (!destination && (ch === "h" || ch === "H") && /^https?:\/\//i.test(raw.slice(i - 1, i + 7))) {
        while (i < raw.length && !/[\s<>]/.test(raw[i]!)) i++;
        continue;
      }
      if (destination) {
        if (ch === "(") destination++;
        if (ch === ")") destination--;
        continue;
      }
      if (ch === "]" && brackets) {
        if (!--brackets && raw[i] === "(") { destination++; i++; }
        continue;
      }
      if (ch !== "[") continue;
      if (brackets || raw[i] !== "[") { brackets++; continue; }
      const at = i - 1;
      const close = raw.indexOf("]", i + 1);
      if (close < 0) break;
      i = close + 1;
      if (raw[i] !== "]") continue;
      i++;
      if (i - at > 200 || raw[i] === "(" || raw[i] === "]" || raw[at - 1] === "!") continue;
      const match = /^\[\[(run|check|pr|file):([1-9][0-9]{0,15})(?:\/(0|[1-9][0-9]{0,5}))?\|([^[\]|\\`\x00-\x1f\x7f]{1,160})\]\]$/.exec(raw.slice(at,i));
      if (!match || (match[1] === "file") !== !!match[3] || !Number.isSafeInteger(Number(match[2]))) continue;
      const label = match[4]!.trim();
      if (!label || /[\p{Cc}\p{Cf}]/u.test(label)) continue;
      found.push({ start: line.index! + at, end: line.index! + i, label, kind: match[1]!,
        run: Number(match[2]), file: match[3] ? Number(match[3]) : null });
      if (found.length === 40) return found;
    }
  }
  return found;
}
