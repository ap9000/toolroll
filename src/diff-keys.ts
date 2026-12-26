import { cleanTerminalLine, terminalText } from "./terminal-text.js";

export const HIDDEN_LINE = "[a line was hidden]";
export const HIDDEN_KEY_BLOCK = "[a key block was hidden]";

// Either end can be the only marker in a partial diff. PuTTY has no END line.
const KEY_MARK = /(?:-----|---- )(?:BEGIN|END)[ \t][A-Z0-9 \t]*PRIVATE[ \t]KEY|PuTTY-User-Key-File|Private-(?:Lines|MAC):/i;
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Cf}]/u;
// Only old evidence can contain a redaction with the diff sign erased. A signed
// line in new Git output is source, even if it spells a placeholder verbatim.
export const legacyKeyLine = (text: string): boolean =>
  /^(?:\[redacted: (?:putty-)?private-key detected on this line\]|\[a (?:line|key block) was hidden\])\r?$/m.test(text);
export const hiddenKeyLine = (text: string): boolean => /^[ +-]\[a key block was hidden\]\r?$/m.test(text);

/** Only for comparing old seals and deciding if an earlier review may have missed source. */
export const previouslyMasked = (text: string): boolean =>
  text.includes(HIDDEN_KEY_BLOCK) || /\[redacted: (?:putty-)?private-key detected/i.test(text);

function holdsPrivateKey(text: string): boolean {
  if (KEY_MARK.test(text)) return true;
  // A change to the private exponent can be a hunk away from the type. Match across diff signs too.
  if (!text.includes('"d"')) return false;
  const fields = text.replace(/\n[+ -]/g, "\n");
  return /"d"\s*:\s*"[\w-]{32,}/.test(fields)
    || (/"d"\s*:\s*"[^"]{8,}/.test(fields) && /"(?:kty|crv|n)"\s*:/.test(fields));
}

export function privateKeyIn(text: string): boolean {
  return holdsPrivateKey(text) || (CONTROLS.test(text) && holdsPrivateKey(terminalText(text)));
}

/** Inspect the whole blob even when a context window starts inside a key. */
export function keyMaterialIn(content: string): boolean {
  const aws = /\b(?:aws_secret_access_key|SecretAccessKey)\b["']?\s*[=:]/i;
  return privateKeyIn(content) || aws.test(content) || (CONTROLS.test(content) && aws.test(terminalText(content)));
}

/** A line that is only a long run of mixed-case base64 — a key body whose BEGIN line was elsewhere (a hash is not). */
export function keyBodyShaped(line: string): boolean {
  const bare = line.trim();
  return bare.length >= 24 && /^[A-Za-z0-9+/]+={0,2}$/.test(bare) && /[A-Z]/.test(bare) && /[a-z]/.test(bare) && /[0-9]/.test(bare);
}

// A change entirely inside a key may include neither marker.
// Case can be lost in a quote, never both letters and digits: a rule of slashes is no key.
export const keyBody = (line: string) => keyBodyShaped(line)
  || /^\s*["']?(?=\S*[A-Za-z])(?=\S*[0-9])[A-Za-z0-9+/]{60,}={0,2}(?:\\n)?["',]*\s*$/.test(line);

/** Two adjacent full-length, mixed-case rows changing in place can be a
 * change entirely within a key. Never infer this from placeholder text. */
export function keyBodyReplacement(raw: string): boolean {
  for (const pair of raw.matchAll(/^-([A-Za-z0-9+/]{60,}={0,2})\r?\n\+([A-Za-z0-9+/]{60,}={0,2})\r?$/gm)) {
    if (keyBodyShaped(pair[1]!) && keyBodyShaped(pair[2]!)) return true;
  }
  return false;
}

export const HIDDEN_NAME = "[a name was hidden]";

/** Keep signs and ranges for counts and file selection. A live view also cleans terminal
 * text and generic credential shapes. Leave ordinary saved lines byte-for-byte intact. */
export function patchLines(text: string, hide: boolean, liveHit?: (line: string) => boolean): string {
  let inHunk = false, announced = false;
  const hit = liveHit ?? privateKeyIn;
  const show = (line: string) => liveHit ? cleanTerminalLine(line) : line;
  return text.split("\n").map(line => {
    if (!line) return line;
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      return hit(line) ? `diff --git a/${HIDDEN_NAME} b/${HIDDEN_NAME}` : show(line);
    }
    const named = inHunk ? null : /^(---|\+\+\+) (.*)$/.exec(line);
    if (named) return hit(named[2]!) ? `${named[1]} ${named[1] === "---" ? "a" : "b"}/${HIDDEN_NAME}` : show(line);
    const hunk = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(line);
    if (hunk) {
      inHunk = true;
      announced = false;
      const context = line.slice(hunk[0].length);
      return hide || liveHit?.(context) || keyBody(cleanTerminalLine(context)) ? hunk[0] : show(line);
    }
    // Old evidence erased the + on a flagged addition.
    if (!liveHit && inHunk && /^\[redacted: .+ detected on this line\]\r?$/.test(line)) line = "+" + line;
    const sign = inHunk && /^[-+ ]/.test(line) ? line[0]! : "";
    if (hide) {
      if (!sign) return "";
      const placeholder = announced ? "…" : HIDDEN_KEY_BLOCK;
      announced = true;
      return sign + placeholder;
    }
    const body = line.slice(sign.length);
    const clean = cleanTerminalLine(body);
    return liveHit?.(body) || keyBody(clean) ? sign + HIDDEN_LINE : liveHit ? sign + clean : line;
  }).join("\n");
}

/** Check complete sections before any limit, page or hunk cleanup can remove the only marker. */
export function hideKeyFiles(raw: string, mode: "live" | "saved" = "live"): string {
  if (!CONTROLS.test(raw) && !holdsPrivateKey(raw) && !legacyKeyLine(raw) && (mode === "live" || !/\[redacted: |[A-Za-z0-9+/]{24}/.test(raw))) return raw;
  return raw.split(/(?<=\n)(?=diff --git )/).map(file => {
    const hide = privateKeyIn(file) || legacyKeyLine(file);
    if (mode === "saved") return patchLines(file, hide);
    return hide ? "diff --git a/[key hidden] b/[key hidden]\n" : file;
  }).join("");
}
