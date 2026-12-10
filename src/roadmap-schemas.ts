/**
 * Versioned typed Roadmap item schemas validated strictly on write (`name@<int>`, plan §4).
 *
 * - Built-in schemas: `item@1`, `bug@1`, `feature@1`, `security-finding@1`, `followup@1`.
 * - Up to 12 custom board schemas per board (`roadmap_board.config_json.schemas`).
 * - Field types (`text | number | enum | date | person`) are immutable once defined on a schema version;
 *   changing a field type requires bumping the schema version (`name@2`).
 * - Retired enum values and retired schemas remain readable on existing items (`retiredFieldValues`),
 *   while new/changed writes validate strictly via Zod and fail closed with `422 schema-invalid`.
 */
import { z } from "zod";
import {
  ROADMAP_BUILTIN_SCHEMAS,
  validateIsoDateOrNull,
  validateRoadmapText,
} from "./contracts/roadmap.js";
import {
  ROADMAP_LIMITS,
  ROADMAP_SCHEMA_FIELD_KINDS,
  ROADMAP_SCHEMA_ID_RE,
  type RoadmapSchemaDef,
  type RoadmapSchemaField,
  type RoadmapSchemaFieldKind,
} from "./roadmap-types.js";

const FIELD_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/;
const MAX_FIELDS_PER_SCHEMA = 20;
const MAX_ENUM_VALUES = 32;
const BUILTIN_IDS: ReadonlySet<string> = new Set(ROADMAP_BUILTIN_SCHEMAS.map(s => s.id));

export type SchemaValidationError = {
  ok: false;
  status: 422;
  error: "schema-invalid" | "schema-immutable";
  message: string;
};

/** Combine built-in schemas with board-configured schemas (built-ins always take precedence). */
function allSchemasForBoard(boardSchemas: readonly RoadmapSchemaDef[]): RoadmapSchemaDef[] {
  const out: RoadmapSchemaDef[] = [...ROADMAP_BUILTIN_SCHEMAS];
  const seen = new Set(BUILTIN_IDS);
  for (const s of boardSchemas) {
    if (!seen.has(s.id)) {
      seen.add(s.id);
      out.push(s);
    }
  }
  return out;
}

export type RoadmapSchemaFieldHistory = Record<string, Record<string, RoadmapSchemaFieldKind>>;

/** Merge active schema definitions into the immutable per-schema field-kind history. */
export function mergeSchemaFieldHistory(
  prior: Readonly<Record<string, Readonly<Record<string, RoadmapSchemaFieldKind>>>>,
  schemas: readonly RoadmapSchemaDef[],
): RoadmapSchemaFieldHistory {
  const next: RoadmapSchemaFieldHistory = {};
  for (const [id, fields] of Object.entries(prior)) {
    next[id] = { ...fields };
  }
  for (const def of schemas) {
    const entry = next[def.id] ?? {};
    for (const f of def.fields) {
      if (entry[f.name] === undefined) entry[f.name] = f.kind;
    }
    next[def.id] = entry;
  }
  return next;
}

