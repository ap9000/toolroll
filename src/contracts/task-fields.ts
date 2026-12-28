/** Shared task schemas. Reading a CLI envelope or assignment doesn't need every Lead and gateway tool. */
import { z } from "zod";
import { TEXT_LIMITS, type TextLimitKey } from "../text-limits.js";

export const text = (key: TextLimitKey) => z.string().max(TEXT_LIMITS[key]);
/** A task as a tool names it: its id. */
export const taskRef = z.string().min(1).max(TEXT_LIMITS.taskRef);

/** Task states a list filters by. */
export const LISTED_TASK_STATES = ["queued", "running", "done", "failed", "cancelled"] as const;

// Output building blocks, shared with the CLI and gateway contracts.
export const str = z.string();
export const int = z.number().int();

export const taskNowSchema = z.object({
  text: str.max(140), tone: z.enum(["needs", "failed", "done", "working", "neutral"]),
  state: z.enum(["queued", "starting", "running", "blocked", "waiting-you", "paused", "stopping", "done", "failed", "stopped"]),
  reason: z.object({ code: str, text: str.max(120), since: str, on: str.optional() }),
  activeStepAt: str.optional(),
  plan: z.object({ done: int, total: int, summary: str.optional(), active: str.optional(), index: int.optional(),
    items: z.array(z.object({ text: str.max(120), status: z.enum(["todo", "active", "done"]) })).max(12) }).nullable(),
  helpers: z.object({ active: int.nullable() }), lastSignalAt: str, step: str.optional(), changedFiles: int.optional(), fileOverlap: str.optional(),
});
export const list = z.array(z.unknown());
export const nullable = <T extends z.ZodType>(schema: T) => schema.nullable();
export const rows = <S extends z.ZodRawShape>(shape: S) => z.array(z.looseObject(shape));

export const projectPath = text("projectPath").min(1);
const consumer = z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9-]{0,63}$/, { error: "must be a stable consumer name: lowercase letters, digits and hyphens" });
export const limit = (most: number) => z.int().min(1).max(most);

/** The assignment tools, by the operation `toolroll assignment` names them. */
export const ASSIGNMENT_INPUTS = {
  show: z.strictObject({ ref: taskRef }),
  updates: z.strictObject({ after: z.int().min(0).optional(), limit: limit(100).optional() }),
  claim: z.strictObject({ ref: taskRef }),
  check: z.strictObject({ ref: taskRef, digest: z.string().min(64).max(64).regex(/^[a-f0-9]{64}$/, { error: "must be the exact 64-character receipt digest from assignment show" }) }),
  brief: z.strictObject({ repo: projectPath.optional(), limit: limit(25).optional() }),
  inbox: z.strictObject({ consumer, limit: limit(100).optional() }),
  ack: z.strictObject({ consumer, batchId: z.string().min(32).max(32).regex(/^[a-f0-9]{32}$/, { error: "must be the exact batchId from assignment inbox" }) }),
} as const;
export type AssignmentOperation = keyof typeof ASSIGNMENT_INPUTS;
export type AssignmentInput<O extends AssignmentOperation> = z.infer<(typeof ASSIGNMENT_INPUTS)[O]>;
