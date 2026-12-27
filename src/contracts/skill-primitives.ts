/**
 * Modular skill workflow steps & composable native thread UI primitives.
 *
 * Skills never ship hardcoded one-off screens. Instead, any built-in, project, or community
 * skill declares which of the 7 reusable native SwiftUI/thread primitives it uses, along with
 * typed inputs and outputs so locked artifacts flow cleanly into downstream workflow steps.
 */

import { z } from "zod";
import { TEXT_LIMITS } from "../text-limits.js";
import { limited } from "./contract.js";

/** The 7 composable native thread step primitives any skill manifest may declare. */
export const SKILL_UI_PRIMITIVES = [
  "question-card",
  "live-spec",
  "ab-picker",
  "diff-triage",
  "approval-gate",
  "screenshot-gallery",
  "secret-input",
] as const;

export type SkillUIPrimitive = (typeof SKILL_UI_PRIMITIVES)[number];

/** Lowercase hyphenated skill identifier (same rule as project-skills.ts). */
export const SKILL_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Version pin for a skill: either a 64-hex package digest or a built-in pin like `builtin:a1b2c3d4e5f60718`. */
export const SKILL_VERSION_PIN = /^(?:[a-f0-9]{64}|builtin:[a-f0-9]{16})$/;

/** Typed I/O key name (camelCase or hyphen/underscore identifier). */
export const SKILL_IO_KEY = /^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/;

/** Maximum counts per skill step config. */
export const SKILL_IO_MAX = 12;
export const SKILL_PRIMITIVES_MAX = SKILL_UI_PRIMITIVES.length;

/** Plain text without control characters. */
const PLAIN = /^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]*$/;
const plain = (field: string, key: Parameters<typeof limited>[1]) =>
  limited(field, key).regex(PLAIN, { error: "can't contain control characters" });

/**
 * Manifest metadata parsed from a skill package's `SKILL.md` frontmatter (optional fields).
 * Any built-in, project, or community skill can declare these without custom UI code.
 */
export const skillManifestMetadataSchema = z.strictObject({
  uiPrimitives: z.array(z.enum(SKILL_UI_PRIMITIVES)).max(SKILL_PRIMITIVES_MAX).default([]),
  inputs: z.array(z.string().regex(SKILL_IO_KEY)).max(SKILL_IO_MAX).default([]),
  outputs: z.array(z.string().regex(SKILL_IO_KEY)).max(SKILL_IO_MAX).default([]),
});

export type SkillManifestMetadata = z.infer<typeof skillManifestMetadataSchema>;

/**
 * Saved configuration on a `kind: "skill"` workflow stage.
 * Pins the skill name and optional content version, maps typed inputs (e.g. `{{stage.research}}`),
 * declares named outputs (e.g. `brief`, `chosenOption`), and lists its UI primitives.
 */
export const flowSkillSchema = z.strictObject({
  name: z.string().min(1).max(64).regex(SKILL_SLUG, { error: "must be a skill name like grill-me" }),
  version: z.string().regex(SKILL_VERSION_PIN, { error: "must be a pinned skill version" }).nullable().optional(),
  inputs: z.object({}).catchall(plain("skill input", "flowToolArgs")).optional(),
  outputs: z.array(z.string().regex(SKILL_IO_KEY)).max(SKILL_IO_MAX).optional(),
  primitives: z.array(z.enum(SKILL_UI_PRIMITIVES)).max(SKILL_PRIMITIVES_MAX).optional(),
});

export type FlowSkillConfig = z.infer<typeof flowSkillSchema>;

// ------------------------------------------------------------------ runtime thread step session

export const skillQuestionChoiceSchema = z.strictObject({
  id: z.string().min(1).max(40),
  label: z.string().min(1).max(80),
  summary: z.string().max(240).optional(),
  recommended: z.boolean().optional(),
  consequence: z.string().max(240).optional(),
});

