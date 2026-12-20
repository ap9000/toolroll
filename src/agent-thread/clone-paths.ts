/**
 * Rewrites links and bare paths pointing inside one Direct Chat's isolated clone folder
 * (both its recorded path and realpath, with or without the macOS /private prefix) into
 * project-relative paths for clients. Paths outside THIS chat's clone and non-file URI
 * schemes (including javascript:, data:, http:, https:) are left untouched.
 */
import { realpathSync } from "node:fs";
import { isAbsolute, posix } from "node:path";

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const URI_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const FILE_LOCAL = /^file:\/\/(?:localhost)?(\/.*)$/i;
const TRAILING_PUNCT = /[.,;!?]+$/;
const BARE_TOKEN = /(file:\/\/(?:localhost)?\/[^\s<>"'`)\]]+|\/[^\s<>"'`)\]]+)/g;
const DISALLOWED_PRECEDER = /[A-Za-z0-9._~:/@-]/;

function addRootVariant(set: Set<string>, raw: string): void {
  if (!isAbsolute(raw) || CONTROL_CHARS.test(raw) || raw.includes("\\")) return;
  const norm = posix.normalize(raw).replace(/\/+$/, "");
  if (norm === "" || norm === "/") return;
  set.add(norm);
  if (norm.startsWith("/private/")) {
    const stripped = norm.slice("/private".length);
    if (stripped !== "" && stripped !== "/") set.add(stripped);
  } else {
    set.add(`/private${norm}`);
  }
}

/** Canonical prefix roots for this chat's clone folder (longest first). */
export function cloneRootsOf(clonePath: string): string[] {
  if (!clonePath || !isAbsolute(clonePath)) return [];
  const roots = new Set<string>();
  addRootVariant(roots, clonePath);
  try {
    addRootVariant(roots, realpathSync(clonePath));
  } catch { /* clone may already have been deleted; recorded path variants still apply */ }
  return [...roots].sort((a, b) => b.length - a.length);
}

/**
 * Converts a single candidate target (absolute path or local file:// URL) to a project-relative
 * path if and only if it stays strictly inside one of `roots`. Returns null otherwise.
 */
export function toCloneRelative(rawTarget: string, roots: readonly string[]): string | null {
  if (roots.length === 0 || rawTarget === "") return null;
  let pathPart: string;
  let frag = "";
  const fileMatch = FILE_LOCAL.exec(rawTarget);
  if (fileMatch !== null) {
    const rest = fileMatch[1]!;
    const hashAt = rest.indexOf("#");
    const rawPath = hashAt >= 0 ? rest.slice(0, hashAt) : rest;
    frag = hashAt >= 0 ? rest.slice(hashAt) : "";
    if (rawPath.includes("?")) return null;
    try { pathPart = decodeURIComponent(rawPath); } catch { return null; }
  } else if (URI_SCHEME.test(rawTarget)) {
    return null;
  } else if (rawTarget.startsWith("/")) {
    const hashAt = rawTarget.indexOf("#");
    pathPart = hashAt >= 0 ? rawTarget.slice(0, hashAt) : rawTarget;
    frag = hashAt >= 0 ? rawTarget.slice(hashAt) : "";
  } else {
    return null;
  }
  if (CONTROL_CHARS.test(pathPart) || pathPart.includes("\\")) return null;
  if (frag !== "" && (CONTROL_CHARS.test(frag) || /\s/.test(frag))) return null;
  let decodedCheck = pathPart;
  try { decodedCheck = decodeURIComponent(pathPart); } catch { /* keep raw for segment checks */ }
  if (CONTROL_CHARS.test(decodedCheck) || decodedCheck.includes("\\")) return null;
  const hasTraversal = (p: string) => p.split("/").some(seg => seg === ".." || /^%2e%2e$/i.test(seg));
  if (hasTraversal(pathPart) || hasTraversal(decodedCheck)) return null;
  const normalized = posix.normalize(pathPart);
  let matchedRoot: string | null = null;
  for (const root of roots) {
    if (normalized.startsWith(`${root}/`)) {
      matchedRoot = root;
      break;
    }
  }
  if (matchedRoot === null) return null;
  // If the path exists on disk (e.g. a symlink inside the clone pointing outside), its realpath must stay inside the clone.
  try {
    const realTarget = posix.normalize(realpathSync(normalized));
    if (!roots.some(root => realTarget === root || realTarget.startsWith(`${root}/`))) return null;
  } catch { /* non-existent path or already-removed clone: lexical check above stands */ }
  const rel = normalized.slice(matchedRoot.length + 1);
  if (rel === "" || rel.startsWith("/") || rel === ".." || rel.startsWith("../")) return null;
  // Never rewrite into something a link parser could treat as a URI scheme (e.g. a file named "javascript:x").
  if (URI_SCHEME.test(rel)) return null;
  try { if (URI_SCHEME.test(decodeURIComponent(rel))) return null; } catch {}
  return `${rel}${frag}`;
}

function rewriteBareSegment(segment: string, roots: readonly string[]): string {
  if (!segment.includes("/")) return segment;
  BARE_TOKEN.lastIndex = 0;
  let out = "";
  let cursor = 0;
  let m: RegExpExecArray | null;
  while ((m = BARE_TOKEN.exec(segment)) !== null) {
    const start = m.index;
    const raw = m[0];
    // For bare absolute paths (not file://), refuse if immediately preceded by scheme/URL/word chars.
    if (raw.startsWith("/") && start > 0 && DISALLOWED_PRECEDER.test(segment[start - 1]!)) continue;
    if (raw.startsWith("file://") && start > 0 && /[A-Za-z0-9+.-]/.test(segment[start - 1]!)) continue;
    let candidate = raw;
    let suffix = "";
    const punct = TRAILING_PUNCT.exec(candidate);
    if (punct !== null) {
      suffix = punct[0];
      candidate = candidate.slice(0, -suffix.length);
    }
    if (candidate.endsWith(":")) {
      suffix = `:${suffix}`;
      candidate = candidate.slice(0, -1);
    }
    const rel = toCloneRelative(candidate, roots);
    if (rel === null) continue;
    out += segment.slice(cursor, start) + rel + suffix;
    cursor = start + raw.length;
  }
  return cursor === 0 ? segment : out + segment.slice(cursor);
}

/** Finds the matching closing `)` for a markdown link target starting after `(`, or -1. */
function findLinkClose(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx + 1; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\n" || ch === "\r") return -1;
    if (ch === "\\") { i += 1; continue; }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      if (depth === 0) return i;
      depth -= 1;
    }
  }
  return -1;
}

