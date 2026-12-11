/**
 * v193 (ADR 0005 Gate 2, ADR 0006 Slice 3): the iPhone's approvals, per phone.
 *
 * - `passkey_challenges.kind` names `'resume'` (task.resume: lift one stopped attempt with a passkey) and `'policy'`
 *   (loosen this phone's approvals setting, which always takes a live passkey);
 * - `run_pause.requested_via` and `run_resume.requested_via` name `'phone'`: a card's Pause or Resume tapped in the
 *   iPhone app is recorded as the phone's, not as a chat's;
 * - `phone_approval_policy` (new): each paired phone's approvals setting, chosen at setup and changed later on the
 *   phone or the Mac — every time (0), or ask once, then stay unlocked for 15 minutes, 1 hour or 8 hours, renewed by use.
 *   Kept on the Mac so the phone can't extend it. A phone with no row (every pairing from before v193) keeps the
 *   workspace's own window, as before: nothing about an existing pairing loosens.
 *
 * The CHECKs only widen, so every saved row already satisfies them. Their stored DDL is rewritten in place, SQLite's
 * documented procedure for a CHECK change (as v115 and v117 do): every row, rowid, index and trigger stays as it was.
 * Each old clause must appear exactly once in its table's DDL, or the new one must already be there; anything else
 * refuses to open. No saved row changes.
 *
 * Kept apart from the store so the update road can read the lists without it.
 */
import type { Database } from "./store.js";
import { V215_PASSKEY_CHALLENGES_KIND_CHECK } from "./update-passkey-schema.js";

const PASSKEY_KINDS = "'register', 'approve', 'accept', 'land', 'ship', 'unlock'";
const STEER_VIAS = "'cli','web','chat'";

/** Each widened clause: its table, the clause before v193, and after. */
export const V193_WIDENED: readonly (readonly [table: string, before: string, after: string])[] = Object.freeze([
  ["passkey_challenges", `kind IN (${PASSKEY_KINDS})`, `kind IN (${PASSKEY_KINDS}, 'resume', 'policy')`],
  ["run_pause", `requested_via IN (${STEER_VIAS})`, `requested_via IN (${STEER_VIAS},'phone')`],
  ["run_resume", `requested_via IN (${STEER_VIAS})`, `requested_via IN (${STEER_VIAS},'phone')`],
] as const);

/** A phone's approvals setting: the windows a person may choose (minutes; 0 is "every time"). */
export const PHONE_APPROVAL_WINDOWS = Object.freeze([0, 15, 60, 480] as const);
export type PhoneApprovalWindow = (typeof PHONE_APPROVAL_WINDOWS)[number];
/** What a new pairing starts with (owner decision, 2026-11-29): ask once, then stay unlocked for an hour. */
export const DEFAULT_PHONE_APPROVAL_WINDOW: PhoneApprovalWindow = 60;
export function isPhoneApprovalWindow(value: unknown): value is PhoneApprovalWindow {
  return typeof value === "number" && (PHONE_APPROVAL_WINDOWS as readonly number[]).includes(value);
}

const V193_SCHEMA = `
CREATE TABLE IF NOT EXISTS phone_approval_policy (
  device_id TEXT PRIMARY KEY,
  window_minutes INTEGER NOT NULL CHECK (window_minutes IN (0, 15, 60, 480)),
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_via TEXT NOT NULL CHECK (updated_via IN ('pairing', 'phone', 'mac'))
);
`;

/** The v193 migration's steps, in order (a test seam may stop after each). */
export const V193_STEPS = Object.freeze(["phone-approvals"] as const);

const tableSql = (db: Database, table: string): string | null => {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  return row === undefined || row["sql"] === null ? null : String(row["sql"]);
};
const occurrences = (text: string, part: string): number => text.split(part).length - 1;
/** DDL compared without its whitespace or an IF NOT EXISTS (SQLite keeps the text as written). */
const canonical = (sql: string): string => sql.replace(/IF NOT EXISTS\s+/i, "").replace(/\s+/g, " ").replace(/\s*([(),])\s*/g, "$1").replace(/;\s*$/, "").trim();

/** v193's step, inside the caller's transaction. Idempotent: a clause already widened, or the table already made (a
 * resumed epoch), is left alone. */
export function adoptPhoneApprovals(db: Database): void {
  const pending: { table: string; before: string; after: string }[] = [];
  for (const [table, before, after] of V193_WIDENED) {
    const sql = tableSql(db, table);
    if (sql === null) throw new Error(`the ${table} table is missing`);
    if (table === "passkey_challenges" && occurrences(sql, V215_PASSKEY_CHALLENGES_KIND_CHECK) === 1 && occurrences(sql, before) === 0) continue;
    if (occurrences(sql, after) === 1 && occurrences(sql, before) === 0) continue;
    if (occurrences(sql, before) !== 1 || occurrences(sql, after) !== 0) throw new Error(`the ${table} table has an unknown shape; refusing to widen it`);
    pending.push({ table, before, after });
  }
  if (pending.length > 0) {
    const version = Number(db.prepare("PRAGMA schema_version").get()?.["schema_version"]);
    // Node 24's SQLite opens in defensive mode, which forbids this documented procedure; it is lifted for the rewrite only.
    const defensive = (db as unknown as { enableDefensive?: (active: boolean) => void }).enableDefensive?.bind(db);
    defensive?.(false);
    db.exec("PRAGMA writable_schema = ON");
    try {
      const rewrite = db.prepare("UPDATE sqlite_master SET sql = replace(sql, ?, ?) WHERE type = 'table' AND name = ?");
      for (const one of pending) rewrite.run(one.before, one.after, one.table);
      db.exec(`PRAGMA schema_version = ${version + 1}`);
    } finally {
      db.exec("PRAGMA writable_schema = OFF");
      defensive?.(true);
    }
  }
  db.exec(V193_SCHEMA);
}

/** v193's shape, as a current or resumed file must hold it: every widened clause exactly once and none of the old ones,
 * and the policy table exactly this build's DDL. */
export function phoneApprovalsShapeProblem(db: Database): string | null {
  for (const [table, before, after] of V193_WIDENED) {
    const sql = tableSql(db, table);
    if (sql === null) return `the ${table} table is missing`;
    if (table === "passkey_challenges" && occurrences(sql, V215_PASSKEY_CHALLENGES_KIND_CHECK) === 1 && occurrences(sql, before) === 0) continue;
    if (occurrences(sql, after) !== 1 || occurrences(sql, before) !== 0) return `the ${table} table has an unknown shape (it can't record the iPhone app)`;
  }
  const policy = tableSql(db, "phone_approval_policy");
  if (policy === null) return "the phone approvals table phone_approval_policy is missing";
  if (canonical(policy) !== canonical(V193_SCHEMA)) return "the phone approvals table phone_approval_policy has an unknown shape";
  return null;
}
