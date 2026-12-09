/**
 * The handoff sidecar (`agent-handoffs.json` beside the database; a WeakMap for `:memory:` stores): each task's relay
 * chain and hops, and the one handoff note waiting for a restart to land. Kept apart from agent-handoff.ts so the
 * worker's pending-agent pass (local-owner-acts.ts) can deliver a waiting note without importing the handoff engine.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { verifiedAuthor, type Store } from "./store.js";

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

const memoryRelayStores = new WeakMap<Store, StoredRelayState>();

function relayStorePath(store: Store): string | null {
  const dbFile = store.databaseFile();
  if (dbFile === null || dbFile === ":memory:") return null;
  return join(dirname(dbFile), "agent-handoffs.json");
}

export function readRelayState(store: Store): StoredRelayState {
  const file = relayStorePath(store);
  if (file === null) {
    const existing = memoryRelayStores.get(store);
    return existing ? structuredClone(existing) : { version: 1, tasks: {} };
  }
  if (!existsSync(file)) return { version: 1, tasks: {} };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<StoredRelayState>;
    if (parsed && parsed.version === 1 && parsed.tasks && typeof parsed.tasks === "object") {
      return { version: 1, tasks: parsed.tasks };
    }
  } catch { /* a corrupted sidecar reads as empty */ }
  return { version: 1, tasks: {} };
}

export function writeRelayState(store: Store, state: StoredRelayState): void {
  const file = relayStorePath(store);
  if (file === null) {
    memoryRelayStores.set(store, structuredClone(state));
    return;
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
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
 * the task go, so the new builder can't start without it. Filing twice is a no-op (a note with this text, filed since it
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
  if (entry === undefined || waiting === null || waiting.at !== note.at || waiting.body !== note.body) return;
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
  return store.handle.prepare("SELECT 1 AS hit FROM task_steer WHERE task_ref = ? AND note = ? AND created_at >= ? LIMIT 1").get(ref.id, note.body, note.at) !== undefined;
}

/** Persist a task's typed HandoffBrief v2 in the sidecar so fresh runs, previews, and handovers share one record. */
export function saveTaskHandoffBrief(store: Store, taskId: string, brief: Record<string, unknown>): void {
  const state = readRelayState(store);
  const prev = state.tasks[taskId] ?? { relayChain: [], hops: [] };
  state.tasks[taskId] = { ...prev, savedBrief: brief };
  writeRelayState(store, state);
}

/** Read a task's persisted HandoffBrief v2 from the sidecar, or null when none was saved. */
export function readTaskHandoffBrief(store: Store, taskId: string): Record<string, unknown> | null {
  const saved = readRelayState(store).tasks[taskId]?.savedBrief ?? null;
  return saved !== null && typeof saved === "object" && !Array.isArray(saved) ? saved : null;
}

/** Whether `note` is done waiting once `appliedAt`'s pick applied: filed with it, or bound to a pick it replaced. */
export function noteSettledBy(note: WaitingHandoffNote, appliedAt: string): boolean {
  return note.at <= appliedAt;
}
