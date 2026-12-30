/**
 * The automatic build review's findings (build-review.ts): one schema for the reply a reviewer gives, the `findings`
 * a Claude reviewer's `--json-schema` describes (provider.ts, inside the review channel it shares with evidence
 * reviews), and what `build_review.findings_json` keeps. `parseBuildFindings` (reviewer.ts) reads a reply through it;
 * a saved row is the same payload, written by `settle` after that read.
 *
 * As before, controls and runs of whitespace collapse to one space before text limits are checked. Unknown keys
 * are ignored in both the review envelope and each finding.
 */

import { z } from "zod";
import { TEXT_LIMITS } from "../text-limits.js";
import { limited, readVersioned, toModelSchema, versioned, type ContractResult } from "./contract.js";
import { HARNESS_PROBLEMS_MAX, harnessProblemSchema, sanitizeHarnessProblems } from "./harness-problem.js";

export const FINDING_SEVERITIES = ["HIGH", "MEDIUM", "LOW"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

const INVARIANT_CLASSES = ["trust-boundary", "functional"] as const;
export type InvariantClass = (typeof INVARIANT_CLASSES)[number];

/** How many findings one review may raise. */
export const FINDINGS_MAX = 40;

/** One finding: how bad, where (a path and the closest line), and how it fails, in one sentence. */
const buildFindingSchema = z.object({
  severity: z.enum(FINDING_SEVERITIES),
  file: limited("file", "reviewPath").min(1).describe(`file: at most ${TEXT_LIMITS.reviewPath} characters, on one line.`),
  line: z.number().min(1).multipleOf(1),
  scenario: limited("scenario", "reviewNote").min(1).describe(`scenario: at most ${TEXT_LIMITS.reviewNote} characters, on one line.`),
  invariantClass: z.enum(INVARIANT_CLASSES).optional().describe('invariantClass: "trust-boundary" for auth/approval/fence/credential/protected-path defects, or "functional" otherwise.'),
  invariantId: limited("invariantId", "reviewPath", { shorten: false }).min(1).describe(`invariantId: optional invariant identifier, at most ${TEXT_LIMITS.reviewPath} characters, on one line.`).optional(),
});

export type BuildFinding = z.infer<typeof buildFindingSchema>;

const INVARIANT_STATUSES = ["satisfied", "violated", "cannot-tell"] as const;

const reviewInvariantSchema = z.object({
  id: limited("id", "reviewPath", { shorten: false }).min(1).describe(`id: derived invariant identifier, at most ${TEXT_LIMITS.reviewPath} characters.`),
  status: z.enum(INVARIANT_STATUSES),
  note: limited("note", "reviewNote").min(1).describe(`note: concise justification, at most ${TEXT_LIMITS.reviewNote} characters, on one line.`),
  receiptId: z.number().int().min(1).nullable().optional(),
});

export type ReviewInvariantJudgement = z.infer<typeof reviewInvariantSchema>;

const RESOLUTION_PROPOSALS = ["propose-close", "keep-open"] as const;

const findingResolutionSchema = z.object({
  findingId: z.number().int().min(1),
  proposal: z.enum(RESOLUTION_PROPOSALS),
  note: limited("note", "reviewNote").min(1).describe(`note: concise reason, at most ${TEXT_LIMITS.reviewNote} characters, on one line.`),
  receiptId: z.number().int().min(1).nullable().optional(),
});

export type ReviewFindingResolution = z.infer<typeof findingResolutionSchema>;

export const FINDINGS_VERSION = 1;

export const buildFindingsSchema = versioned(FINDINGS_VERSION, {
  findings: z.array(buildFindingSchema).max(FINDINGS_MAX),
  invariants: z.array(reviewInvariantSchema).max(64).optional(),
  resolutions: z.array(findingResolutionSchema).max(FINDINGS_MAX).optional(),
  harnessProblems: z.array(harnessProblemSchema).max(HARNESS_PROBLEMS_MAX).optional(),
}).strip();

export type BuildFindings = z.infer<typeof buildFindingsSchema>;

/** The `findings` a reviewer's structured reply may carry (provider.ts's review channel), from the same schema. */
export const FINDINGS_MODEL_SCHEMA: Readonly<Record<string, unknown>> = toModelSchema(buildFindingsSchema.shape.findings);
export const INVARIANTS_MODEL_SCHEMA: Readonly<Record<string, unknown>> = toModelSchema(z.array(reviewInvariantSchema).max(64));
export const RESOLUTIONS_MODEL_SCHEMA: Readonly<Record<string, unknown>> = toModelSchema(z.array(findingResolutionSchema).max(FINDINGS_MAX));

/** Read a findings payload: version 1 as itself, a newer one refused plainly, anything else by path. */
export function readBuildFindings(input: unknown): ContractResult<BuildFindings> {
  const cleanLine = (text: string): string =>
    text.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, " ").replace(/\s+/g, " ").trim();
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    const body = { ...(input as Record<string, unknown>) };
    if (Array.isArray(body["findings"])) {
      body["findings"] = body["findings"].map(entry => {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return entry;
        const finding = { ...entry } as Record<string, unknown>;
        for (const key of ["file", "scenario", "invariantId"] as const) {
          const text = finding[key];
          if (typeof text === "string") finding[key] = cleanLine(text);
        }
        return finding;
      });
    }
    if (Array.isArray(body["invariants"])) {
      body["invariants"] = body["invariants"].map(entry => {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return entry;
        const item = { ...entry } as Record<string, unknown>;
        for (const key of ["id", "note"] as const) {
          const text = item[key];
          if (typeof text === "string") item[key] = cleanLine(text);
        }
        return item;
      });
    }
    if (Array.isArray(body["resolutions"])) {
      body["resolutions"] = body["resolutions"].map(entry => {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return entry;
        const item = { ...entry } as Record<string, unknown>;
        if (typeof item["note"] === "string") item["note"] = cleanLine(item["note"]);
        return item;
      });
    }
    if ("harnessProblems" in body) {
      const cleanProblems = sanitizeHarnessProblems(body["harnessProblems"]);
      if (cleanProblems.length > 0) body["harnessProblems"] = cleanProblems;
      else delete body["harnessProblems"];
    }
    input = body;
  }
  return readVersioned(buildFindingsSchema, input);
}

