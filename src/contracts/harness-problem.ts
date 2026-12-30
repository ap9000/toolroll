/**
 * Typed harness problem report (rm-157): one small contract shared by every agent channel Toolroll runs
 * (builder/repair handoff, reviewer structured reply, planner plan JSON, and the Lead's `report_harness_problem` tool).
 *
 * Agents use this to report problems with the harness itself — a failing credential, a missing file they were told
 * exists, a silent tool failure, or a sandbox refusal they cannot work around. Reports are advisory side-channel
 * signals: invalid or malformed entries are dropped by `sanitizeHarnessProblems` and never block or fail a run.
 */

import { z } from "zod";
import { withoutKeys } from "../secret-shapes.js";
import { toModelSchema } from "./contract.js";

export const HARNESS_PROBLEM_KINDS = [
  "credential",
  "missing-file",
  "tool-failure",
  "sandbox-refusal",
  "other",
] as const;

export type HarnessProblemKind = (typeof HARNESS_PROBLEM_KINDS)[number];

/** Structural input bound per single agent payload; cumulative run/project/window flood quotas live in `src/harness-problems.ts`. */
export const HARNESS_PROBLEMS_MAX = 8;

const HARNESS_PROBLEM_LIMITS = {
  summary: 240,
  target: 200,
  detail: 500,
} as const;

export const harnessProblemSchema = z.strictObject({
  kind: z.enum(HARNESS_PROBLEM_KINDS),
  summary: z.string().min(1).max(HARNESS_PROBLEM_LIMITS.summary),
  target: z.string().min(1).max(HARNESS_PROBLEM_LIMITS.target).optional(),
  detail: z.string().min(1).max(HARNESS_PROBLEM_LIMITS.detail).optional(),
});

export type HarnessProblem = z.infer<typeof harnessProblemSchema>;

/** Untrusted agent-reported text isolated in an attributed quote block (never title or Toolroll copy). */
export type AgentReportQuote = {
  /** Toolroll-written attribution label, e.g. "Reported by builder in run #42 (task t-1):". */
  attribution: string;
  /** Sanitized, markup-stripped, secret-redacted agent text ONLY. */
  text: string;
  /** Number of reports folded into this open item when greater than 1. */
  count?: number;
};

/** JSON Schema exposed to model structured-output channels (planner, reviewer). */
export const HARNESS_PROBLEMS_MODEL_SCHEMA: Readonly<Record<string, unknown>> = toModelSchema(
  z.array(harnessProblemSchema).max(HARNESS_PROBLEMS_MAX),
);

/** Control characters (other than CR/LF/TAB) and bidi/line-separator invisibles that can disguise text. */
const DISGUISED_OR_CONTROL = /[\u0000-\u0008\u000B-\u000C\u000E-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/;

const KIND_SET: ReadonlySet<string> = new Set(HARNESS_PROBLEM_KINDS);

/**
 * Strip HTML and Markdown markup from untrusted agent-reported text so it can only ever render as plain quoted prose.
 * Preserves legitimate identifiers like `GITHUB_TOKEN` and `src/my_file.ts`.
 */
export function stripUntrustedHarnessMarkup(raw: string): string {
  const withoutBlocks = raw
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/?[a-zA-Z!/?][^>]*>/g, " ")
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, " $1 ")
    .replace(/!?\[([^\]]*)\]\((?:[^()]*|\([^()]*\))*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+)/gm, "")
    .replace(/(\*\*|__|~~)([\s\S]*?)\1/g, "$2")
    .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,!?:;]|$)/g, "$1$2")
    .replace(/[<>`]/g, " ");
  return withoutBlocks.replace(/\s+/g, " ").trim();
}

function cleanField(raw: unknown, max: number): string | null {
  if (typeof raw !== "string") return null;
  if (DISGUISED_OR_CONTROL.test(raw)) return null;
  // Looked for in the whole text, as written and as cleaned: once shortened, part of a key no longer looks like one.
  const safe = withoutKeys(stripUntrustedHarnessMarkup(withoutKeys(raw)));
  if (safe === "") return null;
  return safe.length <= max ? safe : `${safe.slice(0, max - 1)}…`;
}

function normalizeKind(raw: unknown): HarnessProblemKind | null {
  if (typeof raw !== "string") return null;
  const key = raw.trim().toLowerCase();
  if (key === "") return null;
  return KIND_SET.has(key) ? (key as HarnessProblemKind) : "other";
}

/** Normalized fingerprint key text for deduplicating reports of the same underlying problem. */
export function harnessProblemIdentityText(problem: Pick<HarnessProblem, "target" | "summary">): string {
  const source = problem.target !== undefined && problem.target.trim() !== "" ? problem.target : problem.summary;
  return source.toLowerCase().replace(/\s+/g, " ").trim().replace(/[.!?:;]+$/, "");
}

/**
 * Best-effort parser/sanitizer for an agent's optional `harnessProblems` array.
 * Never throws and never fails a run: malformed, blank, or disguised entries are silently dropped,
 * markup is stripped, oversized fields are clipped, and duplicate entries within the same payload are collapsed.
 * Cumulative flood quotas across payloads/runs/projects are enforced transactionally in `recordHarnessProblems`.
 */
export function sanitizeHarnessProblems(raw: unknown, onInvalid?: () => void): HarnessProblem[] {
  if (!Array.isArray(raw)) return [];
  const out: HarnessProblem[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (out.length >= HARNESS_PROBLEMS_MAX) break;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      onInvalid?.();
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const kind = normalizeKind(rec["kind"]);
    const summary = cleanField(rec["summary"], HARNESS_PROBLEM_LIMITS.summary);
    if (kind === null || summary === null) {
      onInvalid?.();
      continue;
    }
    // Keep the MCP namespace unambiguous before stripping Markdown emphasis.
    const rawTarget = rec["target"];
    const target = cleanField(typeof rawTarget === "string" ? rawTarget.replace(/^mcp__toolroll__([a-z0-9_]+)$/, "toolroll.$1") : rawTarget, HARNESS_PROBLEM_LIMITS.target);
    const detail = cleanField(rec["detail"], HARNESS_PROBLEM_LIMITS.detail);
    const problem: HarnessProblem = {
      kind,
      summary,
      ...(target === null ? {} : { target }),
      ...(detail === null ? {} : { detail }),
    };
    const key = `${kind}\0${harnessProblemIdentityText(problem)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(problem);
  }
  return out;
}