export const skillQuestionAnswerSchema = z.strictObject({
  choiceId: z.string().min(1).max(40).nullable(),
  customText: z.string().max(1_000).nullable(),
  decidedForMe: z.boolean(),
  answeredBy: z.string().min(1).max(80),
  answeredAt: z.string().min(1).max(40),
});

export const skillQuestionSchema = z.strictObject({
  id: z.string().min(1).max(40),
  prompt: z.string().min(1).max(400),
  context: z.string().max(600).optional(),
  sectionId: z.string().min(1).max(40).optional(),
  choices: z.array(skillQuestionChoiceSchema).min(1).max(6),
  allowCustomReply: z.boolean(),
  decideForMeLabel: z.string().min(1).max(60),
  answer: skillQuestionAnswerSchema.nullable(),
});

export const skillQuestionCardPayloadSchema = z.strictObject({
  currentIndex: z.int().min(0),
  questions: z.array(skillQuestionSchema).min(1).max(12),
});

export const skillLiveSpecSectionSchema = z.strictObject({
  id: z.string().min(1).max(40),
  heading: z.string().min(1).max(100),
  body: z.string().max(4_000),
  status: z.enum(["pending", "draft", "locked"]),
});

export const skillLiveSpecPayloadSchema = z.strictObject({
  title: z.string().min(1).max(120),
  subtitle: z.string().max(200).optional(),
  sections: z.array(skillLiveSpecSectionSchema).max(16),
  markdown: z.string().max(24_000),
  locked: z.boolean(),
  lockedAt: z.string().max(40).nullable(),
  digest: z.string().max(80).nullable(),
  approveLabel: z.string().min(1).max(60),
  nextStepTitle: z.string().max(80).nullable(),
});

export const skillABOptionSchema = z.strictObject({
  id: z.string().min(1).max(20),
  badge: z.string().min(1).max(16),
  title: z.string().min(1).max(100),
  summary: z.string().min(1).max(400),
  pros: z.array(z.string().min(1).max(160)).max(6),
  cons: z.array(z.string().min(1).max(160)).max(6),
  recommended: z.boolean().optional(),
  previewHint: z.string().max(240).optional(),
});

export const skillABPickerPayloadSchema = z.strictObject({
  pageSlug: z.string().max(120).nullable(),
  title: z.string().min(1).max(120),
  prompt: z.string().min(1).max(300),
  options: z.array(skillABOptionSchema).min(2).max(4),
  selectedOptionId: z.string().max(20).nullable(),
  locked: z.boolean(),
});

export const skillDiffFindingSchema = z.strictObject({
  id: z.string().min(1).max(40),
  title: z.string().min(1).max(140),
  severity: z.enum(["high", "medium", "low"]),
  file: z.string().min(1).max(240),
  line: z.int().min(1).nullable(),
  detail: z.string().min(1).max(800),
  decision: z.enum(["pending", "accept", "fix", "dismiss"]),
});

export const skillDiffTriagePayloadSchema = z.strictObject({
  summary: z.string().min(1).max(400),
  filesChanged: z.int().min(0),
  additions: z.int().min(0),
  deletions: z.int().min(0),
  findings: z.array(skillDiffFindingSchema).max(40),
});

export const skillApprovalCheckSchema = z.strictObject({
  name: z.string().min(1).max(120),
  status: z.enum(["passed", "failed", "running", "pending"]),
  detail: z.string().max(240).optional(),
});

export const skillApprovalGatePayloadSchema = z.strictObject({
  outcome: z.string().min(1).max(160),
  summary: z.string().min(1).max(600),
  facts: z.array(z.strictObject({ label: z.string().min(1).max(60), value: z.string().min(1).max(200) })).max(12),
  checks: z.array(skillApprovalCheckSchema).max(16),
  requiresPasskey: z.boolean(),
  approved: z.boolean(),
  approvedBy: z.string().max(80).nullable(),
  approvedAt: z.string().max(40).nullable(),
  digest: z.string().min(1).max(80),
});

