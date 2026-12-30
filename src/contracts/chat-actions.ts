/**
 * Shared chat actions (chat-actions.ts): one schema for each action's data — what the lead proposes and what a saved
 * proposal carries after `prepareSharedAction` has checked and rewritten it — and one for the saved proposal itself.
 * The allowed fields (`CHAT_ACTION_FIELDS`) and the request types are derived from these; what JSON Schema can't say
 * (credentials and control characters in text, each field's length, a zone or option that exists, who may act) runs
 * in `prepareSharedAction` after parsing, with its own named refusal.
 *
 * A flow drawing, trigger or script inside a request is read by its own contract (flows.ts `validateFlowDefinition`,
 * flow-triggers.ts `validateTriggerConfig`, flow-scripts.ts `validateScript`) when the action is prepared, in every
 * vocabulary those accept; here it is only "a value".
 */

import { z } from "zod";
import { setupEvidence } from "./task-setup.js";
import { parseContract, pickKnown, readVersioned, versioned, type ContractIssue, type ContractResult } from "./contract.js";

/** An id the store minted: a positive safe integer. */
const id = z.int().min(1);
const words = z.string();
/** A drawing, trigger or script: read by its own contract when the action is prepared. */
const nested = z.unknown();
const skillFile = z.strictObject({ path: z.string(), base64: z.string() });
/** An object whose keys its own reader knows (a script draft, an action's staleness fence). */
const anyObject = z.object({}).catchall(z.unknown());
const handoffModeAction = z.enum(["investigate", "fix", "build", "refactor", "review"]);
const handoffBoundariesAction = z.strictObject({
  ownsPaths: z.array(words).optional(),
  doNotTouch: z.array(words).optional(),
});
const handoffIntentAction = z.strictObject({
  userWords: words.nullable().optional(),
  objective: words.optional(),
  mode: handoffModeAction.optional(),
  acceptance: z.array(words).optional(),
  constraints: z.array(words).optional(),
  decisions: z.array(z.strictObject({ what: words, why: words })).optional(),
  rejected: z.array(z.strictObject({ approach: words, why: words })).optional(),
  relevantFiles: z.array(z.strictObject({ path: words, why: words })).optional(),
  currentState: words.optional(),
  boundaries: handoffBoundariesAction.optional(),
  budget: z.strictObject({ minutes: z.int().min(1).max(240).optional(), effort: z.enum(["low", "medium", "high"]).optional() }).optional(),
  refs: z.array(words).optional(),
});

/**
 * Each action's data, field order as the lead reads it in `get_actions`. Fields a branch ignores or reads through
 * its own validator stay unknown: 0.9.36 accepted null and other non-string values there. Preparation still checks
 * the selected branch and saves the same request bytes. No schema defaults or coercion may change its stamp.
 */
