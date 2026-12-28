/**
 * The MCP gateway's tools (docs/plans/zod-revamp.md, item 5; docs/mcp-gateway-spec.md): one input schema per tool and
 * one output schema for what each returns. The input schema is the `inputSchema` tools/list advertises and the check
 * a call is read with before its handler runs (mcp.ts): a call it refuses is a JSON-RPC InvalidParams error naming each
 * path, never a tool refusal. The assignment tools' schemas are also what `toolroll assignment` reads its flags with
 * (assignment-adapters.ts), so the CLI and the gateway take exactly the same arguments.
 *
 * A coordinator names a project by its path and a task by `ref`; the lead's tools (lead-tools.ts) say r1 and `task`.
 * Output schemas describe a result's top level: checked in tests, logged when a result disagrees, never a refusal.
 */

import { CANVAS_INPUTS, CANVAS_OUTPUTS } from "./canvas.js";
import { z } from "zod";
import { envelopeSchema } from "./cli.js";
import { catchUpOutput, CODE_MAP_VIEWS, codeMapOutput, decisionOutput, decisionsOutput, int, list, LISTED_TASK_STATES, queueColumnsOutput, recapOutput, repositoryContextOutput, rows, scopeText, str, taskRef as ref, text, touches } from "./lead-tools.js";
import { ASSIGNMENT_INPUTS, limit, projectPath } from "./task-fields.js";

const gatewayRepo = text("gatewayRepo").min(1);
const thread = z.string().regex(/^[0-9a-f]{32}$/);

/** Reads of the credential holder's own Direct Chats. Only the local stdio server offers them (mcp-threads.ts). */
export const THREAD_TOOLS = ["list_threads", "read_thread", "search_threads", "wait_thread"] as const;
export type ThreadTool = (typeof THREAD_TOOLS)[number];

