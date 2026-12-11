/** v219: widen credential.kind CHECK to include 'grok' for scoped, revocable Grok Bot credentials. */
import { catalogOf, occurrences, rebuildPreserving, tableSql } from "./acp-providers-schema.js";
import type { Database } from "./store.js";

export const V219_STEPS = Object.freeze(["grok-credential"] as const);

export const V218_CREDENTIAL_KIND_CHECK =
  "kind IN ('person','lead','coordinator')";
export const V219_CREDENTIAL_KIND_CHECK =
  "kind IN ('person','lead','coordinator','grok')";

/** The one widened CHECK in v219: credential.kind adds 'grok'. */
export const V219_WIDENED: readonly (readonly [table: string, before: string, after: string])[] = Object.freeze([
  ["credential", V218_CREDENTIAL_KIND_CHECK, V219_CREDENTIAL_KIND_CHECK],
] as const);

/** v219's shape check: credential holds the widened CHECK including 'grok' and not the older v218 list. */
export function grokCredentialShapeProblem(db: Database): string | null {
  const sql = tableSql(db, "credential");
  if (sql === null) return "the credential table is missing";
  if (occurrences(sql, V219_CREDENTIAL_KIND_CHECK) !== 1 || occurrences(sql, V218_CREDENTIAL_KIND_CHECK) !== 0) {
    return "the credential table has an unknown shape (it can't record Grok Bot credentials)";
  }
  return null;
}

/** Runs in the store's migration transaction, with foreign keys disabled. Idempotent on already-widened tables. */
export function adoptGrokCredential(db: Database): void {
  const sql = tableSql(db, "credential");
  if (sql === null) throw new Error("the credential table is missing");
  if (occurrences(sql, V219_CREDENTIAL_KIND_CHECK) === 1 && occurrences(sql, V218_CREDENTIAL_KIND_CHECK) === 0) return;
  if (occurrences(sql, V218_CREDENTIAL_KIND_CHECK) !== 1 || occurrences(sql, V219_CREDENTIAL_KIND_CHECK) !== 0) {
    throw new Error("the credential table has an unknown shape; refusing to widen it");
  }
  const widened = sql.replace(V218_CREDENTIAL_KIND_CHECK, V219_CREDENTIAL_KIND_CHECK);
  rebuildPreserving(db, [{ table: "credential", sql: widened, before: catalogOf(db, "credential") }], 219);
}
