/**
 * Durable handoff storage beside the database (or WeakMap for `:memory:` stores):
 * - Per-task HandoffBrief v2 files under `handoff-briefs/brief-<hash>.json`, written atomically (temp + fsync + rename + dir fsync)
 *   with zero cross-task RMW races; unreadable/corrupt brief files throw `HandoffBriefStorageError` rather than returning empty.
 * - Relay chain / waiting note sidecar (`agent-handoffs.json`), also written atomically with file+dir fsync.
 * Kept apart from agent-handoff.ts so the worker's pending-agent pass (local-owner-acts.ts) can deliver a waiting note
 * without importing the handoff engine.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Store, verifiedAuthor } from "./store.js";

/** Thrown when a persisted HandoffBrief file exists but cannot be read, parsed, or verified. */
export class HandoffBriefStorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HandoffBriefStorageError";
  }
}

export type HandoffRelayHop = {
  fromAgent: string;
  toAgent: string;
  toModel: string | null;
  note: string;
  by: string;
  at: string;
};

/**
 * A handoff packet held back while the old run stops, so that run can't read the note meant for the next agent. It is
 * bound to exactly one pending build change: the one written at `at` (pending_agent_change.at) for `toAgent`/`toModel`.
 */
export type WaitingHandoffNote = { body: string; by: string; at: string; toAgent: string; toModel: string };

/** The pending change being applied, as the worker read it (local-owner-acts.ts). */
export type AppliedPick = { phase: "plan" | "build"; provider: string; model: string; at: string };

type StoredTask = {
  coordinator?: string | null;
  relayChain: string[];
  hops: HandoffRelayHop[];
  waitingNote?: WaitingHandoffNote | null;
  savedBrief?: Record<string, unknown> | null;
};
export type StoredRelayState = { version: 1; tasks: Record<string, StoredTask> };

type StoredBriefEnvelope = {
  version: 1;
  taskId: string;
  brief: Record<string, unknown>;
};

const memoryRelayStores = new WeakMap<Store, StoredRelayState>();
const memoryBriefStores = new WeakMap<Store, Map<string, Record<string, unknown>>>();

/** Resolve a work-reads saving-store wrapper back to its root Store instance so `:memory:` maps stay shared. */
function rootStoreOf(store: Store): Store {
  let cur: object = store;
  while (true) {
    const proto = Object.getPrototypeOf(cur) as object | null;
    if (proto === null || proto === Store.prototype || proto === Object.prototype) return cur as Store;
    cur = proto;
  }
}

