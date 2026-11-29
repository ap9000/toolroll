/**
 * v193 (ADR 0005 Gate 2, ADR 0006 Slice 3): `passkey_challenges.kind` names `'resume'`, the single-use challenge for
 * `task.resume` (lifting one stopped attempt from the iPhone app with a live passkey). No table, column or saved row is
 * added or changed.
 *
 * The CHECK only widens, so every saved row already satisfies it. The stored DDL is rewritten in place, SQLite's
 * documented procedure for a CHECK change (as v115 and v117 do): every row, rowid and index stays exactly as it was. The
 * old clause must appear exactly once in the table's DDL, or the new one must already be there; anything else refuses
 * to open.
 *
 * Kept apart from the store so the update road can read the lists without it.
 */
import type { Database } from "./store.js";

const PASSKEY_KINDS = "'register', 'approve', 'accept', 'land', 'ship', 'unlock'";

/** The widened clause: its table, the clause before v193, and after. */
export const V193_WIDENED = Object.freeze(["passkey_challenges", `kind IN (${PASSKEY_KINDS})`, `kind IN (${PASSKEY_KINDS}, 'resume')`] as const);

/** The v193 migration's steps, in order (a test seam may stop after each). */
export const V193_STEPS = Object.freeze(["passkey-resume"] as const);

const tableSql = (db: Database, table: string): string | null => {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  return row === undefined || row["sql"] === null ? null : String(row["sql"]);
};
const occurrences = (text: string, part: string): number => text.split(part).length - 1;

/** v193's step, inside the caller's transaction. Idempotent: a clause already widened (a resumed epoch) is left alone. */
export function widenForPasskeyResume(db: Database): void {
  const [table, before, after] = V193_WIDENED;
  const sql = tableSql(db, table);
  if (sql === null) throw new Error(`the ${table} table is missing`);
  if (occurrences(sql, after) === 1 && occurrences(sql, before) === 0) return;
  if (occurrences(sql, before) !== 1 || occurrences(sql, after) !== 0) throw new Error(`the ${table} table has an unknown shape; refusing to widen it`);
  const version = Number(db.prepare("PRAGMA schema_version").get()?.["schema_version"]);
  // Node 24's SQLite opens in defensive mode, which forbids this documented procedure; it is lifted for the rewrite only.
  const defensive = (db as unknown as { enableDefensive?: (active: boolean) => void }).enableDefensive?.bind(db);
  defensive?.(false);
  db.exec("PRAGMA writable_schema = ON");
  try {
    db.prepare("UPDATE sqlite_master SET sql = replace(sql, ?, ?) WHERE type = 'table' AND name = ?").run(before, after, table);
    db.exec(`PRAGMA schema_version = ${version + 1}`);
  } finally {
    db.exec("PRAGMA writable_schema = OFF");
    defensive?.(true);
  }
}

/** v193's shape, as a current or resumed file must hold it: the widened clause exactly once, the old one gone. */
export function passkeyResumeShapeProblem(db: Database): string | null {
  const [table, before, after] = V193_WIDENED;
  const sql = tableSql(db, table);
  if (sql === null) return `the ${table} table is missing`;
  if (occurrences(sql, after) !== 1 || occurrences(sql, before) !== 0) return `the ${table} table has an unknown shape (it can't hold a resume challenge)`;
  return null;
}
