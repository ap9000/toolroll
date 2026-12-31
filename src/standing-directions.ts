/**
 * Standing Directions: durable, plain-English rules scoped globally or to a project.
 *
 * Unlike project memory (RAG/FTS-retrieved decisions) or bounded context briefs, active Standing
 * Directions are ALWAYS injected whole — never RAG-filtered and never truncated — into Lead chat
 * (in the stable per-session context block right after the static system prompt) and into worker
 * plan/build/review prompts.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { scanForSecrets } from "./evidence.js";
import type { Store } from "./store.js";

export const STANDING_DIRECTION_MAX_CHARS = 500;
const STANDING_DIRECTION_SCOPE_MAX_CHARS = 256;
const STANDING_DIRECTIONS_MAX_COUNT = 200;
const WAITING_PER_ACCOUNT = 20;

type StandingDirectionSource = "user" | "lead";

export type StandingDirection = {
  id: string;
  scope: string;
  exactScope?: true;
  account?: string;
  text: string;
  enabled: boolean;
  source: StandingDirectionSource;
  /** Who wrote these words, or the person who has said since that they are theirs. Missing on one saved before this was kept. */
  by?: DirectionWriter;
  /** A person has turned this on. From then on only a person changes it, whoever wrote it. */
  turnedOn?: true;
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
  exactScope?: true;
  account?: string;
  scope?: string;
  text: string;
  enabled?: boolean;
  source?: StandingDirectionSource;
  /** Who is asking. Whatever a program adds stays off until a person turns it on. */
  by: DirectionWriter;
};

/** A person in their signed-in browser or app, the Lead in a turn, or a program with a token. */
export type DirectionWriter = "person" | "lead" | "program";

/** Only a person changes, turns off or removes a direction, except one a program added that no person has turned on yet. Only a person
 * turns one on. One saved before its writer was kept counts as a person's. */
export class DirectionNotTheirs extends Error {}
const PERSONS_ONLY = "Only a person signed in to Toolroll can do this. This connection uses a token.";
export const waitingDirection = (one: StandingDirection): boolean => one.by === "program" && !one.enabled && one.turnedOn !== true;

/** What a person reads before they turn a direction on: its words, and where they apply. */
export const directionDigest = (one: Pick<StandingDirection, "id" | "scope" | "text">): string =>
  createHash("sha256").update(JSON.stringify([one.id, one.scope, one.text])).digest("hex");
/** The direction isn't the one that was shown. Nothing was saved. */
export class DirectionChanged extends Error {
  constructor(readonly current: StandingDirection, message: string) { super(message); }
}
/** Read, compared and written as one step, also against another process: the database's write lock is held throughout. */
const inOneStep = <T>(target: StandingDirectionsTarget, step: () => T): T => typeof target === "string" ? step() : target.transact(step);

export type UpdateStandingDirectionPatch = {
  exactScope?: true;
  text?: string;
  enabled?: boolean;
  scope?: string;
  /** A person read one saved before its writer was kept, and it is theirs. */
  keep?: true;
  /** directionDigest of what the person was shown. */
  saw?: string;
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
    (row["exactScope"] === undefined || row["exactScope"] === true) &&
    (row["account"] === undefined || typeof row["account"] === "string") &&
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

export function directionMatchesProject(direction: Pick<StandingDirection, "scope" | "by" | "exactScope">, project: string): boolean {
  // Folders that differ only in upper and lower case can be two projects, so a saved path is compared as it is.
  if (direction.exactScope) return direction.scope === project;
  const key = scopeKey(direction.scope);
  if (direction.scope === "global" || !key) return false;
  if (key === scopeKey(project)) return true;
  return direction.by !== "program" && !/[\\/]/.test(key) && key === scopeBase(project);
}

export function directionProject(scope: string, projects: readonly string[]): string | undefined {
  if (projects.includes(scope)) return scope;
  const matches = projects.filter(path => directionMatchesProject({ scope }, path));
  return matches.length === 1 ? matches[0] : undefined;
}

export function visibleDirectionProjects(row: StandingDirection, projects: readonly string[], all: readonly string[]): string[] {
  const matches = all.filter(path => directionMatchesProject(row, path));
  return matches.every(path => projects.includes(path)) ? matches : [];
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
        : one.scope === wanted || directionMatchesProject(one, wanted),
    );
  } else if (filter.project !== undefined || (filter.projects !== undefined && filter.projects.length > 0)) {
    const includeGlobal = filter.includeGlobal !== false;
    const projects = [
      ...(filter.project !== undefined && filter.project.trim() !== "" ? [filter.project] : []),
      ...(filter.projects ?? []).filter(one => one.trim() !== ""),
    ];
    rows = rows.filter(one =>
      (includeGlobal && one.scope === "global") ||
      projects.some(proj => directionMatchesProject(one, proj)),
    );
  }
  return sortDirections(rows);
}

/** Read a single standing direction by id, or null if absent. */
export function getStandingDirection(target: StandingDirectionsTarget, id: string): StandingDirection | null {
  return readAll(target).find(one => one.id === id) ?? null;
}

