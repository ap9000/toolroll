/**
 * Shared plain-words permission summaries and before/after screenshot pairing.
 *
 * Pure TypeScript with zero Node or schema dependencies so both server projections
 * and browser React views can share the same helpers.
 */
import type { ExecutionProfile } from "./scope.js";

export type BeforeAfterCandidate = {
  src: string;
  href: string;
  caption: string;
  commentPayload?: string;
};

export type PairedBeforeAfter<T extends BeforeAfterCandidate = BeforeAfterCandidate> = {
  key: string;
  label: string;
  before: T;
  after: T;
};

/** Plain-English permission summary for any execution profile — never raw CLI flags. */
export function plainPermissionSummary(profile: ExecutionProfile | null | undefined): string {
  if (profile === null || profile === undefined) return "Can run commands in this project copy";
  if (profile.provider === "claude") {
    if (profile.permissionArgv === "bypassPermissions") return "Full access: runs any command without asking";
    if (profile.permissionArgv === "auto") return "Can run commands in this project copy";
    return "Edits files only";
  }
  if (profile.provider === "gemini") {
    return profile.approvalArgv === "yolo" ? "Full access: every tool runs without asking" : "Edits files only";
  }
  if ("sandboxMode" in profile) {
    return profile.sandboxMode === "danger-full-access"
      ? "Full access: runs any command without asking, with its sandbox off"
      : "Can run commands in this project copy";
  }
  return "Can run commands in this project copy";
}

const BEFORE_PATTERN = /(?:^|[\s:(\-_/.])before(?:$|[\s:)\-_/.])/i;
const AFTER_PATTERN = /(?:^|[\s:(\-_/.])after(?:$|[\s:)\-_/.])/i;

/** The side a caption or file name says it is; null when it names neither, or both. */
export function sideNamed(caption: string): "before" | "after" | null {
  const before = BEFORE_PATTERN.test(caption), after = AFTER_PATTERN.test(caption);
  return before === after ? null : before ? "before" : "after";
}

/** A screenshot's name with before/after and its file type taken out, so the two sides of one screen match. */
export function normalizePairKey(caption: string): string {
  return caption
    .replace(/\b(?:before|after)\b/gi, "")
    .replace(/\.(?:png|jpe?g|webp|gif)\b/gi, "")
    .replace(/[\s:()\-_/]+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Group screenshots that form before/after pairs (e.g. "Before: /checkout" + "After: /checkout",
 * or "checkout-before.png" + "checkout-after.png"), returning matched pairs and any remaining
 * standalone screenshots in their original order.
 */
export function pairBeforeAfterShots<T extends BeforeAfterCandidate>(
  shots: readonly T[],
): { pairs: PairedBeforeAfter<T>[]; rest: T[] } {
  if (shots.length < 2) return { pairs: [], rest: [...shots] };
  const befores = new Map<string, number[]>();
  const afters = new Map<string, number[]>();

  shots.forEach((shot, index) => {
    const side = sideNamed(shot.caption);
    if (side === null) return;
    const key = normalizePairKey(shot.caption);
    const bucket = side === "before" ? befores : afters;
    const list = bucket.get(key) ?? [];
    list.push(index);
    bucket.set(key, list);
  });

  const used = new Set<number>();
  const pairs: PairedBeforeAfter<T>[] = [];
  for (const [key, beforeIndices] of befores.entries()) {
    const afterIndices = afters.get(key);
    if (afterIndices === undefined || afterIndices.length === 0) continue;
    const count = Math.min(beforeIndices.length, afterIndices.length);
    for (let i = 0; i < count; i++) {
      const bi = beforeIndices[i]!;
      const ai = afterIndices[i]!;
      used.add(bi);
      used.add(ai);
      const before = shots[bi]!;
      const after = shots[ai]!;
      const label = key === "" ? "Before and after" : before.caption.replace(/\b(?:before|after)\b/gi, "").replace(/^[\s:\-–—]+|[\s:\-–—]+$/g, "").trim() || key;
      pairs.push({ key: `${key || "pair"}-${i}`, label, before, after });
    }
  }

  const rest = shots.filter((_, index) => !used.has(index));
  return { pairs, rest };
}
