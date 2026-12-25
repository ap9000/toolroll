/**
 * The handoff artifact (`handoff.json`, M6.10): one schema for the machine's own statement of where a finished run
 * left the world — workspace identity, exact base and head, which answered decisions the brief carried, the agent's
 * conclusion and lists, and a freshness stamp a successor proves against the branch. `storeHandoffArtifact` writes it
 * and every reader reads it through `readHandoffArtifact`.
 *
 * The agent's own terminal handoff (`STANDING-ORDERS-DONE-*`, `parseHandoff` in decision.ts) is a different contract;
 * this file records what the machine made of it.
 */

import { z } from "zod";
import { parseContract, readJson, pickKnown, readVersioned, versioned, type ContractResult } from "./contract.js";
import { HARNESS_PROBLEMS_MAX, harnessProblemSchema } from "./harness-problem.js";

export const ROUTE_PHASES = ["plan", "build", "repair", "review"] as const;
const ROUTE_CHOICES = ["recommended", "override", "pinned", "legacy", "fallback"] as const;

/** The sealed route leg the run ran as (v47); absent on handoffs written before routes existed. */
const handoffRouteSchema = z.strictObject({
  digest: z.string(),
  phase: z.enum(ROUTE_PHASES),
  provider: z.string(),
  model: z.string().nullable(),
  chosen: z.enum(ROUTE_CHOICES),
});

export const HANDOFF_VERSION = 1;
export const HANDOFF_RESULT_MAX_TOKENS = 2_000;
/** Conservative 4 chars/token character ceiling matching the 2,000-token conclusion cap. */
export const HANDOFF_RESULT_CONCLUSION_MAX_CHARS = HANDOFF_RESULT_MAX_TOKENS * 4;

const SELF_CHECK_BASE_STATES = ["current", "merged", "conflict", "not-refreshed", "unavailable"] as const;
const SELF_CHECK_STATUSES = ["passed", "failed", "not-run"] as const;

/**
 * The builder's self-check before handoff (builder-self-check.ts). `base`, `main`, `baseState`, `checkStatus`,
 * `checkCommand`, `checkExitCode`, `ran`, `repairAttempted` and `reason` are the machine's facts; `tests` and `notes`
 * are agent-reported display text, never a check.
 */
const handoffSelfCheckSchema = z.strictObject({
  base: z.string(),
  main: z.string().nullable(),
  baseState: z.enum(SELF_CHECK_BASE_STATES),
  checkStatus: z.enum(SELF_CHECK_STATUSES),
  checkCommand: z.string().nullable(),
  checkExitCode: z.int().nullable(),
  ran: z.boolean(),
  repairAttempted: z.boolean(),
  /** The same command ran again without an agent turn. Absent on earlier results. */
  retried: z.boolean().optional(),
  reason: z.string().nullable(),
  tests: z.array(z.strictObject({ command: z.string(), result: z.enum(SELF_CHECK_STATUSES) })),
  notes: z.array(z.string()),
});
export type HandoffSelfCheckRecord = z.infer<typeof handoffSelfCheckSchema>;

const handoffChangeSchema = z.strictObject({
  path: z.string().min(1).max(300),
  summary: z.string().min(1).max(300),
});
export type HandoffChange = z.infer<typeof handoffChangeSchema>;

const handoffVerificationSchema = z.strictObject({
  command: z.string().min(1).max(300),
  status: z.enum(["passed", "failed"]),
  logRef: z.string().max(300),
});
export type HandoffVerification = z.infer<typeof handoffVerificationSchema>;

const handoffFindingReplySchema = z.strictObject({
  findingId: z.int().min(1),
  reply: z.enum(["fixed", "disagree", "question"]),
  sha: z.string().min(7).max(64).optional(),
  reason: z.string().min(1).max(500).optional(),
  file: z.string().min(1).max(300).optional(),
});
export type HandoffFindingReply = z.infer<typeof handoffFindingReplySchema>;

const handoffHeadSchema = z.strictObject({
  branch: z.string().min(1).max(200),
  sha: z.string().min(7).max(64),
});

/**
 * Typed HandoffResult (Wave 2): the structured result returned by a worker run.
 * Builder text here is untrusted for gates: `head` is stamped by Toolroll from git,
 * `artifacts` are store paths (never inlined), and `findingReplies` never close a finding on their own.
 */