/** How many lessons one review may leave, and how long a rule may be. */
export const LESSONS_MAX = 2;
const LESSON_RULE_MAX = 200;

/** A lesson a review left: the finding it came from, and either a new rule or the number of an observation it was shown. */
export type ReviewLesson = Pick<BuildFinding, "file" | "line" | "scenario"> & ({ rule: string } | { same: number });

/** Characters a person can't see: controls, direction marks, joiners, private use. A rule with one is dropped, never cleaned. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\u2028\u2029\ufffd]/u;

/**
 * The optional `lessons` of a review's reply. Read apart from the review: whatever is malformed, too long or without its
 * finding is left out, so a lesson never changes the findings, the verdict or whether the review is complete.
 */
export function readReviewLessons(reply: unknown, findings: readonly BuildFinding[]): ReviewLesson[] {
  const given = typeof reply === "object" && reply !== null ? (reply as Record<string, unknown>)["lessons"] : undefined;
  if (!Array.isArray(given)) return [];
  const read: ReviewLesson[] = [];
  for (const one of given.slice(0, FINDINGS_MAX)) {
    if (typeof one !== "object" || one === null) continue;
    const { finding: at, rule, same } = one as Record<string, unknown>;
    const finding = typeof at === "number" ? findings[at] : undefined;
    if (finding === undefined || read.some(other => other.file === finding.file && other.line === finding.line && other.scenario === finding.scenario)) continue;
    const from = { file: finding.file, line: finding.line, scenario: finding.scenario };
    if (typeof same === "number" && Number.isSafeInteger(same) && same > 0 && rule === undefined) read.push({ ...from, same });
    else if (typeof rule === "string" && same === undefined) {
      const words = rule.replace(/[ \t\r\n]+/g, " ").trim();
      if (words !== "" && words.length <= LESSON_RULE_MAX && !UNSEEN.test(words)) read.push({ ...from, rule: words });
    }
    if (read.length === LESSONS_MAX) break;
  }
  return read;
}
