/**
 * Server-only Zod schemas and strict input validators for Roadmap writes.
 * Never imported by browser bundles (browser code imports from `src/roadmap-types.ts`).
 */
import { z } from "zod";
import { hasDisguisedText, hasForbiddenControls } from "../decision.js";
import { scanForSecrets } from "../evidence.js";
import { safeRoadmapUrl } from "../roadmap-markdown.js";
import {
  ROADMAP_COLUMN_ID_RE,
  ROADMAP_COLUMN_ROLES,
  ROADMAP_DEP_KINDS,
  ROADMAP_DISPLAY_PROPERTIES,
  ROADMAP_GROUPING_VALUES,
  ROADMAP_ITEM_ID_RE,
  ROADMAP_LABEL_SEGMENT_RE,
  ROADMAP_LIMITS,
  ROADMAP_ORDERING_VALUES,
  ROADMAP_PRIORITIES,
  ROADMAP_SCHEMA_FIELD_KINDS,
  ROADMAP_SCHEMA_ID_RE,
  ROADMAP_SUBGROUPING_VALUES,
  ROADMAP_TASK_RELATIONS,
  type RoadmapLabel,
  type RoadmapLink,
  type RoadmapSchemaDef,
} from "../roadmap-types.js";

const SINGLE_LINE_CTRL = /[\u0000-\u001f\u007f-\u009f]/;

export type RoadmapTextProblem = {
  reason: "empty" | "too-long" | "forbidden-controls" | "disguised-text" | "secret-detected";
  message: string;
};

/**
 * Validate any user- or agent-supplied Roadmap text field.
 * Refuses control characters, bidi/invisible disguises, oversizes, and secrets without echoing the secret.
 */
export function validateRoadmapText(
  field: string,
  value: string,
  opts: { maxChars: number; maxBytes?: number; multiline?: boolean; allowEmpty?: boolean },
): RoadmapTextProblem | null {
  const trimmed = value.trim();
  if (!opts.allowEmpty && trimmed === "") {
    return { reason: "empty", message: `${field} cannot be empty.` };
  }
  if (value.length > opts.maxChars) {
    return { reason: "too-long", message: `${field} is at most ${opts.maxChars.toLocaleString("en-US")} characters.` };
  }
  const maxBytes = opts.maxBytes ?? opts.maxChars * 4;
  if (Buffer.byteLength(value, "utf8") > maxBytes) {
    return { reason: "too-long", message: `${field} is at most ${maxBytes.toLocaleString("en-US")} bytes.` };
  }
  if (opts.multiline ? hasForbiddenControls(value) : SINGLE_LINE_CTRL.test(value)) {
    return { reason: "forbidden-controls", message: `${field} cannot contain control characters.` };
  }
  if (hasDisguisedText(value)) {
    return { reason: "disguised-text", message: `${field} cannot contain invisible direction or formatting overrides.` };
  }
  if (scanForSecrets(value).length > 0) {
    return { reason: "secret-detected", message: `Remove secrets, tokens, or private keys from ${field} before saving.` };
  }
  return null;
}

/** Normalize `"ux"` → `{ k: "tag", v: "ux" }` or `"area=ui"` → `{ k: "area", v: "ui" }`. */
export function parseRoadmapLabel(raw: string): { ok: true; label: RoadmapLabel } | { ok: false; message: string } {
  const problem = validateRoadmapText("Label", raw, { maxChars: 65, multiline: false });
  if (problem !== null) return { ok: false, message: problem.message };
  const trimmed = raw.trim().toLowerCase();
  const eq = trimmed.indexOf("=");
  const k = eq < 0 ? "tag" : trimmed.slice(0, eq);
  const v = eq < 0 ? trimmed : trimmed.slice(eq + 1);
  if (eq >= 0 && trimmed.includes("=", eq + 1)) {
    return { ok: false, message: "Labels use key=value or a single tag word." };
  }
  if (!ROADMAP_LABEL_SEGMENT_RE.test(k) || !ROADMAP_LABEL_SEGMENT_RE.test(v)) {
    return { ok: false, message: "Label keys and values use lowercase letters, numbers, dots, dashes, or underscores (1–32 chars)." };
  }
  return { ok: true, label: { k, v } };
}