/** Parses `[label](target)` target inner content into url and optional trailing title. */
function splitLinkInner(inner: string): { url: string; wrapped: boolean; lead: string; rest: string } | null {
  const leadMatch = /^\s*/.exec(inner);
  const lead = leadMatch ? leadMatch[0] : "";
  const afterLead = inner.slice(lead.length);
  if (afterLead === "") return null;
  if (afterLead.startsWith("<")) {
    const close = afterLead.indexOf(">");
    if (close <= 1) return null;
    return { url: afterLead.slice(1, close), wrapped: true, lead, rest: afterLead.slice(close + 1) };
  }
  const spaceAt = afterLead.search(/\s/);
  if (spaceAt < 0) return { url: afterLead, wrapped: false, lead, rest: "" };
  return { url: afterLead.slice(0, spaceAt), wrapped: false, lead, rest: afterLead.slice(spaceAt) };
}

/** Rewrites markdown links and bare paths inside THIS chat's clone folder to project-relative paths. */
export function rewriteClonePaths(text: string, clonePath: string): string {
  if (text === "" || !text.includes("/")) return text;
  const roots = cloneRootsOf(clonePath);
  if (roots.length === 0) return text;

  let out = "";
  let cursor = 0;
  let i = 0;
  while (i < text.length) {
    if (text[i] === "[") {
      // Find closing `]` on the same line (no nested `[`).
      let closeBracket = -1;
      for (let j = i + 1; j < text.length; j++) {
        const ch = text[j]!;
        if (ch === "\n" || ch === "\r" || ch === "[") break;
        if (ch === "\\") { j += 1; continue; }
        if (ch === "]") { closeBracket = j; break; }
      }
      if (closeBracket > i + 1 && text[closeBracket + 1] === "(") {
        const closeParen = findLinkClose(text, closeBracket + 1);
        if (closeParen > closeBracket + 2) {
          const label = text.slice(i + 1, closeBracket);
          const inner = text.slice(closeBracket + 2, closeParen);
          const parsed = splitLinkInner(inner);
          out += rewriteBareSegment(text.slice(cursor, i), roots);
          const rel = parsed === null ? null : toCloneRelative(parsed.url, roots);
          if (rel !== null && parsed !== null) {
            const rewrittenLabel = rewriteBareSegment(label, roots);
            const encodedRel = parsed.wrapped ? rel : rel.replace(/ /g, "%20");
            const rewrittenTarget = parsed.wrapped ? `${parsed.lead}<${encodedRel}>${parsed.rest}` : `${parsed.lead}${encodedRel}${parsed.rest}`;
            out += `[${rewrittenLabel}](${rewrittenTarget})`;
          } else {
            // Link target is outside the clone or another scheme (e.g. javascript:, https:): leave verbatim.
            out += text.slice(i, closeParen + 1);
          }
          cursor = closeParen + 1;
          i = closeParen + 1;
          continue;
        }
      }
    }
    i += 1;
  }
  return cursor === 0 ? rewriteBareSegment(text, roots) : out + rewriteBareSegment(text.slice(cursor), roots);
}