/** Validate a board's custom schema definitions update (<=12, valid IDs, immutable field kinds including retired versions). */
export function validateBoardSchemasUpdate(
  existing: readonly RoadmapSchemaDef[],
  incoming: readonly RoadmapSchemaDef[],
  historical: Readonly<Record<string, Readonly<Record<string, RoadmapSchemaFieldKind>>>> = {},
): { ok: true; schemas: RoadmapSchemaDef[]; history: RoadmapSchemaFieldHistory } | SchemaValidationError {
  if (incoming.length > ROADMAP_LIMITS.maxSchemasPerBoard) {
    return {
      ok: false,
      status: 422,
      error: "schema-invalid",
      message: `At most ${ROADMAP_LIMITS.maxSchemasPerBoard} custom schemas per board.`,
    };
  }
  const historyBase = mergeSchemaFieldHistory(historical, existing);
  const seenIds = new Set<string>();
  const normalized: RoadmapSchemaDef[] = [];

  for (const raw of incoming) {
    const id = raw.id.trim();
    if (!ROADMAP_SCHEMA_ID_RE.test(id)) {
      return { ok: false, status: 422, error: "schema-invalid", message: `Schema id "${id}" must look like name@1.` };
    }
    if (BUILTIN_IDS.has(id)) {
      return { ok: false, status: 422, error: "schema-immutable", message: `Built-in schema ${id} cannot be modified.` };
    }
    if (seenIds.has(id)) {
      return { ok: false, status: 422, error: "schema-invalid", message: `Duplicate schema id ${id}.` };
    }
    seenIds.add(id);

    const titleProblem = validateRoadmapText("Schema title", raw.title, { maxChars: 60, multiline: false });
    if (titleProblem !== null) {
      return { ok: false, status: 422, error: "schema-invalid", message: titleProblem.message };
    }
    if (!Array.isArray(raw.fields) || raw.fields.length > MAX_FIELDS_PER_SCHEMA) {
      return { ok: false, status: 422, error: "schema-invalid", message: `Schema ${id} can define at most ${MAX_FIELDS_PER_SCHEMA} fields.` };
    }

    const prevFieldKind = historyBase[id] ?? {};
    const seenFields = new Set<string>();
    const cleanFields: RoadmapSchemaField[] = [];

    for (const f of raw.fields) {
      const name = f.name.trim();
      if (!FIELD_NAME_RE.test(name)) {
        return { ok: false, status: 422, error: "schema-invalid", message: `Field name "${name}" in ${id} must use lowercase letters, digits, or underscores.` };
      }
      if (seenFields.has(name)) {
        return { ok: false, status: 422, error: "schema-invalid", message: `Duplicate field "${name}" in schema ${id}.` };
      }
      seenFields.add(name);
      if (!ROADMAP_SCHEMA_FIELD_KINDS.includes(f.kind)) {
        return { ok: false, status: 422, error: "schema-invalid", message: `Unsupported field type "${String(f.kind)}" in schema ${id}.` };
      }
      const oldKind = prevFieldKind[name];
      if (oldKind !== undefined && oldKind !== f.kind) {
        return {
          ok: false,
          status: 422,
          error: "schema-immutable",
          message: `Field "${name}" on ${id} is immutable (${oldKind} cannot change to ${f.kind}). Define a new schema version instead.`,
        };
      }
      if (f.kind === "enum") {
        if (!Array.isArray(f.values) || f.values.length === 0 || f.values.length > MAX_ENUM_VALUES) {
          return { ok: false, status: 422, error: "schema-invalid", message: `Enum field "${name}" in ${id} must list 1–${MAX_ENUM_VALUES} values.` };
        }
        const vals: string[] = [];
        const seenVals = new Set<string>();
        for (const v of f.values) {
          const vp = validateRoadmapText(`Enum value for ${name}`, v, { maxChars: 40, multiline: false });
          if (vp !== null) return { ok: false, status: 422, error: "schema-invalid", message: vp.message };
          const clean = v.trim();
          if (!seenVals.has(clean)) {
            seenVals.add(clean);
            vals.push(clean);
          }
        }
        cleanFields.push({ name, kind: "enum", required: f.required === true, values: vals });
      } else {
        cleanFields.push({ name, kind: f.kind, required: f.required === true });
      }
    }

    normalized.push({ id, title: raw.title.trim(), fields: cleanFields });
  }

  return { ok: true, schemas: normalized, history: mergeSchemaFieldHistory(historyBase, normalized) };
}

type StoredFieldValue = string | number | boolean | null;