export const chatActionRequestSchemas = {
  plugin_install: z.strictObject({ repo: words, url: words }),
  skill_import: z.strictObject({ repo: words, content: words.optional(), files: z.array(skillFile).optional() }),
  skill_enable: z.strictObject({ repo: words, version: words }),
  skill_disable: z.strictObject({ repo: words, version: words }),
  skill_restore: z.strictObject({ repo: words, restore: id }),
  skill_test: z.strictObject({ repo: words, version: words, sample: words, nonce: words }),
  knowledge_instructions: z.strictObject({ repo: words, instructions: words.optional() }),
  knowledge_save: z.strictObject({ repo: words, title: words, content: words, id: words.optional() }),
  knowledge_remove: z.strictObject({ repo: words, id: words }),
  knowledge_restore: z.strictObject({ repo: words, restore: id }),
  tool_add: z.strictObject({
    repo: words, catalog: z.unknown().optional(), name: z.unknown().optional(), command: z.unknown().optional(), args: z.unknown().optional(),
    url: z.unknown().optional(), secrets: z.unknown().optional(), about: z.unknown().optional(),
  }),
  tool_remove: z.strictObject({ repo: words, name: words }),
  flow_create: z.strictObject({ repo: words, name: words, definition: nested, trigger: nested.optional() }),
  flow_starter: z.strictObject({ repo: words, starter: words }),
  // Lead fan-out (docs/plans/lead-fan-out.md): N tasks under one brief, one yes.
  sweep_cancel_rest: z.strictObject({ sweep: id }),
  crew_enable: z.strictObject({ ...setupEvidence.shape, board:id.optional(), sweep:id.optional(),
    reason:setupEvidence.shape.reason.unwrap(), signals:setupEvidence.shape.signals.unwrap() }),
  sweep_file: z.strictObject({ ...setupEvidence.shape, communication: z.enum(["crew","isolated"]).optional(), repo: words, title: words, brief: words, items: z.array(z.strictObject({ title: words, item: words })).min(2).max(20),
    acceptance: z.array(z.unknown()).min(1), maxParallel: z.number().int().min(1).max(8) }),
  flow_edit: z.strictObject({ flow: id, name: words.optional(), definition: nested.optional() }),
  flow_card_add: z.strictObject({ flow: id, title: words, description: z.unknown().optional(), zone: words.optional() }),
  flow_card_move: z.strictObject({ card: id, zone: words }),
  flow_card_approve: z.strictObject({ card: id, note: words.optional() }),
  flow_card_send_back: z.strictObject({ card: id, note: words.optional() }),
  /** An option by its number (from 1), or a reply that becomes the note. */
  flow_card_choose: z.strictObject({ card: id, choice: z.int().nullable().optional(), note: z.unknown().optional() }),
  flow_card_cancel: z.strictObject({ card: id }),
  flow_card_comment: z.strictObject({ card: id, note: words }),
  flow_card_assign: z.strictObject({ card: id, owner: words.nullable().optional() }),
  flow_card_watch: z.strictObject({ card: id, watching: z.unknown().optional() }),
  flow_script_save: z.strictObject({ repo: words, script: anyObject }),
  flow_trigger_add: z.strictObject({ flow: id, trigger: nested }),
  flow_trigger_pause: z.strictObject({ trigger: id }),
  flow_trigger_resume: z.strictObject({ trigger: id }),
  flow_trigger_remove: z.strictObject({ trigger: id }),
  /** Browser use in the flow's script zones (flow-browser.ts): allowing it takes the person's own password in the secure screen. */
  flow_browser: z.strictObject({ flow: id }),
  flow_browser_off: z.strictObject({ flow: id }),
  subagent_create: z.strictObject({ repo: words, template: z.unknown().optional(), name: z.unknown().optional(), soul: z.unknown().optional() }),
  subagent_soul: z.strictObject({ subagent: id, soul: words }),
  subagent_state: z.strictObject({ subagent: id, state: z.enum(["active", "paused", "removed"]) }),
  subagent_note: z.strictObject({ subagent: id, note: words }),
  /** D5: the lead delegates — "ask Rosa to …" — as a card on the subagent's desk. */
  subagent_ask: z.strictObject({ subagent: id, text: words }),
  subagent_answer: z.strictObject({ question: id, choice: z.unknown().optional(), text: z.unknown().optional() }),
  subagent_tools: z.strictObject({
    subagent: id, tool: words, change: z.enum(["grant", "revoke", "rule"]), action: z.unknown().optional(), use: z.unknown().optional(),
    limitField: z.unknown().optional(), limitOver: z.unknown().optional(), undoWith: z.unknown().optional(),
  }),
  subagent_memory: z.strictObject({ subagent: id, memory: id, change: z.enum(["edit", "forget"]), text: z.unknown().optional() }),
  subagent_routine: z.strictObject({ subagent: id, change: z.enum(["add", "remove"]), routine: z.unknown().optional(), schedule: z.unknown().optional(), text: z.unknown().optional() }),
  subagent_undo: z.strictObject({ subagent: id, call: id }),
  kit_setup: z.strictObject({ repo: words, kit: words }),
  decision_record: z.strictObject({ repo: words, claim: words, why: words, supersedes: id.optional(), source: words.optional() }),
  decision_retire: z.strictObject({ repo: words, decision: id, reason: words }),
  // Results routing: Not now on a suggested cheaper model (accepting stays in Settings → Models, behind a step-up).
  suggestion_not_now: z.strictObject({ repo: words, suggestion: words }),
  // Slice 3: stopping a trial (starting one stays in Settings → Models, behind a step-up).
  trial_stop: z.strictObject({ repo: words, trial: id }),
  code_map_switch: z.strictObject({ repo: words, on: z.boolean() }),
  // Chat and console parity (docs/plans/toolroll-cards.md): each runs the console's own write.
  mode_revoke: z.strictObject({ repo: words }),
  provider_resume: z.strictObject({ provider: words }),
  worker_note: z.strictObject({ runner: words, note: words }),
  lead_identity: z.strictObject({ name: words, persona: words }),
  task_archive: z.strictObject({ task: words, reason: words.optional() }),
  task_restore: z.strictObject({ task: words }),
  task_move_to_roadmap: z.strictObject({ task: words, item: words.optional(), reason: words.optional() }),
  flow_archive: z.strictObject({ flow: id }),
  flow_unattended_off: z.strictObject({ flow: id }),
  incident_resolve: z.strictObject({ incident: id }),
  // Follow-through: send a finding to the task that owns the code. Text is checked and cleaned when the card is made.
  finding_send: z.strictObject({ task: words, summary: words.optional(), file: words.optional(), line: z.int().min(1).optional(), pointer: words.optional(), run: id.optional() }),
  finding_resend: z.strictObject({ finding: id }),
  task_reopen: z.strictObject({ task: words }),
  revision_accept: z.strictObject({ task: words, revision: id.optional() }),
  revision_reject: z.strictObject({ task: words, revision: id.optional() }),
  flow_unattended: z.strictObject({ flow: id, days: z.int().min(1), budget: words.optional(), runs: words.optional(), include: z.array(id).optional() }),
  /** `note`: the person's own sentence, needed to accept a lesson note and never taken for anything else. */
  memory_decide: z.strictObject({ repo: words, proposal: id, decision: z.enum(["accept", "reject"]), note: words.optional() }),
  /** A lesson from reviews, by its number: accept puts it in use, reject turns it off. */
  lesson_decide: z.strictObject({ repo: words, proposal: id.optional(), decision: z.enum(["accept", "reject"]).optional(), task: words.optional(), on: z.literal(false).optional() }),
  /** The line, and (from 1) the line it replaces; 0 or none adds it. */
  lead_about_you: z.strictObject({ line: words, replaces: z.int().min(0).optional() }),
  scope_approve: z.strictObject({ task: words }),
  result_accept: z.strictObject({ task: words, run: id }),
  task_cancel: z.strictObject({ task: words }),
  task_resume: z.strictObject({ task: words, run: id }),
  /** One-step start from chat: the project and the preview the lead's turn loop prepared (never the model's id). */
  task_start: z.strictObject({ repo: words, preview: words }),
  direct_chat_start: z.strictObject({ repo: words, prompt: words, provider: words, model: words, effort: words.nullable().optional() }),
  release_start: z.strictObject({ repo: words, version: words.optional(), branch: words.optional(), full: z.boolean().optional() }),
  roadmap_update: z.strictObject({
    item: words,
    title: words.optional(),
    body: words.optional(),
    priority: z.int().min(0).max(3).optional(),
    dueAt: words.nullable().optional(),
    labelsAdd: z.array(words).max(16).optional(),
    labelsRemove: z.array(words).max(16).optional(),
    fields: z.object({}).catchall(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
  }),
  roadmap_promote: z.strictObject({
    item: words,
    repo: words,
    title: words.optional(),
    goal: words.optional(),
    planning: z.enum(["auto", "required", "skip"]).optional(),
    deliverable: z.enum(["branch", "report"]).optional(),
    checks: z.enum(["full", "quick", "off"]).nullable().optional(),
    builder: words.optional(),
    reviewer: words.optional(),
    allowAdditionalTask: z.boolean().optional(),
  }),
  direct_chat_reply: z.strictObject({ repo: words, chat: words, prompt: words }),
  direct_chat_promote: z.strictObject({ repo: words, chat: words, title: words, goal: words, planning: z.enum(["auto", "required", "skip"]).optional() }),
  direct_chat_ship: z.strictObject({ repo: words, chat: words, mode: z.enum(["ship", "keep-branch"]).optional(), title: words.optional(), goal: words.optional() }),
  task_handoff: z.strictObject({ task: words, toAgent: words, toModel: words.optional(), note: words.optional(), handoffIntent: handoffIntentAction.optional() }),
  workflow_orchestrate: z.strictObject({
    repo: words,
    title: words,
    mode: z.enum(["sequential", "parallel"]),
    goal: words,
    steps: z.array(z.strictObject({
      title: words,
      agent: words,
      model: words.optional(),
      role: z.enum(["build", "review", "test", "research"]).optional(),
      mode: handoffModeAction.optional(),
      instructions: words,
      handoffFromPrevious: z.boolean().optional(),
      constraints: z.array(words).optional(),
      boundaries: handoffBoundariesAction.optional(),
      refs: z.array(words).optional(),
    })).min(2).max(8),
    acceptance: z.array(z.unknown()).optional(),
    handoffIntent: handoffIntentAction.optional(),
  }),
} as const;

export type ChatActionOperation = keyof typeof chatActionRequestSchemas;
export const CHAT_ACTION_OPERATIONS = Object.keys(chatActionRequestSchemas) as [ChatActionOperation, ...ChatActionOperation[]];

/** The fields each action takes, from its schema. */
export const CHAT_ACTION_FIELDS = Object.fromEntries(
  CHAT_ACTION_OPERATIONS.map(operation => [operation, Object.keys(chatActionRequestSchemas[operation].shape)]),
) as unknown as Record<ChatActionOperation, readonly string[]>;

const isOperation = (value: unknown): value is ChatActionOperation => typeof value === "string" && Object.hasOwn(chatActionRequestSchemas, value);

/** One action's data, refused by path (`card: required`, `payload: unknown key 'cards' (did you mean card?)`). */
export function readChatActionRequest(operation: ChatActionOperation, input: unknown): ContractResult<Record<string, unknown>> {
  const request = parseContract(chatActionRequestSchemas[operation] as z.ZodType<Record<string, unknown>>, input);
  if (request.ok && operation === "lesson_decide") {
    const { on, proposal, decision, task } = request.value;
    if (on === false ? proposal !== undefined || decision !== undefined || task !== undefined
      : proposal === undefined || decision === undefined || (task !== undefined && decision !== "reject"))
      return { ok: false, issues: [{ path: "payload", kind: "bad-value", line: "payload: choose one lesson or turn off lessons for the project" }] };
  }
  return request;
}

export const SHARED_ACTION_VERSION = 1;

/**
 * A prepared action as a proposal saves it: the action, its checked request, the project, the card's title and
 * terms, the stamp that proves nothing changed before it is confirmed, and the state the stamp was taken over (each
 * action's own staleness fence, read back only by that action).
 */
export const sharedActionSchema = versioned(SHARED_ACTION_VERSION, {
  operation: z.enum(CHAT_ACTION_OPERATIONS),
  request: anyObject,
  repo: z.string(),
  title: z.string(),
  terms: z.array(z.string()),
  stamp: z.string(),
  state: anyObject,
});

export type SharedAction = z.infer<typeof sharedActionSchema>;

const SHARED_ACTION_FIELDS = Object.keys(sharedActionSchema.shape).filter(field => field !== "version");

/**
 * A proposal saved before it carried `version` (every one through 0.9.36), as version 1. Its reader took the fields
 * it knew and passed any others through unread, so this keeps exactly the known fields.
 */
function upgradeUnversionedSharedAction(body: Record<string, unknown>): Record<string, unknown> {
  return pickKnown(body, SHARED_ACTION_FIELDS, { version: SHARED_ACTION_VERSION }, true);
}

const SHARED_ACTION_UPGRADES = { 0: upgradeUnversionedSharedAction } as const;

const under = (prefix: string, issues: readonly ContractIssue[]): ContractIssue[] =>
  issues.map(issue => {
    const path = issue.path === "payload" ? prefix : `${prefix}.${issue.path}`;
    return { ...issue, path, line: `${path}${issue.line.slice(issue.path.length)}` };
  });

/** Legacy readers checked only the envelope. Confirmation still prepares the request again before acting. */
/**
 * D5 (schema v117): a subagent action was a "teammate_…" one, naming its "teammate", before. A saved card reads in today's
 * words, so a conversation's history still shows it; its stamp was made over the old words, so confirming it asks for
 * a fresh proposal, as any card drafted before a change does.
 */
function legacySubagentAction(input: unknown): unknown {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return input;
  const row = input as Record<string, unknown>;
  if (typeof row["operation"] !== "string" || !row["operation"].startsWith("teammate_")) return input;
  const renamed = (value: unknown) => value === null || typeof value !== "object" || Array.isArray(value) ? value
    : Object.fromEntries(Object.entries(value).map(([key, one]) => [key === "teammate" ? "subagent" : key, one]));
  return { ...row, operation: `subagent_${row["operation"].slice("teammate_".length)}`, request: renamed(row["request"]), ...(Object.hasOwn(row, "state") ? { state: renamed(row["state"]) } : {}) };
}

export function readSharedAction(given: unknown): ContractResult<SharedAction> {
  const input = legacySubagentAction(given);
  const read = readVersioned(sharedActionSchema, input, SHARED_ACTION_UPGRADES);
  if (!read.ok) return read;
  if (!isOperation(read.value.operation)) return { ok: false, issues: [{ path: "operation", kind: "bad-value", line: "operation: not an action" }] };
  if (!Object.hasOwn(input as object, "version") || (input as Record<string, unknown>)["version"] === 0) return read;
  const request = readChatActionRequest(read.value.operation, read.value.request);
  return request.ok ? read : { ok: false, issues: under("request", request.issues) };
}