function checkRoom(rows: StandingDirection[], next: StandingDirection): void {
  const waiting = waitingDirection(next);
  const peers = rows.filter(row => row.id !== next.id && (waiting
    ? waitingDirection(row) && row.account === next.account : !waitingDirection(row)));
  if (waiting && peers.length >= WAITING_PER_ACCOUNT) {
    throw new Error(`Each account can have ${WAITING_PER_ACCOUNT} waiting directions. Review or remove one first.`);
  }
  if (!waiting && peers.length >= STANDING_DIRECTIONS_MAX_COUNT) {
    throw new Error(`Standing directions limit reached (${STANDING_DIRECTIONS_MAX_COUNT}). Remove unused rules first.`);
  }
  const lower = next.text.toLowerCase();
  if (peers.some(one => scopeKey(one.scope) === scopeKey(next.scope) && one.text.toLowerCase() === lower)) {
    throw new Error("That standing direction already exists in this scope.");
  }
}

/** Add a new standing direction and persist it atomically. */
export function addStandingDirection(
  target: StandingDirectionsTarget,
  input: AddStandingDirectionInput,
  now = new Date(),
): StandingDirection {
  return inOneStep(target, () => writeAddStandingDirection(target, input, now));
}
function writeAddStandingDirection(
  target: StandingDirectionsTarget,
  input: AddStandingDirectionInput,
  now: Date,
): StandingDirection {
  const checked = validateDirectionText(input.text);
  if (!checked.ok) throw new Error(checked.message);
  const scope = normalizeDirectionScope(input.scope);
  const source: StandingDirectionSource = input.source === "lead" ? "lead" : "user";
  const enabled = input.by === "person" && (input.enabled ?? true);
  const rows = readAll(target, true);
  const iso = now.toISOString();
  const created: StandingDirection = {
    id: `dir_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
    scope,
    text: checked.text,
    enabled,
    source,
    by: input.by,
    ...(input.by === "program" && input.account ? { account: input.account } : {}),
    ...(scope !== "global" && (input.exactScope || input.by === "program") ? { exactScope: true } : {}),
    createdAt: iso,
    updatedAt: iso,
  };
  checkRoom(rows, created);
  writeAll(target, [...rows, created]);
  return created;
}

/** Update an existing standing direction's text, enabled state, or scope. Returns null if not found. */
export function updateStandingDirection(
  target: StandingDirectionsTarget,
  id: string,
  patch: UpdateStandingDirectionPatch,
  by: DirectionWriter,
  now = new Date(),
): StandingDirection | null {
  return inOneStep(target, () => writeUpdateStandingDirection(target, id, patch, by, now));
}
function writeUpdateStandingDirection(
  target: StandingDirectionsTarget,
  id: string,
  patch: UpdateStandingDirectionPatch,
  by: DirectionWriter,
  now: Date,
): StandingDirection | null {
  const rows = readAll(target, true);
  const index = rows.findIndex(one => one.id === id);
  if (index === -1) return null;
  const current = rows[index]!;
  if (by !== "person" && (patch.enabled === true || patch.keep === true || !waitingDirection(current))) throw new DirectionNotTheirs(PERSONS_ONLY);
  // Turning one off needs no reading. Anything else is about the words the person was shown.
  const rewrites = patch.text !== undefined || patch.scope !== undefined;
  const aboutWords = by === "person" && (rewrites || patch.enabled === true || patch.keep === true);
  if (aboutWords && patch.saw === undefined && current.by !== "person")
    throw new DirectionChanged({ ...current }, "Reload this page or update the app, then read this direction again.");
  if (aboutWords && patch.saw !== undefined && patch.saw !== directionDigest(current))
    throw new DirectionChanged({ ...current }, rewrites ? "This direction changed. Read it again before you save yours." : "This direction changed. Read it again before you turn it on.");
  let nextText = current.text;
  if (patch.text !== undefined) {
    const checked = validateDirectionText(patch.text);
    if (!checked.ok) throw new Error(checked.message);
    nextText = checked.text;
  }
  const nextScope = patch.scope !== undefined ? normalizeDirectionScope(patch.scope) : current.scope;
  const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled;
  // Words a person rewrites are theirs from then on, and so is one with no writer that they keep or turn on.
  const theirs = by === "person" && (nextText !== current.text || current.by === undefined && (patch.keep === true || patch.enabled === true));
  const updated: StandingDirection = {
    ...current,
    ...(theirs ? { by } : {}),
    ...(nextEnabled && !current.enabled ? { turnedOn: true as const } : {}),
    scope: nextScope,
    text: nextText,
    enabled: nextEnabled,
    updatedAt: now.toISOString(),
  };
  if (patch.scope !== undefined) {
    if (nextScope !== "global" && (patch.exactScope || by === "program")) updated.exactScope = true;
    else delete updated.exactScope;
  }
  if (rewrites || waitingDirection(current) !== waitingDirection(updated)) checkRoom(rows, updated);
  const next = [...rows];
  next[index] = updated;
  writeAll(target, next);
  return updated;
}

/** Remove a standing direction by id. Returns true if removed, false if not found. */
export function removeStandingDirection(target: StandingDirectionsTarget, id: string, by: DirectionWriter): boolean {
  return inOneStep(target, () => writeRemoveStandingDirection(target, id, by));
}
function writeRemoveStandingDirection(target: StandingDirectionsTarget, id: string, by: DirectionWriter): boolean {
  const rows = readAll(target, true);
  if (by !== "person" && rows.some(one => one.id === id && !waitingDirection(one))) throw new DirectionNotTheirs(PERSONS_ONLY);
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
          return projects.some(proj => directionMatchesProject(one, proj));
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
