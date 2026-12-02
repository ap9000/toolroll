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

/** A handoff packet held back while the old run stops, so that run can't read the note meant for the next agent. */
export type WaitingHandoffNote = { body: string; by: string; at: string; toAgent: string; toModel: string };

type StoredTask = { coordinator?: string | null; relayChain: string[]; hops: HandoffRelayHop[]; waitingNote?: WaitingHandoffNote | null };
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

/**
 * File the waiting handoff note as a steering note once the task's builder is the agent it was written for (the
 * worker's pending-agent pass, right after a restart's change applied). A note for another agent is dropped: a newer
 * pick replaced that handoff. Returns whether a note was filed.
 */
export function deliverWaitingHandoffNote(store: Store, taskId: string, builder: { provider: string; model: string }, now: Date): boolean {
  const state = readRelayState(store);
  const entry = state.tasks[taskId];
  const waiting = entry?.waitingNote ?? null;
  if (entry === undefined || waiting === null) return false;
  state.tasks[taskId] = { ...entry, waitingNote: null };
  writeRelayState(store, state);
  if (waiting.toAgent !== builder.provider || waiting.toModel !== builder.model) return false;
  return store.fileSteerNote(taskId, verifiedAuthor(waiting.by), waiting.body, now).ok;
}
