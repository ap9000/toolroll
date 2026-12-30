import { taskSetup } from "./task-setup.js";
import { z } from "zod";

const words = (max: number) => z.string().min(1).max(max).regex(/^\S(?:[\s\S]*\S)?$/);
const id = z.string().regex(/^[a-z][a-z0-9-]{0,29}$/);
const count = (max: number) => z.int().min(1).max(max);
export const workflowCaps = z.strictObject({
  steps: count(64), parallel: count(8), items: count(32), rounds: count(8),
  runs: count(64), spendMicrousd: count(1_000_000_000), minutes: count(1440),
});
const base = { id, title: words(60) };
const next = { ...base, goesTo: id.optional() };
const crew = z.strictObject({ read: count(10).optional(), post: z.boolean().optional(), waitMinutes: count(1440).optional() });
const work = z.strictObject({
  kind: z.enum(["task", "report"]), agent: words(48), model: words(120), prompt: words(2400),
});
const block = z.discriminatedUnion("kind", [
  work.extend({ ...next, crew: crew.optional() }),
  z.strictObject({ ...next, kind: z.literal("parallel"), jobs: z.array(work).min(2).max(8), crew: crew.optional() }),
  z.strictObject({ ...next, kind: z.literal("fan-out"), from: id, job: work, crew: crew.optional() }),
  z.strictObject({ ...next, kind: z.literal("approval") }),
  z.strictObject({ ...base, kind: z.literal("choose"), options: z.array(z.strictObject({ label: words(40), goesTo: id })).min(2).max(4) }),
  z.strictObject({ ...next, kind: z.literal("repeat"), from: id, until: words(40) }),
]);
export const workflowDraft = z.strictObject({
  preset: z.enum(["new-feature", "bug-fix", "refactor"]), caps: workflowCaps,
  steps: z.array(block).min(1).max(20),
});
export type WorkflowDraft = z.infer<typeof workflowDraft>;
export type WorkflowJob = z.infer<typeof work>;
export type WorkflowBlock = WorkflowDraft["steps"][number];
export const resolvedSetup = taskSetup.extend({
  planningBy: z.enum(["workflow", "project"]).optional(), communicationBy: z.enum(["workflow", "project"]).optional(),
  from: words(160).optional(), summary: z.string().max(240).optional(),
});
export type ResolvedSetup = z.infer<typeof resolvedSetup>;
export const setupSignals = z.array(z.enum(["shared-files", "unclear-scope", "list"])).max(3);
export const alternativeCosts = z.array(z.strictObject({
  planning: z.enum(["preset", "dynamic"]), communication: z.enum(["isolated", "crew"]),
  estimateMicrousd: z.int().nonnegative().max(1_000_000_000).nullable(),
})).max(3);
export const chatSuggestion = z.strictObject({
  reason: words(160).regex(/^[^\r\n]+$/), estimateMicrousd: z.int().nonnegative().max(1_000_000_000).nullable(),
});
export const chatUpdate = z.strictObject({ card: z.int().positive(), enabled: z.boolean(), revision: z.int().nonnegative() });
/** Where outside work came from (task-source.ts): written by Toolroll, never by the Lead. */
const workflowSource = z.strictObject({
  label: z.string().min(1).max(320), verified: z.string().min(1).max(80),
  external: z.strictObject({ id: z.string().max(320).nullable(), url: z.string().max(2000).nullable() }), receipt: z.string().max(200).nullable(),
});
/** An outside item asked for as a workflow: a name and a quotation Toolroll wrote, and the item's source. */
export const importedRequest = z.strictObject({ name: z.string().min(1).max(80), goal: z.string().min(1).max(2000), source: workflowSource });
export type ImportedWorkflow = z.infer<typeof importedRequest>;
export type WorkflowSource = z.infer<typeof workflowSource>;
export const dynamicRequest = z.strictObject({
  /** The outside tasks this draft is known to come from. */
  sources: z.array(workflowSource).max(8).optional(),
  /** The name and goal are an imported item's own (importedRequest): a redraft or a replan keeps them as they are. */
  imported: z.literal(true).optional(),
  chatUpdate: chatUpdate.extend({ estimateMicrousd: chatSuggestion.shape.estimateMicrousd }).optional(),
  setup: resolvedSetup.optional(), signals: setupSignals.optional(), alternatives: alternativeCosts.optional(), reason: words(160).regex(/^[^\r\n]+$/).optional(), draft: workflowDraft, replan: z.int().positive().optional(), generation: z.int().positive().optional(), goal: words(2000), fallback: z.literal(true).optional() });