/** Build a strict Zod object schema for one `RoadmapSchemaDef`, respecting unchanged retired enum values on update. */
function buildZodValidator(
  def: RoadmapSchemaDef,
  existingFields: Readonly<Record<string, StoredFieldValue>> | null,
): z.ZodType<Record<string, unknown>> {
  const shape: Record<string, z.ZodType> = {};
  for (const field of def.fields) {
    let base: z.ZodType;
    switch (field.kind) {
      case "text":
        base = z.string().max(1_000);
        break;
      case "person":
        base = z.string().min(1).max(80);
        break;
      case "number":
        base = z.number().finite();
        break;
      case "date":
        base = z.string().min(1).max(40);
        break;
      case "enum": {
        const allowed = field.values ?? [];
        const prev = existingFields?.[field.name];
        const allowedWithPreserved = typeof prev === "string" && !allowed.includes(prev) ? [...allowed, prev] : allowed;
        base = z.string().refine(v => allowedWithPreserved.includes(v), {
          message: `must be one of: ${allowed.join(", ")}`,
        });
        break;
      }
    }
    shape[field.name] = field.required ? base : base.nullable().optional();
  }
  return z.strictObject(shape);
}

/**
 * Strictly validate an item's typed `fields` against `schemaId` inside a write transaction.
 * Normalizes dates, trims strings, rejects unknown keys, missing required fields, bad types/enums, controls, and secrets.
 */
export function validateItemFieldsAgainstSchema(
  schemaId: string,
  boardSchemas: readonly RoadmapSchemaDef[],
  rawFields: Readonly<Record<string, StoredFieldValue>> | undefined,
  opts: { mode: "create" | "update"; existingFields?: Readonly<Record<string, StoredFieldValue>> | null },
): { ok: true; fields: Record<string, StoredFieldValue> } | SchemaValidationError {
  const defs = allSchemasForBoard(boardSchemas);
  const def = defs.find(s => s.id === schemaId);
  if (def === undefined) {
    if (opts.mode === "update" && rawFields === undefined) {
      return { ok: true, fields: { ...opts.existingFields } };
    }
    return {
      ok: false,
      status: 422,
      error: "schema-invalid",
      message: `Schema "${schemaId}" does not exist on this board.`,
    };
  }

  const incoming: Record<string, StoredFieldValue> = opts.mode === "update"
    ? { ...opts.existingFields, ...rawFields }
    : { ...rawFields };

  // Strip null/empty values on optional fields before Zod validation so clearing an optional field works cleanly.
  const prepared: Record<string, StoredFieldValue> = {};
  const fieldByName = new Map(def.fields.map(f => [f.name, f]));
  for (const [k, v] of Object.entries(incoming)) {
    const f = fieldByName.get(k);
    if (f === undefined) {
      // Pass through so z.strictObject rejects unknown keys cleanly.
      prepared[k] = v;
      continue;
    }
    if (v === null || v === undefined || (typeof v === "string" && v.trim() === "")) {
      if (f.required) {
        return {
          ok: false,
          status: 422,
          error: "schema-invalid",
          message: `Field "${k}" is required by schema ${schemaId}.`,
        };
      }
      continue;
    }
    // Coerce numeric strings when editing from forms/CLI only if it is a strict finite number? No: strict on write!
    // Wait: keep number strictly numeric in TS/JSON APIs so bad string fails with 422 schema-invalid.
    prepared[k] = v;
  }

  const validator = buildZodValidator(def, opts.mode === "update" ? (opts.existingFields ?? null) : null);
  const parsed = validator.safeParse(prepared);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue && issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
    return {
      ok: false,
      status: 422,
      error: "schema-invalid",
      message: `Schema ${schemaId} validation failed (${path}${issue?.message ?? "invalid fields"}).`,
    };
  }

  const normalized: Record<string, StoredFieldValue> = {};
  for (const field of def.fields) {
    const val = parsed.data[field.name];
    if (val === undefined || val === null) continue;
    if (field.kind === "text") {
      const str = String(val);
      const prob = validateRoadmapText(`Field ${field.name}`, str, { maxChars: 1_000, multiline: true, allowEmpty: !field.required });
      if (prob !== null) return { ok: false, status: 422, error: "schema-invalid", message: prob.message };
      normalized[field.name] = str.trim();
    } else if (field.kind === "person") {
      const str = String(val).trim();
      const prob = validateRoadmapText(`Field ${field.name}`, str, { maxChars: 80, multiline: false });
      if (prob !== null) return { ok: false, status: 422, error: "schema-invalid", message: prob.message };
      normalized[field.name] = str;
    } else if (field.kind === "date") {
      const checked = validateIsoDateOrNull(String(val));
      if (!checked.ok || checked.value === null) {
        return { ok: false, status: 422, error: "schema-invalid", message: `Field "${field.name}" must be a valid calendar date.` };
      }
      normalized[field.name] = checked.value;
    } else if (field.kind === "number") {
      normalized[field.name] = Number(val);
    } else if (field.kind === "enum") {
      const str = String(val);
      const prob = validateRoadmapText(`Field ${field.name}`, str, { maxChars: 40, multiline: false });
      if (prob !== null) return { ok: false, status: 422, error: "schema-invalid", message: prob.message };
      normalized[field.name] = str;
    }
  }

  if (Buffer.byteLength(JSON.stringify(normalized), "utf8") > 8_192) {
    return { ok: false, status: 422, error: "schema-invalid", message: "Custom fields exceed 8 KiB." };
  }

  return { ok: true, fields: normalized };
}

