import { z } from "zod";

const version = z.string().regex(/^[a-f0-9]{64}$/);
export const stepCursor = z.strictObject({ version, offset: z.int().positive() });
export const stepPin = z.strictObject({
  flow: z.int().positive(), card: z.int().positive(), entry: z.int().positive(),
  step: z.string().min(1).max(33), version,
});
export type StepAction =
  | { method: "task.stop"; tier: "none"; task: string; run: number }
  | { method: "task.requeue"; tier: "session"; act: "retry"; task: string; run: number; digest: string }
  | { method: "task.ship"; tier: "session"; act: "ship"; task: string; run: number; pr: number }
  | { method: "flow.card.decide"; tier: "session"; act: "flow.decide" }
  | { method: "flow.card.choose"; tier: "session"; act: "flow.choose" };
export type LiveStep = {
  id: string; title: string; kind: string; entry: number | null;
  state: "waiting" | "running" | "done" | "failed" | "limit" | "approval" | "skipped" | "stopped";
  group: string | null; follows: string[]; options?: { label: string; to: string }[];
  agent: string | null; model: string | null; startedAt: string | null; endedAt: string | null;
  spentMicrousd: number; output: { task: string; run: number | null } | null;
  progress?: { done: number; total: number | null; failed: number };
  actions: StepAction[];
};
export type LiveSteps = {
  chat: { enabled: boolean; revision: number; canChange: boolean };
  caps: import("./workflow-draft.js").WorkflowDraft["caps"];
  revision: number; replan?: string; flow: number; card: number; version: string; signal: string; current: string; waiting: string | null;
  spentMicrousd: number; capMicrousd: number; costPending: boolean; costUnknown: boolean; costNote?: string; mergeUnavailable?: string;
  steps: LiveStep[]; next?: z.infer<typeof stepCursor>;
};
