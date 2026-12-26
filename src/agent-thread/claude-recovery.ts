import type { Store } from "../store.js";

export const CLAUDE_INTERRUPTED = "Claude couldn't resume safely. Check what changed before continuing.";
export const INTERRUPTED_QUEUE = "Your queued message will go out with your next message.";

// A queued batch has a synthetic request id. Pin each original request to its turn
// in the admission transaction, before the wrapper can run and before either queue
// file changes. A thread's sequence numbers are unique until a rewind.
const prefix = (thread: string) => `chat-carry:${thread}:`;

export function recordCarriedRequest(store: Store, thread: string, request: string, seq: number, now: Date) {
  store.handle.prepare("INSERT INTO service_cursor(key,value,updated_at) VALUES (?,?,?)")
    .run(prefix(thread) + request, seq, now.toISOString());
}

export function forgetCarriedSince(store: Store, thread: string, seq: number) {
  store.handle.prepare("DELETE FROM service_cursor WHERE key GLOB ? AND value >= ?").run(prefix(thread) + "*", seq);
}

export function carriedRequest(store: Store, thread: string, request: string): string | undefined {
  const seq = store.serviceCursor(prefix(thread) + request);
  if (!seq) return undefined;
  const id = store.handle.prepare("SELECT id FROM direct_chat_turn WHERE thread_id=? AND seq=?").get(thread, seq)?.["id"];
  return typeof id === "string" ? id : undefined;
}

/** The phone also needs the original sender of messages that landed just before a crash. */
export function carriedByThread(store: Store, thread: string): [string, string][] {
  const start = prefix(thread);
  return store.handle.prepare(`SELECT c.key, t.id FROM service_cursor c JOIN direct_chat_turn t
    ON t.thread_id=? AND t.seq=c.value WHERE c.key GLOB ? ORDER BY c.rowid DESC LIMIT 200`)
    .all(thread, start + "*").reverse().map(row => [String(row["key"]).slice(start.length), String(row["id"])]);
}
