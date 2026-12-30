import { z } from "zod";
import { ACCEPTANCE_LIMITS } from "./acceptance-terms.js";

export const BRIEF_INSTRUCTIONS = [
  "Include an optional brief for the person deciding. Use plain words, no paths, code names or run numbers.",
  "title (60 characters) says what THIS round delivers. lead (120) is one sentence.",
  "gains is 3–5 {title (32), line (80)} outcomes, keeps is 0–3 such things that stay the same.",
  "checks is one {id, name (48)} per acceptance id. steps is one short name (40) per milestone in order.",
  "Leave brief out if you cannot summarize honestly. Never repeat the sent-back instruction.",
].join(" ");

const words = (max: number) => z.string().min(1).max(max);
const benefit = z.strictObject({ title: words(32), line: words(80) });
export const planBriefSchema = z.strictObject({
  title: words(60), lead: words(120),
  gains: z.array(benefit).min(3).max(5),
  keeps: z.array(benefit).max(3),
  checks: z.array(z.strictObject({ id: words(ACCEPTANCE_LIMITS.id), name: words(48) })).min(1).max(ACCEPTANCE_LIMITS.criteria),
  steps: z.array(words(40)).min(1).max(40),
});
export type PlanBrief = z.infer<typeof planBriefSchema>;

export function fitsPlan(brief: PlanBrief, checks: readonly { id: string }[], milestones: readonly string[]): boolean {
  const labels = [brief.title, brief.lead, ...brief.steps, ...brief.checks.map(c => c.name),
    ...[...brief.gains, ...brief.keeps].flatMap(row => [row.title, row.line])];
  const technical = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}/\\`_]|#\s*\d|\b(?:run|build)\s+\d+\b|\w\.\p{L}/iu;
  const identifier = /\b(?!iPhone\b|iPad\b|macOS\b|iOS\b|GitHub\b|TypeScript\b|JavaScript\b|VoiceOver\b|MacBook\b|SameSite\b)\w*[a-z][A-Z][a-z]/;
  return brief.steps.length === milestones.length && brief.checks.length === checks.length &&
    checks.every(c => brief.checks.some(b => b.id === c.id)) &&
    labels.every(label => label.trim() !== "" && !/\[redacted:/i.test(label) && !technical.test(label) && !identifier.test(label));
}