export function validateRoadmapLinks(rawLinks: readonly RoadmapLink[]): { ok: true; links: RoadmapLink[] } | { ok: false; message: string } {
  if (rawLinks.length > ROADMAP_LIMITS.maxLinksPerItem) {
    return { ok: false, message: `At most ${ROADMAP_LIMITS.maxLinksPerItem} links per item.` };
  }
  const out: RoadmapLink[] = [];
  for (const link of rawLinks) {
    const labelProblem = validateRoadmapText("Link label", link.label, { maxChars: ROADMAP_LIMITS.linkLabel, multiline: false });
    if (labelProblem !== null) return { ok: false, message: labelProblem.message };
    const urlProblem = validateRoadmapText("Link URL", link.url, { maxChars: ROADMAP_LIMITS.linkUrl, multiline: false });
    if (urlProblem !== null) return { ok: false, message: urlProblem.message };
    const safeUrl = safeRoadmapUrl(link.url);
    if (safeUrl === null) {
      return { ok: false, message: "Links must use https://, http://, or a Toolroll path (/t/, /r/, /roadmap/)." };
    }
    out.push({ label: link.label.trim(), url: safeUrl });
  }
  return { ok: true, links: out };
}

export function validateIsoDateOrNull(raw: string | null | undefined): { ok: true; value: string | null } | { ok: false; message: string } {
  if (raw === undefined || raw === null || raw.trim() === "") return { ok: true, value: null };
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const parsed = new Date(`${trimmed}T00:00:00.000Z`);
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== trimmed) {
      return { ok: false, message: "Due date must be a valid calendar date (YYYY-MM-DD)." };
    }
    return { ok: true, value: parsed.toISOString() };
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return { ok: false, message: "Due date must be a valid ISO date." };
  }
  return { ok: true, value: parsed.toISOString() };
}

const labelObjectSchema = z.strictObject({
  k: z.string().regex(ROADMAP_LABEL_SEGMENT_RE),
  v: z.string().regex(ROADMAP_LABEL_SEGMENT_RE),
});

const labelInputSchema = z.union([z.string().min(1).max(65), labelObjectSchema]);

const linkInputSchema = z.strictObject({
  label: z.string().min(1).max(ROADMAP_LIMITS.linkLabel),
  url: z.string().min(1).max(ROADMAP_LIMITS.linkUrl),
});

const prioritySchema = z.union([
  z.literal(ROADMAP_PRIORITIES[0]),
  z.literal(ROADMAP_PRIORITIES[1]),
  z.literal(ROADMAP_PRIORITIES[2]),
  z.literal(ROADMAP_PRIORITIES[3]),
]);

export const roadmapCreateRequestSchema = z.strictObject({
  boardId: z.string().min(1).max(80).optional(),
  columnId: z.string().regex(ROADMAP_COLUMN_ID_RE).optional(),
  parentItemId: z.string().regex(ROADMAP_ITEM_ID_RE).nullable().optional(),
  repo: z.string().max(4_096).nullable().optional(),
  schemaId: z.string().regex(ROADMAP_SCHEMA_ID_RE).optional(),
  title: z.string().min(1).max(ROADMAP_LIMITS.title),
  body: z.string().max(ROADMAP_LIMITS.body).optional(),
  priority: prioritySchema.optional(),
  assignee: z.string().max(80).nullable().optional(),
  dueAt: z.string().max(40).nullable().optional(),
  links: z.array(linkInputSchema).max(ROADMAP_LIMITS.maxLinksPerItem).optional(),
  labels: z.array(labelInputSchema).max(ROADMAP_LIMITS.maxLabelsPerItem).optional(),
  fields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
  sourceRef: z.string().max(300).nullable().optional(),
  dedupeKey: z.string().max(120).nullable().optional(),
  idempotencyKey: z.string().min(1).max(64).optional(),
});

export const roadmapUpdateRequestSchema = z.strictObject({
  version: z.number().int().positive().optional(),
  title: z.string().min(1).max(ROADMAP_LIMITS.title).optional(),
  body: z.string().max(ROADMAP_LIMITS.body).optional(),
  priority: prioritySchema.optional(),
  assignee: z.string().max(80).nullable().optional(),
  dueAt: z.string().max(40).nullable().optional(),
  repo: z.string().max(4_096).nullable().optional(),
  links: z.array(linkInputSchema).max(ROADMAP_LIMITS.maxLinksPerItem).optional(),
  fields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
  archived: z.boolean().optional(),
  archiveReason: z.string().max(ROADMAP_LIMITS.archiveReason).nullable().optional(),
});

