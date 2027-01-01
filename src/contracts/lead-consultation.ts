import { z } from "zod";
import type { HandoffBrief } from "../agent-handoff.js";

const id = z.string().min(1).max(128).regex(/^[\w.:-]+$/);
const line = z.string().min(1).max(1000).regex(/\S/);
const lines = z.array(line).max(8);
const participant = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("lead"), leadId: z.string().min(1).max(128), conversationId: id.optional() }),
  z.strictObject({ kind: z.literal("thread"), conversationId: id }),
  z.strictObject({ kind: z.literal("task"), taskId: id }),
]);
export type Participant = z.infer<typeof participant>;
const brief = z.strictObject({
  objective: line, acceptance: lines, constraints: lines, currentState: z.string().max(1500),
  refs: z.array(z.string().min(1).max(240).regex(/^(?!\/)(?!.*\.\.)(?!.*:\/\/)[\w./:#-]+$/)).max(8),
}) satisfies z.ZodType<Pick<HandoffBrief, "objective" | "acceptance" | "constraints" | "currentState" | "refs">>;
const purpose = z.enum(["review", "advise", "continue"]);
const candidateDigest = z.string().regex(/^[0-9a-f]{64}$/);
const link = { taskId: id.optional(), runId: z.int().positive().optional(), resultId: id.optional(), candidateDigest: candidateDigest.optional() };
export const consultationDraft = z.strictObject({
  destination: participant, purpose, brief, requestId: id, ...link,
});
export const consultationRequest = consultationDraft.extend({
  source: participant, depth: z.literal(0).optional(), projectIds: z.array(z.string().min(1)).min(1).optional(),
});
export const consultationReply = z.strictObject({ summary: line, recommendations: lines, candidateDigest: candidateDigest.optional() });
const metadata = {
  name: z.string(), roomTitle: z.string().optional(), policyRevision: z.number(), shared: z.boolean(),
};
const [lead, thread, task] = participant.options;
const endpoint = z.discriminatedUnion("kind", [lead.extend(metadata), thread.extend(metadata), task.extend(metadata)]);
export const consultationRecord = z.strictObject({
  version: z.literal(1), id: z.uuid(), source: endpoint, destination: endpoint, purpose,
  projectIds: z.array(z.string()).min(1), ...link, audienceNote: z.string(), requestedBy: z.string(),
  requestId: id, depth: z.literal(1), expiresAt: z.iso.datetime(), brief,
  status: z.enum(["proposed", "dispatched", "answered", "stale", "revoked", "expired", "declined"]),
  answer: consultationReply.extend({ author: z.string(), answeredAt: z.iso.datetime() }).optional(),
});
export type LeadConsultation = z.infer<typeof consultationRecord>;
