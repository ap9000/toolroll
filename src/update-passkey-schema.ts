/** v215: widen passkey_challenges.kind CHECK to include 'update' for paired-device Toolroll update acts. */
import { catalogOf, occurrences, rebuildPreserving, tableSql } from "./acp-providers-schema.js";
import type { Database } from "./store.js";

export const V215_STEPS = Object.freeze(["passkey-update-verb"] as const);

export const V214_PASSKEY_CHALLENGES_KIND_CHECK =
  "kind IN ('register', 'approve', 'accept', 'land', 'ship', 'unlock', 'resume', 'policy')";
export const V215_PASSKEY_CHALLENGES_KIND_CHECK =
  "kind IN ('register', 'approve', 'accept', 'land', 'ship', 'unlock', 'resume', 'policy', 'update')";
/** v227 (flow-passkey-schema.ts) widens it once more, adding 'flow'; kept here beside the lists it extends. */
export const V227_PASSKEY_CHALLENGES_KIND_CHECK =
  "kind IN ('register', 'approve', 'accept', 'land', 'ship', 'unlock', 'resume', 'policy', 'update', 'flow')";

export const V229_PASSKEY_CHALLENGES_KIND_CHECK =
  "kind IN ('register', 'approve', 'accept', 'land', 'ship', 'unlock', 'resume', 'policy', 'update', 'flow', 'terminal')";

/** A passkey_challenges table v215 already widened: holding its list, or v227's later one, and not v214's. */
export function passkeyKindAtLeastV215(sql: string): boolean {
  return occurrences(sql, V214_PASSKEY_CHALLENGES_KIND_CHECK) === 0
    && occurrences(sql, V215_PASSKEY_CHALLENGES_KIND_CHECK) + occurrences(sql, V227_PASSKEY_CHALLENGES_KIND_CHECK) + occurrences(sql, V229_PASSKEY_CHALLENGES_KIND_CHECK) === 1;
}

/** The one widened CHECK in v215: passkey_challenges.kind adds 'update'. */
export const V215_WIDENED: readonly (readonly [table: string, before: string, after: string])[] = Object.freeze([
  ["passkey_challenges", V214_PASSKEY_CHALLENGES_KIND_CHECK, V215_PASSKEY_CHALLENGES_KIND_CHECK],
] as const);

/** v215's shape check: passkey_challenges holds the widened CHECK including 'update' (or v227's, which keeps it) and not
 * the older v214 list. */
export function passkeyUpdateVerbShapeProblem(db: Database): string | null {
  const sql = tableSql(db, "passkey_challenges");
  if (sql === null) return "the passkey_challenges table is missing";
  if (!passkeyKindAtLeastV215(sql)) {
    return "the passkey_challenges table has an unknown shape (it can't record update challenges)";
  }
  return null;
}

/** Runs in the store's migration transaction, with foreign keys disabled. Idempotent on already-widened tables. */
export function adoptPasskeyUpdateVerb(db: Database): void {
  const sql = tableSql(db, "passkey_challenges");
  if (sql === null) throw new Error("the passkey_challenges table is missing");
  if (passkeyKindAtLeastV215(sql)) return;
  if (occurrences(sql, V214_PASSKEY_CHALLENGES_KIND_CHECK) !== 1 || occurrences(sql, V215_PASSKEY_CHALLENGES_KIND_CHECK) !== 0) {
    throw new Error("the passkey_challenges table has an unknown shape; refusing to widen it");
  }
  const widened = sql.replace(V214_PASSKEY_CHALLENGES_KIND_CHECK, V215_PASSKEY_CHALLENGES_KIND_CHECK);
  rebuildPreserving(db, [{ table: "passkey_challenges", sql: widened, before: catalogOf(db, "passkey_challenges") }], 215);
}
