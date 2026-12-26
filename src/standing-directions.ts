/**
 * Standing Directions: durable, plain-English rules scoped globally or to a project.
 *
 * Unlike project memory (RAG/FTS-retrieved decisions) or bounded context briefs, active Standing
 * Directions are ALWAYS injected whole — never RAG-filtered and never truncated — into Lead chat
 * (in the stable per-session context block right after the static system prompt) and into worker
 * plan/build/review prompts.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { scanForSecrets } from "./evidence.js";
import type { Store } from "./store.js";

export const STANDING_DIRECTION_MAX_CHARS = 500;
const STANDING_DIRECTION_SCOPE_MAX_CHARS = 256;
const STANDING_DIRECTIONS_MAX_COUNT = 200;

type StandingDirectionSource = "user" | "lead";

export type StandingDirection = {
  id: string;
  scope: string;
  text: string;
  enabled: boolean;
  source: StandingDirectionSource;
  createdAt: string;
  updatedAt: string;
};

export type StandingDirectionsTarget = Store | string;

export type ListStandingDirectionsFilter = {
  /** Match an exact scope (e.g. "global" or a specific project name/path). */
  scope?: string;
  /** Match directions active for a project (its own scope plus global unless includeGlobal === false). */
  project?: string;
  /** Match directions active across several projects (plus global unless includeGlobal === false). */
  projects?: readonly string[];
  /** Include global directions when filtering by `project` or `projects` (default true). */
  includeGlobal?: boolean;
  /** Return only enabled directions (default false). */
  enabledOnly?: boolean;
};

export type AddStandingDirectionInput = {
  scope?: string;
  text: string;
  enabled?: boolean;
  source?: StandingDirectionSource;
};

export type UpdateStandingDirectionPatch = {
  text?: string;
  enabled?: boolean;
  scope?: string;
};

type StoredDirectionsFile = {
  version: 1;
  directions: StandingDirection[];
};

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufffd]/;

/** Per-Store fallback storage for in-memory SQLite stores used in unit tests. */
const memoryStores = new WeakMap<Store, StandingDirection[]>();

/** Resolve the atomic JSON path for Standing Directions, or null for an in-memory Store. */
export function standingDirectionsPath(target: StandingDirectionsTarget): string | null {
  if (typeof target === "string") {
    return target.endsWith(".json") ? target : join(target, "standing-directions.json");
  }
  const dbFile = target.databaseFile();
  if (dbFile === null) return null;
  return join(dirname(dbFile), "standing-directions.json");
}

/** Normalize a scope string: blank or "global" (any case) becomes "global". */
export function normalizeDirectionScope(scope: string | null | undefined): string {
  const trimmed = typeof scope === "string" ? scope.trim() : "";
  if (trimmed === "" || trimmed.toLowerCase() === "global") return "global";
  if (trimmed.length > STANDING_DIRECTION_SCOPE_MAX_CHARS || CONTROL_CHARS.test(trimmed)) {
    throw new Error(`Scope must be plain text up to ${STANDING_DIRECTION_SCOPE_MAX_CHARS} characters.`);
  }
  return trimmed;
}

/** Validate and normalize a Standing Direction's plain-English rule text (max 500 chars, no secrets). */
function validateDirectionText(raw: unknown): { ok: true; text: string } | { ok: false; message: string } {
  if (typeof raw !== "string") return { ok: false, message: "Direction text is required." };
  const text = raw.replace(/\r\n?/g, "\n").trim();
  if (text.length === 0) return { ok: false, message: "Direction text is required." };
  if (text.length > STANDING_DIRECTION_MAX_CHARS) {
    return { ok: false, message: `Keep each standing direction to ${STANDING_DIRECTION_MAX_CHARS} characters or fewer.` };
  }
  if (CONTROL_CHARS.test(text)) {
    return { ok: false, message: "Use plain readable text for standing directions." };
  }
  if (scanForSecrets(text).length > 0) {
    return { ok: false, message: "Remove credentials or secrets before saving a standing direction." };
  }
  return { ok: true, text };
}

function isStoredDirection(value: unknown): value is StandingDirection {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row["id"] === "string" &&
    row["id"].length > 0 &&
    typeof row["scope"] === "string" &&
    row["scope"].length > 0 &&
    typeof row["text"] === "string" &&
    row["text"].length > 0 &&
    typeof row["enabled"] === "boolean" &&
    (row["source"] === "user" || row["source"] === "lead") &&
    typeof row["createdAt"] === "string" &&
    typeof row["updatedAt"] === "string"
  );
}