/** Parse stored `fields_json` into display strings and detect retired enum values on read. */
export function readStoredItemFields(
  rawJson: unknown,
  schemaId: string,
  boardSchemas: readonly RoadmapSchemaDef[],
): { fields: Record<string, string>; retiredFieldValues: Record<string, string>; schemaRetired: boolean } {
  const defs = allSchemasForBoard(boardSchemas);
  const def = defs.find(s => s.id === schemaId);
  const fields: Record<string, string> = {};
  const retiredFieldValues: Record<string, string> = {};
  if (typeof rawJson !== "string" || rawJson.trim() === "") {
    return { fields, retiredFieldValues, schemaRetired: def === undefined };
  }
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { fields, retiredFieldValues, schemaRetired: def === undefined };
    }
    const fieldByName = new Map(def?.fields.map(f => [f.name, f]) ?? []);
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v === null || v === undefined) continue;
      const str = typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : null;
      if (str === null) continue;
      fields[k] = str;
      const fdef = fieldByName.get(k);
      if (fdef === undefined) {
        retiredFieldValues[k] = str;
      } else if (fdef.kind === "enum" && Array.isArray(fdef.values) && !fdef.values.includes(str)) {
        retiredFieldValues[k] = str;
      }
    }
  } catch {
    // Malformed stored JSON stays empty on read.
  }
  return { fields, retiredFieldValues, schemaRetired: def === undefined };
}

/** Generate a standard draft 2020-12 JSON Schema object for one `RoadmapSchemaDef` (used by Lead/MCP/CLI discovery). */
export function jsonSchemaForRoadmapDef(def: RoadmapSchemaDef): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const field of def.fields) {
    if (field.required) required.push(field.name);
    if (field.kind === "enum") {
      properties[field.name] = { type: "string", enum: field.values ?? [] };
    } else if (field.kind === "number") {
      properties[field.name] = { type: "number" };
    } else if (field.kind === "date") {
      properties[field.name] = { type: "string", format: "date-time" };
    } else if (field.kind === "person") {
      properties[field.name] = { type: "string", maxLength: 80 };
    } else {
      properties[field.name] = { type: "string", maxLength: 1_000 };
    }
  }
  return {
    $id: def.id,
    title: def.title,
    type: "object",
    additionalProperties: false,
    properties,
    ...(required.length > 0 ? { required } : {}),
  };
}
