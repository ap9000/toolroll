/**
 * Chat v2's canonical keys (unified/chat-v2.md §2). Every new table keys its rows by these texts, and every reader
 * parses them here, so one grammar names a thread and a message everywhere: the console, the apps, the phone, the TUI.
 *
 *   ThreadKey   lead:<lead_thread.id> | team:<team_conversation.id> | direct:<direct_chat_thread.id> | task:<task id> | project:<repo path>
 *   MessageKey  lm:<lead_message.id> | dct:<direct_chat_turn.id>:u | dct:<id>:a | aside:<thread_aside.id> | upd:<run>:<seq> | pin:<thread_pin.id>
 *
 * A leaf: it imports nothing of the store.
 */

export type ThreadKey =
  | { kind: "lead"; thread: number }
  | { kind: "team"; conversation: string }
  | { kind: "direct"; thread: string }
  | { kind: "task"; task: string }
  | { kind: "project"; repo: string };

export type MessageKey =
  | { kind: "lm"; id: number }
  | { kind: "dct"; turn: string; side: "u" | "a" }
  | { kind: "aside"; id: number }
  | { kind: "upd"; run: number; seq: number }
  | { kind: "pin"; id: number };

const INT = /^(?:0|[1-9]\d{0,15})$/;
/** team_conversation ids are UUIDs; direct chat and ACP ids are 32 hex digits; tests and imports use short slugs. */
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const KEY_MAX = 4200;

const int = (text: string): number | null => (INT.test(text) ? Number(text) : null);

export function parseThreadKey(text: unknown): ThreadKey | null {
  if (typeof text !== "string" || text.length > KEY_MAX) return null;
  const at = text.indexOf(":");
  if (at < 0) return null;
  const kind = text.slice(0, at), rest = text.slice(at + 1);
  switch (kind) {
    case "lead": { const thread = int(rest); return thread === null ? null : { kind, thread }; }
    case "team": return SLUG.test(rest) ? { kind, conversation: rest } : null;
    case "direct": return SLUG.test(rest) ? { kind, thread: rest } : null;
    case "task": return SLUG.test(rest) ? { kind, task: rest } : null;
    case "project": return rest.startsWith("/") && rest.length <= 4096 && !/[\x00-\x1f\x7f]/.test(rest) ? { kind, repo: rest } : null;
    default: return null;
  }
}

export function threadKeyText(key: ThreadKey): string {
  switch (key.kind) {
    case "lead": return `lead:${key.thread}`;
    case "team": return `team:${key.conversation}`;
    case "direct": return `direct:${key.thread}`;
    case "task": return `task:${key.task}`;
    case "project": return `project:${key.repo}`;
  }
}

export function parseMessageKey(text: unknown): MessageKey | null {
  if (typeof text !== "string" || text.length > 200) return null;
  const parts = text.split(":");
  const kind = parts[0];
  if (kind === "lm" && parts.length === 2) { const id = int(parts[1]!); return id === null ? null : { kind, id }; }
  if (kind === "aside" && parts.length === 2) { const id = int(parts[1]!); return id === null ? null : { kind, id }; }
  if (kind === "pin" && parts.length === 2) { const id = int(parts[1]!); return id === null ? null : { kind, id }; }
  if (kind === "dct" && parts.length === 3 && SLUG.test(parts[1]!) && (parts[2] === "u" || parts[2] === "a")) return { kind, turn: parts[1]!, side: parts[2] };
  if (kind === "upd" && parts.length === 3) { const run = int(parts[1]!), seq = int(parts[2]!); return run === null || seq === null ? null : { kind, run, seq }; }
  return null;
}

export function messageKeyText(key: MessageKey): string {
  switch (key.kind) {
    case "lm": return `lm:${key.id}`;
    case "dct": return `dct:${key.turn}:${key.side}`;
    case "aside": return `aside:${key.id}`;
    case "upd": return `upd:${key.run}:${key.seq}`;
    case "pin": return `pin:${key.id}`;
  }
}

/**
 * A timeline position: the item's time, its source's rank at equal times, its number within the source, and its key.
 * Two items never share a position, so a page boundary is exact and a page re-read after new writes is stable.
 */
export type TimelinePosition = { readonly ts: string; readonly rank: number; readonly seq: number; readonly key: string };

export function comparePositions(a: TimelinePosition, b: TimelinePosition): number {
  if (a.ts !== b.ts) return a.ts < b.ts ? -1 : 1;
  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.seq !== b.seq) return a.seq - b.seq;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/** An opaque cursor a client hands back unchanged: the position, base64url of its JSON. */
export function encodeCursor(position: TimelinePosition): string {
  return Buffer.from(JSON.stringify([position.ts, position.rank, position.seq, position.key]), "utf8").toString("base64url");
}

export function decodeCursor(text: unknown): TimelinePosition | null {
  if (typeof text !== "string" || text.length === 0 || text.length > 512 || !/^[A-Za-z0-9_-]+$/.test(text)) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(text, "base64url").toString("utf8")); } catch { return null; }
  if (!Array.isArray(parsed) || parsed.length !== 4) return null;
  const [ts, rank, seq, key] = parsed as unknown[];
  if (typeof ts !== "string" || !ISO.test(ts) || typeof rank !== "number" || !Number.isSafeInteger(rank) || rank < 0) return null;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0 || typeof key !== "string" || parseMessageKey(key) === null && !/^anchor:\d{1,15}$/.test(key)) return null;
  return { ts, rank, seq, key };
}