export const roadmapMoveRequestSchema = z.strictObject({
  columnId: z.string().regex(ROADMAP_COLUMN_ID_RE),
  beforeItemId: z.string().regex(ROADMAP_ITEM_ID_RE).nullable().optional(),
  afterItemId: z.string().regex(ROADMAP_ITEM_ID_RE).nullable().optional(),
  position: z.number().finite().optional(),
  version: z.number().int().positive().optional(),
});

export const roadmapLabelsRequestSchema = z.strictObject({
  add: z.array(labelInputSchema).max(ROADMAP_LIMITS.maxLabelsPerItem).optional(),
  remove: z.array(labelInputSchema).max(ROADMAP_LIMITS.maxLabelsPerItem).optional(),
});

export const roadmapDepsRequestSchema = z.strictObject({
  action: z.enum(["add", "remove"]),
  kind: z.enum(ROADMAP_DEP_KINDS),
  targetItemId: z.string().regex(ROADMAP_ITEM_ID_RE),
});

export const roadmapCommentRequestSchema = z.strictObject({
  body: z.string().min(1).max(ROADMAP_LIMITS.comment),
  idempotencyKey: z.string().min(1).max(64).optional(),
});

export const roadmapBulkRequestSchema = z.strictObject({
  itemIds: z.array(z.string().regex(ROADMAP_ITEM_ID_RE)).min(1).max(ROADMAP_LIMITS.maxBulkItems),
  columnId: z.string().regex(ROADMAP_COLUMN_ID_RE).optional(),
  priority: prioritySchema.optional(),
  addLabels: z.array(labelInputSchema).max(ROADMAP_LIMITS.maxLabelsPerItem).optional(),
  removeLabels: z.array(labelInputSchema).max(ROADMAP_LIMITS.maxLabelsPerItem).optional(),
  archive: z.boolean().optional(),
  archiveReason: z.string().max(ROADMAP_LIMITS.archiveReason).nullable().optional(),
});

const acceptanceCriterionInputSchema = z.strictObject({
  id: z.string().min(1).max(40),
  statement: z.string().min(1).max(1_000),
  how: z.string().max(500).nullable().optional(),
  evidence: z.array(z.string().min(1).max(64)).min(1).max(8),
});

export const roadmapPromotePreviewRequestSchema = z.strictObject({
  repo: z.string().max(4_096).nullable().optional(),
  title: z.string().min(1).max(ROADMAP_LIMITS.title).optional(),
  goal: z.string().max(ROADMAP_LIMITS.body).optional(),
  outOfScope: z.string().max(ROADMAP_LIMITS.body).nullable().optional(),
  touches: z.array(z.string().min(1).max(200)).max(50).optional(),
  acceptance: z.array(acceptanceCriterionInputSchema).max(20).optional(),
  planning: z.enum(["auto", "required", "skip"]).optional(),
  deliverable: z.enum(["branch", "report"]).optional(),
  checks: z.enum(["full", "quick", "off"]).nullable().optional(),
  allowAdditionalTask: z.boolean().optional(),
});

export const roadmapPromoteCommitRequestSchema = z.strictObject({
  itemVersion: z.number().int().positive(),
  proposalDigest: z.string().regex(/^[0-9a-f]{64}$/),
  repo: z.string().min(1).max(4_096),
  title: z.string().min(1).max(ROADMAP_LIMITS.title),
  goal: z.string().min(1).max(ROADMAP_LIMITS.body),
  outOfScope: z.string().max(ROADMAP_LIMITS.body).nullable().optional(),
  touches: z.array(z.string().min(1).max(200)).max(50).optional(),
  acceptance: z.array(acceptanceCriterionInputSchema).min(1).max(20),
  planning: z.enum(["auto", "required", "skip"]).optional(),
  deliverable: z.enum(["branch", "report"]).optional(),
  checks: z.enum(["full", "quick", "off"]).nullable().optional(),
  allowAdditionalTask: z.boolean().optional(),
  idempotencyKey: z.string().min(1).max(64).optional(),
});

export const roadmapLinkTaskRequestSchema = z.strictObject({
  action: z.enum(["link", "unlink"]),
  taskId: z.string().min(1).max(64),
  relation: z.enum(ROADMAP_TASK_RELATIONS).optional(),
  unlink: z.boolean().optional(),
});

export const roadmapViewSaveRequestSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
  boardId: z.string().min(1).max(80).optional(),
  name: z.string().min(1).max(ROADMAP_LIMITS.maxViewName),
  shared: z.boolean().optional(),
  isDefault: z.boolean().optional(),
  spec: z.record(z.string(), z.unknown()),
});

