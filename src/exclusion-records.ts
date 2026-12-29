/**
 * The few records a sign-in helper reads: every folder an agent can write. The helper's three seconds include its own
 * start, so it opens the database here instead of loading the whole Store (537 files, most of a slow Mac's budget).
 */
import { statSync } from "node:fs";
import { createRequire } from "node:module";
import type { Database } from "./store.js";

/** What excludedFolders reads. The Store answers it too. */
export type ExclusionStore = {
  databaseFile(): string | null;
  knownRepos(): string[];
  listProjects(): readonly { path: string }[];
  listWorktrees(): readonly { path: string }[];
};
export type ExclusionRecords = ExclusionStore & { databaseFileCurrent(): boolean; close(): void };

export const KNOWN_REPOS_SQL = "SELECT DISTINCT repo AS path FROM task_ref WHERE repo IS NOT NULL UNION SELECT DISTINCT repo FROM capability UNION SELECT DISTINCT repo FROM publication_grant";

/** The file itself, so one swapped in at the same path is never taken for the one the console opened. */
export function databaseFileIdentity(file: string): string | null {
  try {
    const found = statSync(file, { bigint: true });
    return found.isFile() ? `${found.dev}:${found.ino}` : null;
  } catch { return null; }
}

/** Read-only, and only the exact file and schema the console has open. Anything else is null, and the caller refuses. */
export function openExclusionRecords(file: string, identity: string | null, schema: number): ExclusionRecords | null {
  const current = () => identity !== null && databaseFileIdentity(file) === identity;
  if (!current()) return null;
  let db: Database | undefined;
  try {
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (path: string, options: { readOnly: boolean }) => Database };
    const opened = db = new DatabaseSync(file, { readOnly: true });
    opened.exec("PRAGMA busy_timeout = 3000");
    const versions = opened.prepare("SELECT typeof(version) AS kind, CAST(version AS TEXT) AS text FROM schema_version").all();
    if (versions.length !== 1 || versions[0]!["kind"] !== "integer" || versions[0]!["text"] !== String(schema) || !current()) {
      opened.close();
      return null;
    }
    const paths = (sql: string) => opened.prepare(sql).all().map(row => String(row["path"]));
    return {
      databaseFile: () => file,
      databaseFileCurrent: current,
      knownRepos: () => paths(KNOWN_REPOS_SQL),
      listProjects: () => paths("SELECT path FROM project").map(path => ({ path })),
      listWorktrees: () => paths("SELECT path FROM worktree").map(path => ({ path })),
      close: () => opened.close(),
    };
  } catch {
    db?.close();
    return null;
  }
}
