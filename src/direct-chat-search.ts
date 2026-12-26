import { rewriteClonePaths } from "./agent-thread/clone-paths.js";
import type { Store } from "./store.js";

/** One Direct Chat turn (or a chat's title) that matches the Search page's words. */
type DirectChatSearchHit = {
  threadId: string;
  /** The chat's title. */
  title: string;
  repo: string;
  /** Where the words were found. */
  matched: "title" | "prompt" | "reply";
  /** A short piece of the matching text around the first word found. */
  snippet: string;
  href: string;
  at: string;
};

const DIRECT_CHAT_SEARCH_LIMIT = 20;
/** At most this many hits from one chat, so one chat with many matching turns can't crowd out the others. */
const DIRECT_CHAT_SEARCH_PER_THREAD = 3;
const SNIPPET = 160;

type Row = { id: string; title: string; repo: string; clone_path: string; updated_at: string; seq: number | null; user_prompt: string | null; assistant_text: string | null; turn_at: string | null };

const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

/** A window of `text` around the first of `words` it holds, cut to about SNIPPET characters. */
function directChatSnippet(text: string, words: readonly string[]): string {
  const one = flat(text);
  if (one.length <= SNIPPET) return one;
  const lower = one.toLowerCase();
  const found = words.map(word => lower.indexOf(word)).filter(i => i >= 0);
  const at = found.length === 0 ? 0 : Math.min(...found);
  const start = Math.max(0, Math.min(at - 40, one.length - SNIPPET));
  const end = Math.min(one.length, start + SNIPPET);
  return (start > 0 ? "…" : "") + one.slice(start, end) + (end < one.length ? "…" : "");
}

/**
 * Direct Chat turns of one owner whose prompt or reply, or whose chat's title, hold every one of `words`
 * (case-insensitive, anywhere in the text). Only that owner's chats that are not deleted (archived_at IS NULL) are
 * read, and only chats whose repo `reachable` accepts. Newest chats first; at most `limit` hits (default
 * DIRECT_CHAT_SEARCH_LIMIT), one per matching prompt or reply. A chat whose title matches shows once, as a title hit,
 * unless one of its turns already matched. The owner's name is enough: an account's name is never given to anyone else,
 * and its generation also moves with a new password, which must not hide the person's own chats.
 * Reads the tables directly: no index, no schema change.
 */
export function searchDirectChats(store: Store, input: { owner: string; words: readonly string[]; reachable: (repo: string) => boolean; limit?: number }): DirectChatSearchHit[] {
  const words = input.words.map(word => word.toLowerCase()).filter(Boolean);
  if (input.owner === "" || words.length === 0) return [];
  const limit = input.limit ?? DIRECT_CHAT_SEARCH_LIMIT;
  // Matching happens in SQL, so only rows that can match are read. SQLite's lower() and LIKE fold ASCII case only, so a
  // word with a non-ASCII character is left to the Unicode-aware check below (the SQL filter only ever narrows ASCII words).
  const sqlWords = words.filter(word => /^[\x00-\x7f]*$/.test(word));
  const like = (word: string) => "%" + word.replace(/[\\%_]/g, ch => "\\" + ch) + "%";
  const every = (column: string) => sqlWords.map(() => `lower(coalesce(${column}, '')) LIKE ? ESCAPE '\\'`).join(" AND ");
  const patterns = sqlWords.map(like);
  const matchSql = sqlWords.length === 0 ? "" : ` AND ((${every("th.title")}) OR (${every("t.user_prompt")}) OR (${every("t.assistant_text")}))`;
  const rows = store.handle.prepare(`
    SELECT th.id, th.title, th.repo, th.clone_path, th.updated_at, t.seq, t.user_prompt, t.assistant_text, t.created_at AS turn_at
    FROM direct_chat_thread th
    LEFT JOIN direct_chat_turn t ON t.thread_id = th.id
    WHERE th.owner = ? AND th.archived_at IS NULL${matchSql}
    ORDER BY th.updated_at DESC, th.id, t.seq DESC
  `).all(input.owner, ...(sqlWords.length === 0 ? [] : [...patterns, ...patterns, ...patterns])) as Row[];
  const holds = (text: string) => { const lower = text.toLowerCase(); return words.every(word => lower.includes(word)); };
  const hits: DirectChatSearchHit[] = [];
  const turnMatched = new Set<string>();
  const titleOnly: DirectChatSearchHit[] = [];
  for (const row of rows) {
    if (!input.reachable(row.repo)) continue;
    const href = `/direct-chats/${row.id}`;
    const prompt = row.user_prompt ?? "", reply = row.assistant_text ?? "";
    const at = row.turn_at ?? row.updated_at;
    if (row.seq !== null && holds(prompt)) { hits.push({ threadId: row.id, title: row.title, repo: row.repo, matched: "prompt", snippet: directChatSnippet(prompt, words), href, at }); turnMatched.add(row.id); }
    if (row.seq !== null && holds(reply)) { hits.push({ threadId: row.id, title: row.title, repo: row.repo, matched: "reply", snippet: directChatSnippet(rewriteClonePaths(reply, row.clone_path), words), href, at }); turnMatched.add(row.id); }
    if (holds(row.title) && !titleOnly.some(hit => hit.threadId === row.id)) titleOnly.push({ threadId: row.id, title: row.title, repo: row.repo, matched: "title", snippet: directChatSnippet(row.title, words), href, at: row.updated_at });
  }
  // Title hits slot in where their chat first appears; keep chat order by merging on thread order.
  const order = [...new Set(rows.map(row => row.id))];
  const all = [...hits, ...titleOnly.filter(hit => !turnMatched.has(hit.threadId))];
  const rank = (hit: DirectChatSearchHit) => order.indexOf(hit.threadId);
  const perThread = new Map<string, number>();
  return all.map((hit, i) => ({ hit, i })).sort((a, b) => rank(a.hit) - rank(b.hit) || a.i - b.i).map(one => one.hit)
    .filter(hit => { const n = (perThread.get(hit.threadId) ?? 0) + 1; perThread.set(hit.threadId, n); return n <= DIRECT_CHAT_SEARCH_PER_THREAD; })
    .slice(0, limit);
}
