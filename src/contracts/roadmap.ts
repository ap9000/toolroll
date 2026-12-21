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
  ROADMAP_CREATED_VIA,
  ROADMAP_DEFAULT_DISPLAY_OPTIONS,
  ROADMAP_DEP_KINDS,
  ROADMAP_DISPLAY_PROPERTIES,
  ROADMAP_GROUPING_VALUES,
  ROADMAP_ITEM_ID_RE,
  ROADMAP_LABEL_SEGMENT_RE,
  ROADMAP_LIMITS,
  ROADMAP_ORDERING_VALUES,
  ROADMAP_PRIORITIES,
  ROADMAP_QUEUE_APPROVALS,
  ROADMAP_QUEUE_BUILD_STATES,
  ROADMAP_QUEUE_EFFORTS,
  ROADMAP_QUEUE_TIERS,
  ROADMAP_PROVENANCE,
  ROADMAP_SCHEMA_FIELD_KINDS,
  ROADMAP_SCHEMA_ID_RE,
  ROADMAP_SUBGROUPING_VALUES,
  ROADMAP_TASK_RELATIONS,
  type RoadmapCreatedVia,
  type RoadmapDisplayOptions,
  type RoadmapFilterSpec,
  type RoadmapLabel,
  type RoadmapLink,
  type RoadmapPriority,
  type RoadmapProvenance,
  type RoadmapSavedViewSpec,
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

const roadmapDisplayOptionsSchema = z.strictObject({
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

const roadmapDisplayOptionsPartialSchema = roadmapDisplayOptionsSchema.partial();

const roadmapFilterSpecSchema = z.strictObject({
  q: z.string().max(120).optional(),
  columns: z.array(z.string().regex(ROADMAP_COLUMN_ID_RE)).max(20).optional(),
  priorities: z.array(prioritySchema).max(4).optional(),
  labels: z.array(z.string().min(1).max(65)).max(16).optional(),
  provenances: z.array(z.enum(ROADMAP_PROVENANCE)).max(ROADMAP_PROVENANCE.length).optional(),
  actor: z.string().max(80).optional(),
  createdVia: z.array(z.enum(ROADMAP_CREATED_VIA)).max(ROADMAP_CREATED_VIA.length).optional(),
  blocked: z.enum(["only", "unblocked"]).optional(),
  hasSubItems: z.boolean().optional(),
  due: z.enum(["overdue", "week", "has", "none"]).optional(),
  repo: z.string().max(4_096).optional(),
  hasLinks: z.enum(["any", "needs-you", "none"]).optional(),
  schemas: z.array(z.string().regex(ROADMAP_SCHEMA_ID_RE)).max(20).optional(),
  includeArchived: z.boolean().optional(),
});

const roadmapSavedViewSpecSchema = z.strictObject({
  display: roadmapDisplayOptionsPartialSchema.optional(),
  filter: roadmapFilterSpecSchema.optional(),
});

export const roadmapViewSaveRequestSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
  boardId: z.string().min(1).max(80).optional(),
  name: z.string().min(1).max(ROADMAP_LIMITS.maxViewName),
  shared: z.boolean().optional(),
  isDefault: z.boolean().optional(),
  spec: roadmapSavedViewSpecSchema,
});

/**
 * Strictly validate, normalize, and secret-scan a saved view specification before persistence.
 * Fails closed on unknown keys, wrong types, control/disguised characters, secrets, or oversize payloads.
 */