export const skillScreenshotCaptureSchema = z.strictObject({
  id: z.string().min(1).max(40),
  device: z.enum(["mac", "iphone", "web"]),
  viewport: z.string().min(1).max(40),
  caption: z.string().min(1).max(160),
  href: z.string().max(300).nullable(),
  verified: z.boolean(),
  capturedAt: z.string().max(40),
});

export const skillScreenshotGalleryPayloadSchema = z.strictObject({
  title: z.string().min(1).max(120),
  captures: z.array(skillScreenshotCaptureSchema).max(24),
});

/** Metadata only — secret values are never stored or echoed in workflow/thread session JSON. */
export const skillSecretInputPayloadSchema = z.strictObject({
  secretName: z.string().min(1).max(64),
  label: z.string().min(1).max(120),
  why: z.string().min(1).max(300),
  destination: z.enum(["keychain", "env", "github"]),
  onePasswordRef: z.string().max(240).nullable(),
  saved: z.boolean(),
  macOnlyNote: z.string().max(200).nullable(),
});

export const SKILL_SESSION_VERSION = 1;

export const skillStepSessionSchema = z.strictObject({
  version: z.literal(SKILL_SESSION_VERSION),
  flowId: z.int().min(1),
  cardId: z.int().min(1),
  stageId: z.string().min(1).max(40),
  entry: z.int().min(1),
  revision: z.int().min(1),
  stepTitle: z.string().min(1).max(TEXT_LIMITS.flowTitle),
  stepIndex: z.int().min(1),
  stepCount: z.int().min(1),
  skillName: z.string().min(1).max(64),
  skillVersion: z.string().min(1).max(80),
  model: z.string().max(120).nullable(),
  status: z.enum(["waiting", "ready", "locked", "handed-off"]),
  primitives: z.array(z.enum(SKILL_UI_PRIMITIVES)).min(1).max(SKILL_PRIMITIVES_MAX),
  nextStepTitle: z.string().max(TEXT_LIMITS.flowTitle).nullable(),
  questionCard: skillQuestionCardPayloadSchema.optional(),
  liveSpec: skillLiveSpecPayloadSchema.optional(),
  abPicker: skillABPickerPayloadSchema.optional(),
  diffTriage: skillDiffTriagePayloadSchema.optional(),
  approvalGate: skillApprovalGatePayloadSchema.optional(),
  screenshotGallery: skillScreenshotGalleryPayloadSchema.optional(),
  secretInput: skillSecretInputPayloadSchema.optional(),
  lockedOutputs: z.record(z.string(), z.string()).optional(),
  updatedAt: z.string().min(1).max(40),
});

export type SkillStepSession = z.infer<typeof skillStepSessionSchema>;

/** Interactive actions a user can submit against an active skill step in a thread. */
export const skillStepActionSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("answer-question"),
    expectedRevision: z.int().min(1),
    questionId: z.string().min(1).max(40),
    choiceId: z.string().min(1).max(40).nullable().optional(),
    customText: z.string().max(1_000).nullable().optional(),
    decideForMe: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal("approve-spec"),
    expectedRevision: z.int().min(1),
  }),
  z.strictObject({
    action: z.literal("select-option"),
    expectedRevision: z.int().min(1),
    optionId: z.string().min(1).max(20),
    lockAndContinue: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal("triage-finding"),
    expectedRevision: z.int().min(1),
    findingId: z.string().min(1).max(40),
    decision: z.enum(["accept", "fix", "dismiss"]),
  }),
  z.strictObject({
    action: z.literal("complete-triage"),
    expectedRevision: z.int().min(1),
  }),
  z.strictObject({
    action: z.literal("approve-gate"),
    expectedRevision: z.int().min(1),
    confirmationDigest: z.string().min(1).max(80),
  }),
  z.strictObject({
    action: z.literal("confirm-secret"),
    expectedRevision: z.int().min(1),
    destination: z.enum(["keychain", "env", "github"]),
    onePasswordRef: z.string().max(240).nullable().optional(),
  }),
]);

export type SkillStepAction = z.infer<typeof skillStepActionSchema>;
