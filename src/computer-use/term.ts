import { createHash } from "node:crypto";
import { z } from "zod";

export const applications = { "com.figma.Desktop": "Figma", "com.apple.iphonesimulator": "iOS Simulator" } as const;
// A closed list also excludes unknown browsers, credential managers and terminal apps.
export const application = z.enum(["com.figma.Desktop", "com.apple.iphonesimulator"]);
export const termSchema = z.strictObject({
  v: z.literal(1),
  apps: z.array(application).min(1).max(2).refine(ids => new Set(ids).size === ids.length),
  ops: z.union([z.tuple([z.literal("view")]), z.tuple([z.literal("view"), z.literal("control")])]),
});
export type ComputerUseTerm = z.infer<typeof termSchema>;
export const termJson = (term: ComputerUseTerm): string => JSON.stringify(termSchema.parse(term));
export const termDigest = (term: ComputerUseTerm): string => createHash("sha256").update(termJson(term)).digest("hex");
export function readTerm(value: unknown): ComputerUseTerm | null {
  if (typeof value !== "string") return null;
  try {
    const parsed = termSchema.parse(JSON.parse(value));
    return termJson(parsed) === value ? parsed : null;
  } catch { return null; }
}
export function termWords(term: ComputerUseTerm): string {
  return term.apps.map(id => applications[id]).join(", ") + (term.ops.length === 1 ? " — view only" : " — view and control");
}