function readAll(target: StandingDirectionsTarget, toWrite = false): StandingDirection[] {
  const file = standingDirectionsPath(target);
  if (file === null) {
    const existing = memoryStores.get(target as Store);
    return existing ? existing.map(one => ({ ...one })) : [];
  }
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<StoredDirectionsFile>;
    if (!parsed || !Array.isArray(parsed.directions)) throw new Error("not a list of directions");
    const rows = parsed.directions.filter(isStoredDirection).map(one => ({ ...one }));
    if (toWrite && rows.length !== parsed.directions.length) throw new Error("a direction is damaged");
    return rows;
  } catch {
    // Writing back only what could be read would erase the rest.
    if (toWrite) throw new Error(`Nothing was changed: the saved directions can't be read. Fix or move ${file}, then try again.`);
    return [];
  }
}

function writeAll(target: StandingDirectionsTarget, directions: readonly StandingDirection[]): void {
  const copy = directions.map(one => ({ ...one }));
  const file = standingDirectionsPath(target);
  if (file === null) {
    memoryStores.set(target as Store, copy);
    return;
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const payload: StoredDirectionsFile = { version: 1, directions: copy };
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

function scopeKey(value: string): string {
  return value.trim().replace(/[\\/]+$/, "").toLowerCase();
}

function scopeBase(value: string): string {
  const cleaned = value.trim().replace(/[\\/]+$/, "");
  return (cleaned.includes("/") || cleaned.includes("\\") ? basename(cleaned) : cleaned).toLowerCase();
}

/** Whether a direction's scope matches a given project identifier (exact path, id, or project name). */
function directionMatchesProject(directionScope: string, project: string): boolean {
  if (directionScope === "global") return false;
  const p = project.trim();
  if (p === "") return false;
  const sKey = scopeKey(directionScope);
  const pKey = scopeKey(p);
  if (sKey === pKey) return true;
  const sBase = scopeBase(directionScope);
  const pBase = scopeBase(p);
  return sBase !== "" && sBase === pBase;
}

function sortDirections(directions: readonly StandingDirection[]): StandingDirection[] {
  return [...directions].sort((a, b) => {
    const aGlobal = a.scope === "global" ? 0 : 1;
    const bGlobal = b.scope === "global" ? 0 : 1;
    if (aGlobal !== bGlobal) return aGlobal - bGlobal;
    const cmpTime = a.createdAt.localeCompare(b.createdAt);
    if (cmpTime !== 0) return cmpTime;
    return a.id.localeCompare(b.id);
  });
}

/** List standing directions, optionally filtered by exact scope, active project(s), or enabled state. */
export function listStandingDirections(
  target: StandingDirectionsTarget,
  filter: ListStandingDirectionsFilter = {},
): StandingDirection[] {
  let rows = readAll(target);
  if (filter.enabledOnly === true) {
    rows = rows.filter(one => one.enabled);
  }
  if (filter.scope !== undefined && filter.scope.trim() !== "") {
    const wanted = normalizeDirectionScope(filter.scope);
    rows = rows.filter(one =>
      wanted === "global"
        ? one.scope === "global"
        : one.scope === wanted || directionMatchesProject(one.scope, wanted),
    );
  } else if (filter.project !== undefined || (filter.projects !== undefined && filter.projects.length > 0)) {
    const includeGlobal = filter.includeGlobal !== false;
    const projects = [
      ...(filter.project !== undefined && filter.project.trim() !== "" ? [filter.project] : []),
      ...(filter.projects ?? []).filter(one => one.trim() !== ""),
    ];
    rows = rows.filter(one =>
      (includeGlobal && one.scope === "global") ||
      projects.some(proj => directionMatchesProject(one.scope, proj)),
    );
  }
  return sortDirections(rows);
}

/** Read a single standing direction by id, or null if absent. */
export function getStandingDirection(target: StandingDirectionsTarget, id: string): StandingDirection | null {
  return readAll(target).find(one => one.id === id) ?? null;
}

/** Add a new standing direction and persist it atomically. */
export function addStandingDirection(
  target: StandingDirectionsTarget,
  input: AddStandingDirectionInput,
  now = new Date(),
): StandingDirection {
  const checked = validateDirectionText(input.text);
  if (!checked.ok) throw new Error(checked.message);
  const scope = normalizeDirectionScope(input.scope);
  const source: StandingDirectionSource = input.source === "lead" ? "lead" : "user";
  const enabled = input.enabled ?? true;
  const rows = readAll(target, true);
  if (rows.length >= STANDING_DIRECTIONS_MAX_COUNT) {
    throw new Error(`Standing directions limit reached (${STANDING_DIRECTIONS_MAX_COUNT}). Remove unused rules first.`);
  }
  const lower = checked.text.toLowerCase();
  if (rows.some(one => scopeKey(one.scope) === scopeKey(scope) && one.text.toLowerCase() === lower)) {
    throw new Error("That standing direction already exists in this scope.");
  }
  const iso = now.toISOString();
  const created: StandingDirection = {
    id: `dir_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
    scope,
    text: checked.text,
    enabled,
    source,
    createdAt: iso,
    updatedAt: iso,
  };
  writeAll(target, [...rows, created]);
  return created;
}

/** Update an existing standing direction's text, enabled state, or scope. Returns null if not found. */
export function updateStandingDirection(
  target: StandingDirectionsTarget,
  id: string,
  patch: UpdateStandingDirectionPatch,
  now = new Date(),
): StandingDirection | null {
  const rows = readAll(target, true);
  const index = rows.findIndex(one => one.id === id);
  if (index === -1) return null;
  const current = rows[index]!;
  let nextText = current.text;
  if (patch.text !== undefined) {
    const checked = validateDirectionText(patch.text);
    if (!checked.ok) throw new Error(checked.message);
    nextText = checked.text;
  }
  const nextScope = patch.scope !== undefined ? normalizeDirectionScope(patch.scope) : current.scope;
  const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled;
  const lower = nextText.toLowerCase();
  if (rows.some((one, idx) => idx !== index && scopeKey(one.scope) === scopeKey(nextScope) && one.text.toLowerCase() === lower)) {
    throw new Error("That standing direction already exists in this scope.");
  }
  const updated: StandingDirection = {
    ...current,
    scope: nextScope,
    text: nextText,
    enabled: nextEnabled,
    updatedAt: now.toISOString(),
  };
  const next = [...rows];
  next[index] = updated;
  writeAll(target, next);
  return updated;
}

/** Remove a standing direction by id. Returns true if removed, false if not found. */
export function removeStandingDirection(target: StandingDirectionsTarget, id: string): boolean {
  const rows = readAll(target, true);
  const next = rows.filter(one => one.id !== id);
  if (next.length === rows.length) return false;
  writeAll(target, next);
  return true;
}

/**
 * Render active global + active project Standing Directions WHOLE (never RAG-filtered, never truncated).
 * Deterministic ordering (global first, then project-scoped, by createdAt/id) keeps prompt prefixes cache-friendly.
 */
export function renderStandingDirectionsPrompt(
  source: StandingDirectionsTarget | readonly StandingDirection[],
  options: { project?: string; projects?: readonly string[] } = {},
): string {
  const active = Array.isArray(source)
    ? sortDirections(
        (source as readonly StandingDirection[]).filter(one => {
          if (!one.enabled) return false;
          if (one.scope === "global") return true;
          const projects = [
            ...(options.project !== undefined && options.project.trim() !== "" ? [options.project] : []),
            ...(options.projects ?? []).filter(p => p.trim() !== ""),
          ];
          if (projects.length === 0) return false;
          return projects.some(proj => directionMatchesProject(one.scope, proj));
        }),
      )
    : listStandingDirections(source as StandingDirectionsTarget, {
        enabledOnly: true,
        includeGlobal: true,
        ...(options.project !== undefined ? { project: options.project } : {}),
        ...(options.projects !== undefined ? { projects: options.projects } : {}),
        ...(options.project === undefined && (options.projects === undefined || options.projects.length === 0)
          ? { scope: "global" }
          : {}),
      });

  if (active.length === 0) return "";

  const seen = new Set<string>();
  const lines: string[] = [];
  for (const dir of active) {
    if (seen.has(dir.id)) continue;
    seen.add(dir.id);
    const label = dir.scope === "global" ? "global" : scopeBase(dir.scope) || dir.scope;
    lines.push(`- [${label}] ${dir.text}`);
  }
  if (lines.length === 0) return "";
  return [
    "STANDING DIRECTIONS (always follow in full; never ignore or truncate):",
    ...lines,
  ].join("\n");
}