export function validateRoadmapSavedViewSpec(
  raw: unknown,
): { ok: true; spec: RoadmapSavedViewSpec; specJson: string } | { ok: false; error: string; message: string } {
  const parsed = roadmapSavedViewSpecSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue && issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
    return { ok: false, error: "bad-spec", message: `Invalid saved view specification (${path}${issue?.message ?? "invalid value"}).` };
  }

  const rawDisplay = parsed.data.display ?? {};
  const groupLabelKey = (rawDisplay.groupLabelKey ?? ROADMAP_DEFAULT_DISPLAY_OPTIONS.groupLabelKey).trim();
  if (groupLabelKey !== "") {
    const gp = validateRoadmapText("Group label key", groupLabelKey, { maxChars: 32, multiline: false });
    if (gp !== null) return { ok: false, error: gp.reason, message: gp.message };
    if (!ROADMAP_LABEL_SEGMENT_RE.test(groupLabelKey)) {
      return { ok: false, error: "bad-spec", message: "Group label key must use lowercase letters, numbers, dots, dashes, or underscores." };
    }
  }
  const display: RoadmapDisplayOptions = {
    layout: rawDisplay.layout ?? ROADMAP_DEFAULT_DISPLAY_OPTIONS.layout,
    grouping: rawDisplay.grouping ?? ROADMAP_DEFAULT_DISPLAY_OPTIONS.grouping,
    groupLabelKey: groupLabelKey || ROADMAP_DEFAULT_DISPLAY_OPTIONS.groupLabelKey,
    subGrouping: rawDisplay.subGrouping ?? ROADMAP_DEFAULT_DISPLAY_OPTIONS.subGrouping,
    ordering: rawDisplay.ordering ?? ROADMAP_DEFAULT_DISPLAY_OPTIONS.ordering,
    orderCompletedByRecency: rawDisplay.orderCompletedByRecency ?? ROADMAP_DEFAULT_DISPLAY_OPTIONS.orderCompletedByRecency,
    showCompleted: rawDisplay.showCompleted ?? ROADMAP_DEFAULT_DISPLAY_OPTIONS.showCompleted,
    showSubItems: rawDisplay.showSubItems ?? ROADMAP_DEFAULT_DISPLAY_OPTIONS.showSubItems,
    showEmptyGroups: rawDisplay.showEmptyGroups ?? ROADMAP_DEFAULT_DISPLAY_OPTIONS.showEmptyGroups,
    properties: rawDisplay.properties ? [...new Set(rawDisplay.properties)] : [...ROADMAP_DEFAULT_DISPLAY_OPTIONS.properties],
  };

  const rawFilter = parsed.data.filter ?? {};
  const filter: RoadmapFilterSpec = {};
  if (rawFilter.q !== undefined) {
    const q = rawFilter.q.trim();
    if (q !== "") {
      const p = validateRoadmapText("Filter search", q, { maxChars: 120, multiline: false });
      if (p !== null) return { ok: false, error: p.reason, message: p.message };
      filter.q = q;
    }
  }
  if (rawFilter.columns !== undefined && rawFilter.columns.length > 0) {
    const cols: string[] = [];
    for (const c of rawFilter.columns) {
      const p = validateRoadmapText("Filter column", c, { maxChars: 64, multiline: false });
      if (p !== null) return { ok: false, error: p.reason, message: p.message };
      if (!cols.includes(c)) cols.push(c);
    }
    if (cols.length > 0) filter.columns = cols;
  }
  if (rawFilter.priorities !== undefined && rawFilter.priorities.length > 0) {
    filter.priorities = [...new Set(rawFilter.priorities)];
  }
  if (rawFilter.labels !== undefined && rawFilter.labels.length > 0) {
    const labels: string[] = [];
    for (const rawLbl of rawFilter.labels) {
      const lbl = parseRoadmapLabel(rawLbl);
      if (!lbl.ok) return { ok: false, error: "bad-label", message: lbl.message };
      const norm = `${lbl.label.k}=${lbl.label.v}`;
      if (!labels.includes(norm)) labels.push(norm);
    }
    if (labels.length > 0) filter.labels = labels;
  }
  if (rawFilter.provenances !== undefined && rawFilter.provenances.length > 0) {
    filter.provenances = [...new Set(rawFilter.provenances)];
  }
  if (rawFilter.actor !== undefined) {
    const actor = rawFilter.actor.trim();
    if (actor !== "") {
      const p = validateRoadmapText("Filter actor", actor, { maxChars: 80, multiline: false });
      if (p !== null) return { ok: false, error: p.reason, message: p.message };
      filter.actor = actor;
    }
  }
  if (rawFilter.createdVia !== undefined && rawFilter.createdVia.length > 0) {
    filter.createdVia = [...new Set(rawFilter.createdVia)];
  }
  if (rawFilter.blocked !== undefined) filter.blocked = rawFilter.blocked;
  if (rawFilter.hasSubItems === true) filter.hasSubItems = true;
  if (rawFilter.due !== undefined) filter.due = rawFilter.due;
  if (rawFilter.repo !== undefined) {
    const repo = rawFilter.repo.trim();
    if (repo !== "") {
      const p = validateRoadmapText("Filter project", repo, { maxChars: 4_096, multiline: false });
      if (p !== null) return { ok: false, error: p.reason, message: p.message };
      filter.repo = repo;
    }
  }
  if (rawFilter.hasLinks !== undefined) filter.hasLinks = rawFilter.hasLinks;
  if (rawFilter.schemas !== undefined && rawFilter.schemas.length > 0) {
    const schemas: string[] = [];
    for (const s of rawFilter.schemas) {
      const p = validateRoadmapText("Filter schema", s, { maxChars: 40, multiline: false });
      if (p !== null) return { ok: false, error: p.reason, message: p.message };
      if (!schemas.includes(s)) schemas.push(s);
    }
    if (schemas.length > 0) filter.schemas = schemas;
  }
  if (rawFilter.includeArchived === true) filter.includeArchived = true;

  const spec: RoadmapSavedViewSpec = { display, filter };
  const specJson = JSON.stringify(spec);
  if (Buffer.byteLength(specJson, "utf8") > 8_192) {
    return { ok: false, error: "too-long", message: "View specification exceeds 8 KiB." };
  }
  if (scanForSecrets(specJson).length > 0) {
    return { ok: false, error: "secret-detected", message: "Remove secrets, tokens, or private keys from View specification before saving." };
  }
  return { ok: true, spec, specJson };
}

