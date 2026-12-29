/**
 * The planner's handoff: one schema for the file a planner writes, the JSON Schema it is given (`--json-schema`) and
 * the parser that reads it back (`parsePlan` in plan.ts). The rules JSON Schema cannot state — the plan document's
 * sections, UTF-8 byte limits, control characters, duplicate criterion ids, the Proof naming every criterion and the
 * silent-amendment contract check — run in plain code after parsing, each with a named error.
 */

import { planBriefSchema } from "./plan-brief.js";
import { z } from "zod";
import { ACCEPTANCE_LIMITS, EVIDENCE_KINDS, type EvidenceKind } from "../scope.js";
import { limited, pickKnown, readVersioned, toModelSchema, versioned, type ContractResult } from "./contract.js";
import { HARNESS_PROBLEMS_MAX, harnessProblemSchema, sanitizeHarnessProblems } from "./harness-problem.js";
import { isRecord } from "../is-record.js";
import { decisionSchema } from "./decision.js";

/** How many paths a plan may say it touches. */
export const PLAN_TOUCHES = 32;

/** How many unlanded parent task ids a plan may wait on. */
export const PLAN_WAITS_ON = 8;

/** How many choices only the owner can make a plan may leave open. */
export const PLAN_OWNER_QUESTIONS = 6;

/** A choice only the owner can make, as the question that settles it: a parked decision's own fields (decision.ts). */
const planOwnerQuestionSchema = z.strictObject({
  recap: decisionSchema.shape.recap,
  question: decisionSchema.shape.question,
  options: decisionSchema.shape.options,
  recommendation: decisionSchema.shape.recommendation,
});
export type PlanOwnerQuestion = z.infer<typeof planOwnerQuestionSchema>;

/** The owner choices in a saved or unchecked list that read as ones; anything else in it is left out. */
export function readPlanOwnerQuestions(text: string): PlanOwnerQuestion[] {
  try {
    const listed: unknown = JSON.parse(text);
    return (Array.isArray(listed) ? listed : []).flatMap(one => {
      const parsed = planOwnerQuestionSchema.safeParse(one);
      return parsed.success ? [parsed.data] : [];
    });
  } catch {
    return [];
  }
}

/** Strict task id syntax for waitsOn entries (never prose or control characters). */
const PLAN_WAIT_TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** One acceptance criterion: the scope's own shape (scope.ts `AcceptanceCriterion`), `how` advisory and unsigned. */
export const acceptanceCriterionSchema = z.strictObject({
  id: limited("acceptance id", "acceptanceIdBytes").min(1),
  statement: limited("acceptance statement", "acceptanceStatementBytes").min(1),
  how: limited("acceptance how", "acceptanceHowBytes").nullable().optional(),
  evidence: z.array(z.enum(EVIDENCE_KINDS as readonly EvidenceKind[] as [EvidenceKind, ...EvidenceKind[]])).min(1).max(EVIDENCE_KINDS.length),
});

const PLAN_VERSION = 1;

export const planSchema = versioned(PLAN_VERSION, {
  goal: limited("goal", "goal").min(1),
  outOfScope: limited("outOfScope", "goal").nullable().optional(),
  touches: z.array(limited("touch", "planTouch").min(1)).max(PLAN_TOUCHES).optional(),
  acceptance: z.array(acceptanceCriterionSchema).min(1).max(ACCEPTANCE_LIMITS.criteria),
  brief: z.unknown().optional(),
  plan: limited("plan", "planDocumentBytes").min(1),
  amendment: limited("amendment", "planAmendment").nullable().optional(),
  waitsOn: z.array(
    limited("waitsOn task id", "taskRef").min(1).regex(PLAN_WAIT_TASK_ID, { error: "must be a task id: letters, digits, ., _ or -, starting with a letter or digit" }),
  ).max(PLAN_WAITS_ON).optional(),
  /** Owner-only choices this plan still guesses at. Empty says there are none; absent says nothing, and only a person
   * approves such a plan (claim.ts). */
  ownerQuestions: z.array(planOwnerQuestionSchema).max(PLAN_OWNER_QUESTIONS).optional(),
  harnessProblems: z.array(harnessProblemSchema).max(HARNESS_PROBLEMS_MAX).optional(),
});

const checkedPlan = planSchema.extend({ brief: planBriefSchema.optional() });
export type PlanPayload = z.infer<typeof checkedPlan>;

/** What the planner's `--json-schema` is: the plan schema, exactly. */
export const PLAN_MODEL_SCHEMA: Readonly<Record<string, unknown>> = toModelSchema(planSchema);

const PLAN_FIELDS = ["goal", "outOfScope", "touches", "acceptance", "plan", "brief", "amendment", "waitsOn", "ownerQuestions", "harnessProblems"] as const;
const CRITERION_FIELDS = ["id", "statement", "how", "evidence"] as const;

const pick = (body: Record<string, unknown>, fields: readonly string[]) => pickKnown(body, fields);

/**
 * A plan written before plans carried `version` (every plan through 0.9.33), as version 1. The old parser read only
 * the fields it knew and ignored any others, read a null goal, plan or acceptance as missing and null touches as
 * none; this keeps exactly that, so every plan that parsed then parses now. Values themselves are never rewritten.
 */
function upgradeUnversionedPlan(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { version: PLAN_VERSION, ...pick(body, PLAN_FIELDS) };
  for (const field of ["goal", "plan", "touches", "acceptance", "waitsOn"] as const) {
    if (out[field] === null) delete out[field];
  }
  if (Array.isArray(out["acceptance"])) {
    out["acceptance"] = out["acceptance"].map(criterion => (isRecord(criterion) ? pick(criterion, CRITERION_FIELDS) : criterion));
  }
  return out;
}

const PLAN_UPGRADES = { 0: upgradeUnversionedPlan } as const;

/** The payload as version 1, upgraded when it was saved unversioned; null for anything that is not an object. */
export function planPayloadBody(input: unknown): Record<string, unknown> | null {
  if (!isRecord(input)) return null;
  return Object.prototype.hasOwnProperty.call(input, "version") ? input : upgradeUnversionedPlan(input);
}

/** Read a plan payload: version 1 as itself, an unversioned one upgraded, a newer one refused plainly. */
export function readPlanPayload(input: unknown): ContractResult<PlanPayload> {
  if (isRecord(input) && "brief" in input && !planBriefSchema.safeParse(input["brief"]).success) {
    const copy = { ...input };
    delete copy["brief"];
    input = copy;
  }
  if (isRecord(input) && "harnessProblems" in input) {
    const cleanProblems = sanitizeHarnessProblems(input["harnessProblems"]);
    const copy = { ...input };
    if (cleanProblems.length > 0) copy["harnessProblems"] = cleanProblems;
    else delete copy["harnessProblems"];
    input = copy;
  }
  return readVersioned(checkedPlan, input, PLAN_UPGRADES);
}
