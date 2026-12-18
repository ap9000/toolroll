/**
 * v233: passkeys that sign a person in to the web console.
 *
 * Kept apart from `account_passkeys` (ADR 0005), which proves approvals: no approval code reads these tables, so a key
 * made for signing in can never approve, merge or release anything. Strictly additive: two tables, and the passkey a
 * browser session was opened with, so removing the key ends the sessions it opened.
 */
import type { Database } from "./store.js";

export const V233_STEPS = Object.freeze(["web-login-passkeys"] as const);

export const V233_SESSION_COLUMN = "login_passkey TEXT";

/** Rows are kept after they end (`revoked_at`); one counts only while both generations are still the current ones. */
const PASSKEY_DDL = `CREATE TABLE web_login_passkey (
  credential_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  account_name TEXT NOT NULL,
  user_handle TEXT NOT NULL,
  rp_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  public_key_spki TEXT NOT NULL,
  sign_count INTEGER NOT NULL CHECK (sign_count >= 0),
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  account_generation INTEGER NOT NULL,
  recovery_generation TEXT NOT NULL,
  revoked_at TEXT
)`;

/** Only a hash of the challenge is kept. An enrollment is bound to the account and its exact session; a sign-in, which
 * has neither yet, to the browser that asked. */
const CHALLENGE_DDL = `CREATE TABLE web_login_challenge (
  challenge_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('enroll', 'login')),
  workspace_id TEXT NOT NULL,
  recovery_generation TEXT NOT NULL,
  rp_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  account_name TEXT,
  account_generation INTEGER,
  session_hash TEXT,
  browser_hash TEXT,
  expires_at TEXT NOT NULL,
  CHECK ((kind = 'enroll' AND account_name IS NOT NULL AND account_generation IS NOT NULL AND session_hash IS NOT NULL AND browser_hash IS NULL)
    OR (kind = 'login' AND account_name IS NULL AND account_generation IS NULL AND session_hash IS NULL AND browser_hash IS NOT NULL))
)`;

const OBJECTS: readonly (readonly [type: "table" | "index", name: string, ddl: string])[] = Object.freeze([
  ["table", "web_login_passkey", PASSKEY_DDL],
  ["index", "web_login_passkey_account", "CREATE INDEX web_login_passkey_account ON web_login_passkey (account_name)"],
  ["table", "web_login_challenge", CHALLENGE_DDL],
  ["index", "web_login_challenge_expires", "CREATE INDEX web_login_challenge_expires ON web_login_challenge (expires_at)"],
  ["index", "web_session_login_passkey", "CREATE INDEX web_session_login_passkey ON web_session (login_passkey) WHERE login_passkey IS NOT NULL"],
] as const);

export const V233_ALL_ADDED_DDL: readonly string[] = Object.freeze(OBJECTS.map(([, , ddl]) => ddl));

export function webLoginPasskeyShapeProblem(db: Database): string | null {
  const column = db.prepare("PRAGMA table_info(web_session)").all().find(row => row["name"] === "login_passkey");
  if (column === undefined) return "web_session is missing login_passkey";
  if (column["type"] !== "TEXT" || column["notnull"] !== 0 || column["dflt_value"] !== null) return "web_session.login_passkey has an unknown shape";
  for (const [type, name, ddl] of OBJECTS) {
    const row = db.prepare("SELECT type, sql FROM sqlite_master WHERE name = ?").get(name);
    if (row === undefined) return `${type} ${name} is missing`;
    if (row["type"] !== type || String(row["sql"]) !== ddl) return `${type} ${name} has an unknown shape`;
  }
  return null;
}

export function adoptWebLoginPasskeys(db: Database): void {
  if (!db.prepare("PRAGMA table_info(web_session)").all().some(row => row["name"] === "login_passkey")) db.exec(`ALTER TABLE web_session ADD COLUMN ${V233_SESSION_COLUMN}`);
  for (const [, name, ddl] of OBJECTS) if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(name) === undefined) db.exec(ddl);
}