/** Sanitize a stored `filter` JSON object on read so corrupt/legacy rows never violate the wire contract or crash consumers. */
export function sanitizeRoadmapFilterSpec(raw: unknown): RoadmapFilterSpec {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) return {};
  const r = raw as Record<string, unknown>;
  const out: RoadmapFilterSpec = {};
  if (typeof r["q"] === "string") {
    const q = r["q"].trim().slice(0, 120);
    if (q !== "") out.q = q;
  }
  if (Array.isArray(r["columns"])) {
    const cols = [...new Set(r["columns"].filter((c): c is string => typeof c === "string" && ROADMAP_COLUMN_ID_RE.test(c)))].slice(0, 20);
    if (cols.length > 0) out.columns = cols;
  }
  if (Array.isArray(r["priorities"])) {
    const prios = [...new Set(r["priorities"].filter((p): p is RoadmapPriority => typeof p === "number" && Number.isInteger(p) && p >= 0 && p <= 3))].slice(0, 4);
    if (prios.length > 0) out.priorities = prios;
  }
  if (Array.isArray(r["labels"])) {
    const labels: string[] = [];
    for (const entry of r["labels"]) {
      if (typeof entry !== "string") continue;
      const parsed = parseRoadmapLabel(entry);
      if (parsed.ok) {
        const norm = `${parsed.label.k}=${parsed.label.v}`;
        if (!labels.includes(norm)) labels.push(norm);
      }
    }
    if (labels.length > 0) out.labels = labels.slice(0, 16);
  }
  if (Array.isArray(r["provenances"])) {
    const set = new Set<string>(ROADMAP_PROVENANCE);
    const provs = [...new Set(r["provenances"].filter((v): v is RoadmapProvenance => typeof v === "string" && set.has(v)))];
    if (provs.length > 0) out.provenances = provs;
  }
  if (typeof r["actor"] === "string") {
    const actor = r["actor"].trim().slice(0, 80);
    if (actor !== "") out.actor = actor;
  }
  if (Array.isArray(r["createdVia"])) {
    const set = new Set<string>(ROADMAP_CREATED_VIA);
    const vias = [...new Set(r["createdVia"].filter((v): v is RoadmapCreatedVia => typeof v === "string" && set.has(v)))];
    if (vias.length > 0) out.createdVia = vias;
  }
  if (r["blocked"] === "only" || r["blocked"] === "unblocked") out.blocked = r["blocked"];
  if (r["hasSubItems"] === true) out.hasSubItems = true;
  if (r["due"] === "overdue" || r["due"] === "week" || r["due"] === "has" || r["due"] === "none") out.due = r["due"];
  if (typeof r["repo"] === "string") {
    const repo = r["repo"].trim().slice(0, 4_096);
    if (repo !== "") out.repo = repo;
  }
  if (r["hasLinks"] === "any" || r["hasLinks"] === "needs-you" || r["hasLinks"] === "none") out.hasLinks = r["hasLinks"];
  if (Array.isArray(r["schemas"])) {
    const schemas = [...new Set(r["schemas"].filter((s): s is string => typeof s === "string" && ROADMAP_SCHEMA_ID_RE.test(s)))].slice(0, 20);
    if (schemas.length > 0) out.schemas = schemas;
  }
  if (r["includeArchived"] === true) out.includeArchived = true;
  return out;
}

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
  {
    id: "roadmap@1",
    title: "Roadmap queue item",
    fields: [
      { name: "tier", kind: "enum", required: false, values: [...ROADMAP_QUEUE_TIERS] },
      { name: "track", kind: "text", required: false },
      { name: "so_what", kind: "text", required: false },
      { name: "effort", kind: "enum", required: false, values: [...ROADMAP_QUEUE_EFFORTS] },
      { name: "approval", kind: "enum", required: false, values: [...ROADMAP_QUEUE_APPROVALS] },
      { name: "build_state", kind: "enum", required: false, values: [...ROADMAP_QUEUE_BUILD_STATES] },
      { name: "waiting_on", kind: "text", required: false },
      { name: "page_id", kind: "text", required: false },
    ],
  },
]);

export const roadmapReorderProposalRequestSchema = z.strictObject({
  itemId: z.string().regex(ROADMAP_ITEM_ID_RE),
  version: z.number().int().positive(),
  toColumnId: z.string().regex(ROADMAP_COLUMN_ID_RE).optional(),
  position: z.number().finite().optional(),
  tier: z.enum(ROADMAP_QUEUE_TIERS).optional(),
  approval: z.enum(ROADMAP_QUEUE_APPROVALS).optional(),
  rationale: z.string().min(1).max(500),
  apply: z.boolean().optional(),
});

export const roadmapBatchRequestSchema = z.strictObject({
  boardId: z.string().min(1).max(80).optional(),
  itemIds: z.array(z.string().regex(ROADMAP_ITEM_ID_RE)).min(1).max(20),
  releaseBranch: z.string().min(1).max(120).optional(),
  rationale: z.string().min(1).max(500),
  apply: z.boolean().optional(),
});