export const handoffResultSchema = z.strictObject({
  outcome: z.enum(["succeeded", "failed"]),
  conclusion: z.string().min(1).max(HANDOFF_RESULT_CONCLUSION_MAX_CHARS),
  changes: z.array(handoffChangeSchema).max(64),
  verification: z.array(handoffVerificationSchema).max(32),
  decisions: z.array(z.string().min(1).max(300)).max(20),
  assumptions: z.array(z.string().min(1).max(300)).max(20),
  notDone: z.array(z.string().min(1).max(300)).max(20),
  risks: z.array(z.string().min(1).max(300)).max(20),
  followUps: z.array(z.string().min(1).max(300)).max(20),
  artifacts: z.array(z.string().min(1).max(300)).max(32),
  head: handoffHeadSchema,
  findingReplies: z.array(handoffFindingReplySchema).max(64).optional(),
  /** Root-cause-first audit for bug fixes: one-line root cause and audited sibling surfaces (untrusted agent declaration, never verification). */
  rootCause: z.string().min(1).max(300).optional(),
  checkedSurfaces: z.array(z.string().min(1).max(300)).max(20).optional(),
  /** Machine-recorded self-check on current main before handoff; absent on historical results. */
  selfCheck: handoffSelfCheckSchema.optional(),
  harnessProblems: z.array(harnessProblemSchema).max(HARNESS_PROBLEMS_MAX).optional(),
});
export type HandoffResult = z.infer<typeof handoffResultSchema>;

export const handoffSchema = versioned(HANDOFF_VERSION, {
  taskId: z.string(),
  runId: z.int(),
  provider: z.string(),
  /** v47: the exact model that ran. Absent on handoffs written before routes existed. */
  model: z.string().optional(),
  route: handoffRouteSchema.optional(),
  sessionId: z.string().nullable(),
  branch: z.string(),
  worktree: z.string(),
  base: z.string(),
  head: z.string(),
  outcome: z.enum(["built", "no-change"]),
  committed: z.boolean(),
  /** Decision ids whose answers were in this run's brief — causality, not time. */
  decisionsIncorporated: z.array(z.int()),
  /** The agent's conclusion — agent-reported, and labeled so by its position here. */
  conclusion: z.string(),
  /** The agent's structured lists; absent on handoffs written before they existed, read as none. */
  changes: z.array(z.string()).optional(),
  verification: z.array(z.string()).optional(),
  followUps: z.array(z.string()).optional(),
  /** The agent's report (one-workspace S5): its decisions, assumptions, what it left undone and the risks it sees.
   * Agent-written display text, never a check; absent on handoffs written before they existed, read as not reported. */
  decisions: z.array(z.string()).optional(),
  assumptions: z.array(z.string()).optional(),
  notDone: z.array(z.string()).optional(),
  risks: z.array(z.string()).optional(),
  /** Root-cause-first audit (bug fixes): one-line root cause and audited sibling surfaces; agent declaration, never verification. */
  rootCause: z.string().optional(),
  checkedSurfaces: z.array(z.string()).optional(),
  /** Wave 2 typed HandoffResult. Absent on historical handoffs written before Wave 2. */
  result: handoffResultSchema.optional(),
  /** Absent on handoffs written before the self-check existed (and on roads that never run one), read as not checked. */
  selfCheck: handoffSelfCheckSchema.optional(),
  freshness: z.strictObject({
    stampedAt: z.string(),
    /** A successor proves this against the branch before trusting anything above. */
    currentAsOf: z.string(),
  }),
});

export type HandoffArtifact = z.infer<typeof handoffSchema>;

const HANDOFF_FIELDS = Object.keys(handoffSchema.shape).filter(field => field !== "version");

/**
 * A handoff written before handoffs carried `version` (every handoff through 0.9.34, stamped `schema: 1`), as
 * version 1. The shape is the same; readers then read only the fields they knew and ignored any others, so this keeps
 * exactly the known fields. Anything not stamped `schema: 1` is left as it is, for the schema to refuse by path.
 */
function upgradeSchemaOneHandoff(body: Record<string, unknown>): Record<string, unknown> {
  if (body["schema"] !== 1) return body;
  return pickKnown(body, HANDOFF_FIELDS, { version: HANDOFF_VERSION });
}

const HANDOFF_UPGRADES = { 0: upgradeSchemaOneHandoff } as const;

/** Read a handoff artifact: version 1 as itself, a `schema: 1` one upgraded, a newer one refused plainly. */
export function readHandoffArtifact(input: unknown): ContractResult<HandoffArtifact> {
  return readVersioned(handoffSchema, input, HANDOFF_UPGRADES);
}

/** Read a stored handoff's bytes: JSON first, then the schema. */
export function parseHandoffArtifact(raw: string): ContractResult<HandoffArtifact> {
  return readJson(raw, readHandoffArtifact);
}

/** Validate a typed HandoffResult object against its strict schema. */
export function readHandoffResult(input: unknown): ContractResult<HandoffResult> {
  return parseContract(handoffResultSchema, input);
}