export const roadmapDisplayOptionsSchema = z.strictObject({
  layout: z.enum(["board", "list"]),
  grouping: z.enum(ROADMAP_GROUPING_VALUES),
  groupLabelKey: z.string().max(32),
  subGrouping: z.enum(ROADMAP_SUBGROUPING_VALUES),
  ordering: z.enum(ROADMAP_ORDERING_VALUES),
  orderCompletedByRecency: z.boolean(),
  showCompleted: z.enum(["all", "hide"]),
  showSubItems: z.boolean(),
  showEmptyGroups: z.boolean(),
  properties: z.array(z.enum(ROADMAP_DISPLAY_PROPERTIES)).max(ROADMAP_DISPLAY_PROPERTIES.length),
});

const roadmapSchemaFieldInputSchema = z.strictObject({
  name: z.string().min(1).max(32),
  kind: z.enum(ROADMAP_SCHEMA_FIELD_KINDS),
  required: z.boolean(),
  values: z.array(z.string().min(1).max(40)).max(32).optional(),
});

const roadmapSchemaDefInputSchema = z.strictObject({
  id: z.string().regex(ROADMAP_SCHEMA_ID_RE),
  title: z.string().min(1).max(60),
  fields: z.array(roadmapSchemaFieldInputSchema).max(20),
});

export const roadmapConfigRequestSchema = z.strictObject({
  boardId: z.string().min(1).max(80).optional(),
  name: z.string().min(1).max(80).optional(),
  statusSync: z.boolean().optional(),
  agentInboxColumnId: z.string().regex(ROADMAP_COLUMN_ID_RE).optional(),
  columns: z.array(z.strictObject({
    id: z.string().regex(ROADMAP_COLUMN_ID_RE),
    name: z.string().min(1).max(ROADMAP_LIMITS.maxColumnName),
    role: z.enum(ROADMAP_COLUMN_ROLES),
    wipLimit: z.number().int().min(1).max(999).nullable().optional(),
    position: z.number().finite(),
    archived: z.boolean().optional(),
  })).min(1).max(20).optional(),
  migrateToColumnId: z.string().regex(ROADMAP_COLUMN_ID_RE).optional(),
  schemas: z.array(roadmapSchemaDefInputSchema).max(ROADMAP_LIMITS.maxSchemasPerBoard).optional(),
  defaultDisplay: roadmapDisplayOptionsSchema.nullable().optional(),
});

export const roadmapSplitRequestSchema = z.strictObject({
  repo: z.string().min(1).max(4_096),
  name: z.string().min(1).max(80).optional(),
});

export const roadmapImportRequestSchema = z.strictObject({
  markdown: z.string().min(1).max(ROADMAP_LIMITS.maxImportBytes),
  boardId: z.string().min(1).max(80).optional(),
  repo: z.string().max(4_096).nullable().optional(),
  columnId: z.string().regex(ROADMAP_COLUMN_ID_RE).optional(),
  schemaId: z.string().regex(ROADMAP_SCHEMA_ID_RE).optional(),
  apply: z.boolean().optional(),
  idempotencyKey: z.string().min(1).max(64).optional(),
});

export const roadmapFilterPreviewRequestSchema = z.strictObject({
  prompt: z.string().min(1).max(500),
  boardId: z.string().min(1).max(80).optional(),
});

export const ROADMAP_BUILTIN_SCHEMAS: readonly RoadmapSchemaDef[] = Object.freeze([
  { id: "item@1", title: "Item", fields: [] },
  {
    id: "bug@1",
    title: "Bug",
    fields: [
      { name: "severity", kind: "enum", required: false, values: ["low", "medium", "high", "critical"] },
      { name: "repro", kind: "text", required: false },
    ],
  },
  {
    id: "feature@1",
    title: "Feature",
    fields: [
      { name: "impact", kind: "enum", required: false, values: ["small", "medium", "large"] },
    ],
  },
  {
    id: "security-finding@1",
    title: "Security finding",
    fields: [
      { name: "severity", kind: "enum", required: true, values: ["low", "medium", "high", "critical"] },
      { name: "surface", kind: "text", required: false },
    ],
  },
  {
    id: "followup@1",
    title: "Follow-up",
    fields: [
      { name: "source_task", kind: "text", required: false },
    ],
  },
]);
