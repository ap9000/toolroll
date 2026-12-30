import { z } from "zod";

export const taskSetup = z.strictObject({
  planning: z.enum(["auto", "preset", "dynamic"]),
  communication: z.enum(["auto", "isolated", "crew"]),
});
export type TaskSetup = z.infer<typeof taskSetup>;

const cost = z.int().nonnegative().nullable().optional();
export const setupEvidence = z.object({
  reason: z.string().min(1).max(160).regex(/^[^\r\n]+$/).optional(),
  signals: z.array(z.enum(["shared-files","dependencies","unclear-scope","fan-out"])).max(4).optional(),
  estimates: z.strictObject({presetIsolated:cost,presetCrew:cost,dynamicIsolated:cost,dynamicCrew:cost}).optional(),
});

export const setupSnapshot = z.object({
  planning: z.enum(["preset","dynamic"]),
  communication: z.enum(["isolated","crew"]),
  reason: setupEvidence.shape.reason.unwrap(),
  signals: setupEvidence.shape.signals.unwrap(),
  estimateMicrousd: cost.unwrap(),
  alternatives: z.array(z.object({
    key: setupEvidence.shape.estimates.unwrap().keyof(),
    name: z.string().max(40),
    microusd: cost.unwrap(),
  })).max(3),
});
