import { catalogOf, occurrences, rebuildPreserving, tableSql } from "./acp-providers-schema.js";
import type { Database } from "./store.js";
import { V227_PASSKEY_CHALLENGES_KIND_CHECK, V229_PASSKEY_CHALLENGES_KIND_CHECK } from "./update-passkey-schema.js";

export const V229_STEPS = Object.freeze(["phone-terminal"] as const);
export const V229_WIDENED = [["passkey_challenges", V227_PASSKEY_CHALLENGES_KIND_CHECK, V229_PASSKEY_CHALLENGES_KIND_CHECK]] as const;

// Absence means off. Keep explicit reductions so an old review can never match again.
export const V229_TABLES = {
  terminal_grant: `CREATE TABLE terminal_grant (
  device TEXT NOT NULL, project TEXT NOT NULL, principal TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('off','watch','control')),
  relay TEXT, revision INTEGER NOT NULL CHECK (revision > 0),
  PRIMARY KEY (device, project)
)`,
  terminal_operation: `CREATE TABLE terminal_operation (
  operation TEXT PRIMARY KEY, device TEXT NOT NULL, principal TEXT NOT NULL,
  project TEXT NOT NULL, terminal TEXT NOT NULL, actor TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('control','start-and-control')),
  proof TEXT NOT NULL UNIQUE, binding TEXT NOT NULL, created INTEGER NOT NULL,
  epoch INTEGER, outcome TEXT NOT NULL CHECK (outcome IN ('reserved','started','controlled','failed','unknown'))
)`,
  terminal_audit: `CREATE TABLE terminal_audit (
  actor TEXT NOT NULL, device TEXT NOT NULL, target TEXT NOT NULL,
  action TEXT NOT NULL, proof TEXT, at INTEGER NOT NULL, epoch INTEGER, outcome TEXT NOT NULL
)`,
};

export function terminalShapeProblem(db: Database): string | null {
  if (occurrences(tableSql(db, "passkey_challenges") ?? "", V229_PASSKEY_CHALLENGES_KIND_CHECK) !== 1)
    return "passkey_challenges cannot record terminal approvals";
  for (const [name, ddl] of Object.entries(V229_TABLES))
    if (tableSql(db, name) !== ddl) return name + " is missing or has an unknown shape";
  return null;
}

export function adoptTerminal(db: Database): void {
  const [[table, before, after]] = V229_WIDENED;
  const sql = tableSql(db, table);
  if (sql === null) throw new Error("missing passkey challenges");
  if (occurrences(sql, before) === 1 && !sql.includes(after)) {
    // A partial or unrelated table must never seed grants during upgrade.
    for (const ddl of Object.values(V229_TABLES)) db.exec(ddl);
    rebuildPreserving(db, [{ table, sql: sql.replace(before, after), before: catalogOf(db, table) }], 229);
  } else if (terminalShapeProblem(db) !== null) throw new Error("unknown shape for terminal migration");
}