function fsyncDirectory(dir: string): void {
  let fd: number | null = null;
  try {
    fd = openSync(dir, constants.O_RDONLY);
    fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "EINVAL" && code !== "EBADF" && code !== "EPERM" && code !== "EISDIR") throw error;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/** Write `content` to `file` durably: exclusive temp file + fsync(file) + rename + fsync(dir). */
export function atomicWriteFileDurable(file: string, content: string): void {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  let fd: number | null = null;
  try {
    fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    writeFileSync(fd, content, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
    fsyncDirectory(dir);
  } catch (error) {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
}

function relayStorePath(store: Store): string | null {
  const dbFile = store.databaseFile();
  if (dbFile === null || dbFile === ":memory:") return null;
  return join(dirname(dbFile), "agent-handoffs.json");
}

function taskBriefFilePath(store: Store, taskId: string): string | null {
  const dbFile = store.databaseFile();
  if (dbFile === null || dbFile === ":memory:") return null;
  const key = createHash("sha256").update(taskId).digest("hex").slice(0, 32);
  return join(dirname(dbFile), "handoff-briefs", `brief-${key}.json`);
}

export function readRelayState(store: Store): StoredRelayState {
  const file = relayStorePath(store);
  if (file === null) {
    const existing = memoryRelayStores.get(rootStoreOf(store));
    return existing ? structuredClone(existing) : { version: 1, tasks: {} };
  }
  if (!existsSync(file)) return { version: 1, tasks: {} };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<StoredRelayState>;
    if (parsed && parsed.version === 1 && parsed.tasks && typeof parsed.tasks === "object") {
      return { version: 1, tasks: parsed.tasks };
    }
  } catch { /* a corrupted relay sidecar reads as empty */ }
  return { version: 1, tasks: {} };
}

export function writeRelayState(store: Store, state: StoredRelayState): void {
  const file = relayStorePath(store);
  if (file === null) {
    memoryRelayStores.set(rootStoreOf(store), structuredClone(state));
    return;
  }
  atomicWriteFileDurable(file, JSON.stringify(state, null, 2) + "\n");
}

/** Hold `note` for `taskId` until its pending agent change lands (a newer handoff replaces it). */
export function holdHandoffNote(store: Store, taskId: string, note: WaitingHandoffNote): void {
  const state = readRelayState(store);
  const prev = state.tasks[taskId] ?? { relayChain: [], hops: [] };
  state.tasks[taskId] = { ...prev, waitingNote: note };
  writeRelayState(store, state);
}

/** The note waiting for `taskId`, if any (read before the pending change's write, which files it inside: fileWaitingHandoffNote). */
export function waitingHandoffNoteOf(store: Store, taskId: string): WaitingHandoffNote | null {
  return readRelayState(store).tasks[taskId]?.waitingNote ?? null;
}

/** Whether `note` was written for exactly this pending change: a newer pick, or a planner pick, never takes it. */
export function noteBelongsTo(note: WaitingHandoffNote, pick: AppliedPick): boolean {
  return pick.phase === "build" && note.at === pick.at && note.toAgent === pick.provider && note.toModel === pick.model;
}

/**
 * File `note` as a steering note for `taskId` — called inside the same write that applies its pending change and lets
 * the task go, so the new builder can't start without it. Filing twice is a no-op (a note with this text and sender, filed since it
 * was held, counts as delivered). Returns whether the task has it now.
 */
export function fileWaitingHandoffNote(store: Store, taskId: string, note: WaitingHandoffNote, now: Date): boolean {
  if (handoffNoteFiled(store, taskId, note)) return true;
  return store.fileSteerNote(taskId, verifiedAuthor(note.by), note.body, now).ok;
}

/** Take the waiting note off the sidecar once it is filed or no longer wanted (only that exact note: a newer one stays). */
export function clearWaitingHandoffNote(store: Store, taskId: string, note: WaitingHandoffNote): void {
  const state = readRelayState(store);
  const entry = state.tasks[taskId];
  const waiting = entry?.waitingNote ?? null;
  if (entry === undefined || waiting === null || waiting.at !== note.at || waiting.by !== note.by || waiting.body !== note.body) return;
  state.tasks[taskId] = { ...entry, waitingNote: null };
  writeRelayState(store, state);
}

/** How long a held note may wait with no pending change at all before it is dropped (the change was refused or gone). */
const ORPHAN_NOTE_MS = 10 * 60_000;

/**
 * The worker's sweep of waiting notes (end of applyPendingAgentChanges): a note already filed, or replaced by a newer
 * pending change, comes off the sidecar; one with no pending change left for ten minutes is dropped. A note whose change
 * is still pending stays, and so does one newer than the pending change (its own handoff is about to replace it).
 */
export function sweepWaitingHandoffNotes(store: Store, now: Date): void {
  const state = readRelayState(store);
  let changed = false;
  for (const [taskId, entry] of Object.entries(state.tasks)) {
    const note = entry.waitingNote ?? null;
    if (note === null) continue;
    const ref = store.lookupRef(taskId);
    const pending = ref === null ? undefined : store.handle.prepare("SELECT at FROM pending_agent_change WHERE task_ref = ?").get(ref.id) as { at?: unknown } | undefined;
    // A note newer than the pending change is a handoff still writing its own change (it replaces that one): kept.
    const keep = pending !== undefined
      ? String(pending.at) <= note.at && !handoffNoteFiled(store, taskId, note)
      : !handoffNoteFiled(store, taskId, note) && now.getTime() - Date.parse(note.at) < ORPHAN_NOTE_MS;
    if (keep) continue;
    state.tasks[taskId] = { ...entry, waitingNote: null };
    changed = true;
  }
  if (changed) writeRelayState(store, state);
}

function handoffNoteFiled(store: Store, taskId: string, note: WaitingHandoffNote): boolean {
  const ref = store.lookupRef(taskId);
  if (ref === null) return false;
  return store.handle.prepare("SELECT 1 AS hit FROM task_steer WHERE task_ref = ? AND author = ? AND note = ? AND created_at >= ? LIMIT 1").get(ref.id, note.by, note.body, note.at) !== undefined;
}

/** Persist a task's typed HandoffBrief v2 atomically in its own per-task file (no cross-task RMW races). */
export function saveTaskHandoffBrief(store: Store, taskId: string, brief: Record<string, unknown>): void {
  const file = taskBriefFilePath(store, taskId);
  if (file === null) {
    const root = rootStoreOf(store);
    let map = memoryBriefStores.get(root);
    if (map === undefined) {
      map = new Map();
      memoryBriefStores.set(root, map);
    }
    map.set(taskId, structuredClone(brief));
    return;
  }
  const envelope: StoredBriefEnvelope = { version: 1, taskId, brief };
  atomicWriteFileDurable(file, JSON.stringify(envelope, null, 2) + "\n");
}

/** Restore a previous brief (or remove the per-task file if none existed) when a handoff is rolled back. */
export function restoreTaskHandoffBrief(store: Store, taskId: string, previous: Record<string, unknown> | null): void {
  if (previous !== null) {
    saveTaskHandoffBrief(store, taskId, previous);
    return;
  }
  const file = taskBriefFilePath(store, taskId);
  if (file === null) {
    memoryBriefStores.get(rootStoreOf(store))?.delete(taskId);
    return;
  }
  try {
    unlinkSync(file);
    fsyncDirectory(dirname(file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
  }
}

/**
 * Read a task's persisted HandoffBrief v2, or null when none was saved.
 * Unreadable, malformed, or task-mismatched storage throws `HandoffBriefStorageError` rather than returning empty.
 */
export function readTaskHandoffBrief(store: Store, taskId: string): Record<string, unknown> | null {
  const file = taskBriefFilePath(store, taskId);
  if (file === null) {
    const root = rootStoreOf(store);
    const saved = memoryBriefStores.get(root)?.get(taskId);
    if (saved !== undefined) return structuredClone(saved);
    const legacy = memoryRelayStores.get(root)?.tasks[taskId]?.savedBrief ?? null;
    return legacy !== null && typeof legacy === "object" && !Array.isArray(legacy) ? structuredClone(legacy) : null;
  }
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      // Legacy fallback: check pre-per-file `agent-handoffs.json` only if present; corrupt legacy storage still errors.
      const legacyFile = relayStorePath(store);
      if (legacyFile === null || !existsSync(legacyFile)) return null;
      let legacyRaw: string;
      try {
        legacyRaw = readFileSync(legacyFile, "utf8");
      } catch (legacyErr) {
        throw new HandoffBriefStorageError(`Could not read saved handoff state for ${taskId}: ${(legacyErr as Error).message}`);
      }
      let legacyParsed: Partial<StoredRelayState>;
      try {
        legacyParsed = JSON.parse(legacyRaw) as Partial<StoredRelayState>;
      } catch {
        throw new HandoffBriefStorageError(`Saved handoff state for ${taskId} is corrupt JSON.`);
      }
      if (!legacyParsed || legacyParsed.version !== 1 || !legacyParsed.tasks || typeof legacyParsed.tasks !== "object") {
        throw new HandoffBriefStorageError(`Saved handoff state for ${taskId} has an invalid format.`);
      }
      const saved = legacyParsed.tasks[taskId]?.savedBrief ?? null;
      if (saved === null) return null;
      if (typeof saved !== "object" || Array.isArray(saved) || (saved as Record<string, unknown>)["version"] !== 2) {
        throw new HandoffBriefStorageError(`Saved handoff brief for ${taskId} is invalid.`);
      }
      return saved;
    }
    throw new HandoffBriefStorageError(`Could not read saved handoff brief for ${taskId}: ${(error as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HandoffBriefStorageError(`Saved handoff brief for ${taskId} is corrupt JSON.`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new HandoffBriefStorageError(`Saved handoff brief for ${taskId} is not a JSON object.`);
  }
  const rec = parsed as Partial<StoredBriefEnvelope>;
  if (rec.version !== 1 || rec.taskId !== taskId || typeof rec.brief !== "object" || rec.brief === null || Array.isArray(rec.brief) || rec.brief["version"] !== 2) {
    throw new HandoffBriefStorageError(`Saved handoff brief for ${taskId} failed envelope verification.`);
  }
  return rec.brief;
}

/** Whether `note` is done waiting once `appliedAt`'s pick applied: filed with it, or bound to a pick it replaced. */
export function noteSettledBy(note: WaitingHandoffNote, appliedAt: string): boolean {
  return note.at <= appliedAt;
}
