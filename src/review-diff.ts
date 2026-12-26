import { HIDDEN_KEY_BLOCK, HIDDEN_LINE, keyBody, keyBodyReplacement, legacyKeyLine, privateKeyIn } from "./diff-keys.js";
import { scanForSecrets, scanPatchForSecrets } from "./evidence.js";
import { cleanTerminalLine } from "./terminal-text.js";

// A marker alone must never swallow the rest of a source file. Follow only
// contiguous encoded rows, from either end (a hunk may contain only END).
const encoded = /^\s*(?:(?:\/\/|#|\*)\s*)?["'`]?([\w+/-]+={0,2})(?:\\r)?(?:\\n)?["'`,]*\s*$/;
// Code can spell a key inside other text: `key += "…"`, `"…" +` or a row ending in a backslash. A file with a key goes
// to a person anyway, so a long mixed run is hidden wherever it is, and between the markers any quoted piece is too.
const embedded = /[\w+/-]{32,}={0,2}/g;
const mixed = (run: string): boolean => /[A-Z]/.test(run) && /[a-z]/.test(run) && /[0-9]/.test(run);
const piece = /["'`][\w+/-]+={0,2}(?:\\r)?(?:\\n)?["'`]|^\s*[\w+/-]+={0,2}\\$/;
const privateField = /"(?:d|p|q|dp|dq|qi|oth|k)"\s*:/;
const patchPrefix = /^(?:@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@|[ +-])/;

/** Scrub before slicing or searching. Range-diff indents a diff of diffs. `onHidden` hears of each changed line whose
 * code the reviewer loses, so a person can look at it. */
export function reviewText(raw: string, format: "blob" | "patch" | "range" = "blob", saved = false, onHidden?: () => void): string {
  const prefix = format === "range" ? /^    [ +-]{1,2}/ : format === "patch" ? patchPrefix : null;
  const lines = raw.split("\n");
  const bodies = lines.map(line => cleanTerminalLine(prefix ? line.replace(prefix, "") : line));
  const hidden = new Set<number>();
  const hasKey = privateKeyIn(raw) || (saved && legacyKeyLine(raw));
  if (hasKey) {
    for (let i = 0; i < lines.length; i++) {
      const body = bodies[i]!;
      if (privateField.test(body)) {
        hidden.add(i);
        if (/:\s*$/.test(body) && encoded.test(bodies[i + 1] ?? "")) hidden.add(i + 1);
      }
      if (!privateKeyIn(body) && !(saved && legacyKeyLine(lines[i]!))) continue;
      hidden.add(i);
      if (/BEGIN\b/i.test(body)) {
        const end = bodies.findIndex((one, at) => at > i && /END\b/i.test(one) && privateKeyIn(one));
        for (let j = i + 1; j < end; j++) if (piece.test(bodies[j]!)) hidden.add(j);
      }
      const step = /END\b|Private-MAC:/i.test(body) ? -1 : 1;
      for (let j = i + step; j >= 0 && j < lines.length; j += step) {
        const payload = encoded.exec(bodies[j]!)?.[1];
        if (!payload && !piece.test(bodies[j]!)) break;
        // Padding ends the payload. A following command can itself be a bare word.
        hidden.add(j);
        if (step === 1 && payload?.endsWith("=")) break;
      }
    }
  }
  // A long bare word can be a name in code (`allowAdminBypassForAll01`): it is taken for part of a key only in a file
  // with one, or among neighbouring rows of key length (a change wholly inside a key shows neither marker).
  const rows = new Set<number>();
  const long = (body: string) => (body.match(embedded) ?? []).some(run => run.length >= 60 && mixed(run));
  for (let from = 0; from < bodies.length; from++) {
    let to = from;
    while (to < bodies.length && (keyBody(bodies[to]!) || long(bodies[to]!))) to++;
    if (to - from > 1 && bodies.slice(from, to).some(row => row.trim().length >= 60)) for (let j = from; j < to; j++) rows.add(j);
    from = Math.max(from, to);
  }
  const inKey = hasKey || keyBodyReplacement(raw);
  // A token hides its whole line, as in the saved diff. The change that adds a real one is held for a person before it
  // is published (evidence.ts marks it redacted), so it needs no second report here, and a change that
  // removes one is never held for it (the reviewer sees that a line went). The patch scan reads added lines
  // only, so removed and unchanged ones are read as added: a real token there is hidden too, a placeholder never.
  const hits = new Map((format === "patch" ? scanPatchForSecrets(raw.replace(/^[ -]/gm, "+")) : scanForSecrets(raw)).map(hit => [hit.line, hit.name]));
  return lines.map((line, i) => {
    const body = bodies[i]!;
    const mask = hidden.has(i) || (hasKey && ((body.endsWith("=") && encoded.test(body)) || (body.match(embedded) ?? []).some(mixed)));
    const hit = hits.get(i + 1);
    if (!mask && !hit && !rows.has(i) && !(inKey && keyBody(body))) return line;
    if (rows.has(i) && /^[+-]/.test(line)) onHidden?.();
    const sign = prefix?.exec(line)?.[0] ?? (saved && legacyKeyLine(line) ? "+" : "");
    return sign + (mask ? HIDDEN_KEY_BLOCK : hit ? `[redacted: ${hit} detected on this line]` : HIDDEN_LINE);
  }).join("\n");
}