export const GATEWAY_TOOL_INPUTS = {
  get_project_context: z.strictObject({ repo: projectPath, query: text("contextQuery").min(1), mode: z.enum(["search", "impact"]).optional() }),
  get_code_map: z.strictObject({ repo: projectPath, version: z.int().min(1).optional(), view: z.enum(CODE_MAP_VIEWS), id: text("projectPath").optional(), query: text("contextQuery").optional(), cursor: z.string().max(40).optional() }),
  ...CANVAS_INPUTS,
  get_assignment: ASSIGNMENT_INPUTS.show,
  list_assignment_updates: ASSIGNMENT_INPUTS.updates,
  claim_assignment: ASSIGNMENT_INPUTS.claim,
  acknowledge_assignment: ASSIGNMENT_INPUTS.check,
  get_assignment_brief: ASSIGNMENT_INPUTS.brief,
  get_assignment_inbox: ASSIGNMENT_INPUTS.inbox,
  acknowledge_assignment_delivery: ASSIGNMENT_INPUTS.ack,
  status: z.strictObject({}),
  list_tasks: z.strictObject({ state: z.enum(LISTED_TASK_STATES).optional(), repo: text("gatewayRepo").optional(), cursor: z.int().min(0).optional(), limit: limit(50).optional() }),
  get_task: z.strictObject({ ref }),
  list_repos: z.strictObject({}),
  recap: z.strictObject({ since: text("recapSince").optional() }),
  list_decisions: z.strictObject({}),
  queue: z.strictObject({ repo: gatewayRepo }),
  get_decision: z.strictObject({ decision: z.int().min(1) }),
  propose_next: z.strictObject({ ref }),
  propose_reserve: z.strictObject({ ref, worker: text("workerName").nullable() }),
  propose_hold: z.strictObject({ ref, reason: text("proposalReason") }),
  propose_unhold: z.strictObject({ ref }),
  propose_scope: z.strictObject({ ref, goal: scopeText, not: scopeText.optional(), touches: touches.optional() }),
  propose_cancel: z.strictObject({ ref, reason: text("proposalReason") }),
  propose_answer: z.strictObject({ decision: z.int().min(1), option: text("answerOption").min(1), rationale: text("answerRationale") }),
  get_contract: z.strictObject({}),
  file_proposal: z.strictObject({
    repo: gatewayRepo, title: text("taskTitle").min(1), intent: scopeText.optional(), idempotency_key: text("idempotencyKey").min(8),
    deliverable: z.enum(["branch", "report"]).optional(),
  }),
  get_roadmap_schema: z.strictObject({ board: z.string().max(80).optional() }),
  list_roadmap: z.strictObject({
    board: z.string().max(80).optional(), repo: text("gatewayRepo").optional(), column: z.string().max(64).optional(),
    where: z.array(z.string().max(65)).max(8).optional(), q: z.string().max(120).optional(), limit: limit(20).optional(),
  }),
  get_roadmap_item: z.strictObject({ id: z.string().regex(/^rm-[1-9][0-9]{0,9}$/) }),
  file_roadmap_item: z.strictObject({
    repo: gatewayRepo, board: z.string().max(80).optional(), schema: z.string().max(40).optional(),
    title: z.string().min(1).max(200), body: z.string().max(8_000).optional(),
    priority: z.int().min(0).max(3).optional(), labels: z.array(z.string().max(65)).max(16).optional(),
    fields: z.object({}).catchall(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
    dedupe_key: z.string().max(120).optional(), idempotency_key: text("idempotencyKey").min(8),
  }),
  search_memory: z.strictObject({
    query: text("contextQuery").min(1),
    repo: text("gatewayRepo").optional(),
    category: z.enum(["all", "decision", "lesson", "instruction", "reference"]).optional(),
    limit: limit(50).optional(),
  }),
  list_memory_decisions: z.strictObject({
    repo: text("gatewayRepo").optional(),
    status: z.enum(["active", "superseded", "retired", "all"]).optional(),
    include_history: z.boolean().optional(),
    limit: limit(100).optional(),
  }),
  list_threads: z.strictObject({ repo: gatewayRepo.optional(), limit: limit(20).optional(), cursor: z.string().regex(/^[0-9TZ:.-]{20,30}_[0-9a-f]{32}$/).optional() }),
  read_thread: z.strictObject({ thread, limit: limit(20).optional(), cursor: z.int().min(1).optional() }),
  search_threads: z.strictObject({ query: text("contextQuery").min(1), limit: limit(20).optional(), cursor: z.int().min(1).max(100).optional() }),
  wait_thread: z.strictObject({ thread, since: z.string().regex(/^[0-9a-f]{16}$/).optional(), timeout_seconds: z.int().min(1).max(50).optional() }),
} as const;

/** How a coordinator reaches the tools tools/list doesn't name (mcp-lookup.ts). */
const callOther = z.strictObject({ name: z.string().min(1).max(64), arguments: z.object({}).catchall(z.unknown()).optional() });
export const GATEWAY_LOOKUP_INPUTS = {
  find_tools: z.strictObject({ query: z.string().min(1).max(200) }),
  call_read_tool: callOther,
  call_write_tool: callOther,
} as const;

export type GatewayToolName = keyof typeof GATEWAY_TOOL_INPUTS;
export type GatewayToolInput<N extends GatewayToolName> = z.infer<(typeof GATEWAY_TOOL_INPUTS)[N]>;

// ------------------------------------------------------------- outputs

const proposed = z.looseObject({ proposal: int, kind: z.enum(["next", "reserve", "hold", "unhold", "scope", "cancel", "answer"]), awaiting: str });

const threadRow = { thread: str, title: str, repo: str, agent: str, running: z.boolean(), status: str, changedFiles: int, updatedAt: str };

/** One assignment (assignment.ts `AssignmentSnapshot`). */
const assignmentOutput = z.looseObject({ version: z.literal(1), rootId: str, activeTaskId: str, title: str, state: str, detail: str, attention: z.array(str) });

export const GATEWAY_TOOL_OUTPUTS = {
  get_project_context: repositoryContextOutput,
  get_code_map: codeMapOutput,
  ...CANVAS_OUTPUTS,
  get_assignment: assignmentOutput,
  list_assignment_updates: z.looseObject({ events: list, nextCursor: int, hasMore: z.boolean() }),
  claim_assignment: assignmentOutput,
  acknowledge_assignment: assignmentOutput,
  get_assignment_brief: catchUpOutput,
  get_assignment_inbox: z.looseObject({ batch: z.looseObject({ id: str.nullable(), consumer: str, events: list, hasMore: z.boolean() }) }),
  acknowledge_assignment_delivery: z.looseObject({ alreadyAcknowledged: z.boolean() }),
  status: z.looseObject({ waitsOnYou: int, waits: z.looseObject({ approvals: int, questions: int, incidents: int, picks: int }) }),
  list_tasks: z.looseObject({ tasks: list }),
  get_task: z.looseObject({ ref: str }),
  list_repos: z.looseObject({ repos: rows({ repo: str, mode: str }) }),
  recap: recapOutput,
  list_decisions: decisionsOutput,
  queue: z.looseObject({ repo: str, ...queueColumnsOutput }),
  get_decision: decisionOutput,
  propose_next: proposed,
  propose_reserve: proposed,
  propose_hold: proposed,
  propose_unhold: proposed,
  propose_scope: proposed,
  propose_cancel: proposed,
  propose_answer: proposed,
  get_contract: z.looseObject({ contract: str }),
  file_proposal: z.looseObject({ ref: str, replayed: z.boolean(), admission: str }),
  get_roadmap_schema: z.looseObject({ board: z.looseObject({ id: str, name: str, agentInboxColumnId: str }), columns: list, schemas: list }),
  list_roadmap: z.looseObject({ boardId: str, columns: list, totalCount: int, notice: str }),
  get_roadmap_item: z.looseObject({ item: z.looseObject({ id: str, title: str, columnId: str }), notice: str }),
  file_roadmap_item: z.looseObject({ itemId: str, itemVersion: int, columnId: str, replayed: z.boolean(), provenance: str }),
  search_memory: z.looseObject({
    hits: rows({ kind: str, ref: str, repo: str, title: str, snippet: str }),
    truncated: z.boolean().optional(),
    notice: str,
  }),
  list_memory_decisions: z.looseObject({
    decisions: rows({ id: int, repo: str, claim: str, why: str, status: str, decidedBy: str, decidedAt: str }),
    superseded: list,
    notice: str,
  }),
  list_threads: z.looseObject({ notice: str, threads: rows(threadRow), nextCursor: str.nullable() }),
  read_thread: z.looseObject({ ...threadRow, notice: str, change: str, nextCursor: int.nullable(),
    turns: rows({ turn: str, seq: int, status: str, prompt: str, reply: str, secretRequest: z.enum(["waiting", "answered", "declined", "expired"]).optional() }) }),
  search_threads: z.looseObject({ notice: str, hits: rows({ thread: str, title: str, repo: str, matched: str, snippet: str }), nextCursor: int.nullable() }),
  wait_thread: z.looseObject({ thread: str, woke: z.enum(["changed", "finished", "timeout"]), running: z.boolean(), status: str, change: str }),
} as const satisfies Record<GatewayToolName, z.ZodType>;

// ------------------------------------------------------------- a person's tools

/**
 * The tools a PERSON's API token sees over the HTTP gateway (mcp-person.ts). Each call becomes the exact `toolroll`
 * command line the same person could type, run on the server under their own principal (operate.ts `runOperateAs`):
 * the command's own authorization, project grants and attribution apply, and its `--json` envelope is the answer.
 * Some reads keep the coordinator's names and arguments; the rest are new. Every value that lands in a command line
 * may not begin with "-", so an argument can never be read as a flag.
 */
const notFlag = <T extends z.ZodString>(schema: T) => schema.regex(/^[^-]/, { error: "must not begin with -" });
const taskRef = notFlag(ref);
const runId = z.int().min(1);

export const PERSON_TOOL_INPUTS = {
  status: GATEWAY_TOOL_INPUTS.status,
  list_tasks: GATEWAY_TOOL_INPUTS.list_tasks,
  ...CANVAS_INPUTS,
  task_show: z.strictObject({ ref: taskRef }),
  task_review: z.strictObject({ ref: taskRef, run: runId.optional(), all: z.boolean().optional() }),
  review_findings: z.strictObject({ run: runId }),
  file_task: z.strictObject({
    repo: notFlag(gatewayRepo), title: notFlag(text("taskTitle").min(1)), idempotency_key: notFlag(text("idempotencyKey").min(8)),
    deliverable: z.enum(["branch", "report"]).optional(),
  }),
  roadmap_schema: z.strictObject({ board: notFlag(z.string().min(1).max(80)).optional() }),
  roadmap_list: z.strictObject({
    board: notFlag(z.string().min(1).max(80)).optional(), repo: notFlag(gatewayRepo).optional(),
    column: notFlag(z.string().min(1).max(64)).optional(), where: z.array(notFlag(z.string().min(1).max(65))).max(8).optional(),
    q: notFlag(z.string().min(1).max(120)).optional(), limit: limit(20).optional(),
  }),
  roadmap_show: z.strictObject({ id: notFlag(z.string().regex(/^rm-[1-9][0-9]{0,9}$/)) }),
  roadmap_events: z.strictObject({
    board: notFlag(z.string().min(1).max(80)).optional(), since: z.int().min(0).optional(),
    column: notFlag(z.string().min(1).max(64)).optional(), where: z.array(notFlag(z.string().min(1).max(65))).max(8).optional(),
    limit: limit(100).optional(),
  }),
  roadmap_add: z.strictObject({
    title: notFlag(z.string().min(1).max(200)), repo: notFlag(gatewayRepo).optional(),
    board: notFlag(z.string().min(1).max(80)).optional(), schema: notFlag(z.string().min(1).max(40)).optional(),
    body: notFlag(z.string().min(1).max(8_000)).optional(), priority: z.int().min(0).max(3).optional(),
    labels: z.array(notFlag(z.string().min(1).max(65))).max(16).optional(),
    fields: z.object({}).catchall(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
    idempotency_key: notFlag(text("idempotencyKey").min(1)),
  }),
  roadmap_label: z.strictObject({
    id: notFlag(z.string().regex(/^rm-[1-9][0-9]{0,9}$/)),
    add: z.array(notFlag(z.string().min(1).max(65))).max(16).optional(),
    remove: z.array(notFlag(z.string().min(1).max(65))).max(16).optional(),
  }),
} as const;

export type PersonToolName = keyof typeof PERSON_TOOL_INPUTS;
export type PersonToolInput<N extends PersonToolName> = z.infer<(typeof PERSON_TOOL_INPUTS)[N]>;

/** The command's `--json` envelope (contracts/cli.ts); a refusal is `ok: false` with its stable reason. */
const envelope = envelopeSchema;
export const PERSON_TOOL_OUTPUTS = {
  status: envelope,
  list_tasks: envelope,
  canvas_list_screens: envelope,
  canvas_read_pins: envelope,
  task_show: envelope,
  task_review: envelope,
  review_findings: envelope,
  file_task: envelope.extend({ id: str.optional() }),
  roadmap_schema: envelope,
  roadmap_list: envelope,
  roadmap_show: envelope,
  roadmap_events: envelope,
  roadmap_add: envelope,
  roadmap_label: envelope,
} as const satisfies Record<PersonToolName, z.ZodType>;
