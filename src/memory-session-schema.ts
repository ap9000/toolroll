/**
 * v235: memory_session.kind admits 'gemini', so the memory pass can record Gemini CLI sessions it collects from
 * ~/.gemini/tmp alongside Claude Code and Codex sessions. The table is rebuilt with the preserving rebuild: every row,
 * rowid and index kept, the catalog compared before and after.
 */
import { catalogOf, occurrences, rebuildPreserving, tableSql } from "./acp-providers-schema.js";
import type { Database } from "./store.js";

export const V235_STEPS = Object.freeze(["gemini-memory-sessions"] as const);
export const V234_MEMORY_SESSION_KIND_CHECK = "CHECK(kind IN ('claude','codex','lead','crew'))";
export const V235_MEMORY_SESSION_KIND_CHECK = "CHECK(kind IN ('claude','codex','gemini','lead','crew'))";

export function geminiMemorySessionsShapeProblem(db: Database): string | null {
  const sql = tableSql(db, "memory_session");
  if (sql === null) return "the memory_session table is missing";
  if (occurrences(sql, V235_MEMORY_SESSION_KIND_CHECK) !== 1) return "memory_session cannot record Gemini sessions";
  return null;
}

export function adoptGeminiMemorySessions(db: Database): void {
  const sql = tableSql(db, "memory_session");
  if (sql === null) throw new Error("missing memory_session");
  if (occurrences(sql, V235_MEMORY_SESSION_KIND_CHECK) === 1) return;
  if (occurrences(sql, V234_MEMORY_SESSION_KIND_CHECK) !== 1) throw new Error("unknown shape for memory_session migration");
  rebuildPreserving(db, [{ table: "memory_session", sql: sql.replace(V234_MEMORY_SESSION_KIND_CHECK, V235_MEMORY_SESSION_KIND_CHECK), before: catalogOf(db, "memory_session") }], 235);
}
