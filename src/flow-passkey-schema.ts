/** v227: widen passkey_challenges.kind CHECK to include 'flow' for workflow decisions from a paired iPhone. */
import { catalogOf, occurrences, rebuildPreserving, tableSql } from "./acp-providers-schema.js";
import type { Database } from "./store.js";
import { V215_PASSKEY_CHALLENGES_KIND_CHECK, V227_PASSKEY_CHALLENGES_KIND_CHECK, V229_PASSKEY_CHALLENGES_KIND_CHECK } from "./update-passkey-schema.js";

export { V227_PASSKEY_CHALLENGES_KIND_CHECK };
export const V227_STEPS = Object.freeze(["passkey-flow-verb"] as const);

/** The one widened CHECK in v227: passkey_challenges.kind adds 'flow'. */
export const V227_WIDENED: readonly (readonly [table: string, before: string, after: string])[] = Object.freeze([
  ["passkey_challenges", V215_PASSKEY_CHALLENGES_KIND_CHECK, V227_PASSKEY_CHALLENGES_KIND_CHECK],
] as const);

/** v227's shape check: passkey_challenges holds the CHECK including 'flow' and not v215's list. */
export function passkeyFlowVerbShapeProblem(db: Database): string | null {
  const sql = tableSql(db, "passkey_challenges");
  if (sql === null) return "the passkey_challenges table is missing";
  if ((occurrences(sql, V227_PASSKEY_CHALLENGES_KIND_CHECK) + occurrences(sql, V229_PASSKEY_CHALLENGES_KIND_CHECK)) !== 1 || occurrences(sql, V215_PASSKEY_CHALLENGES_KIND_CHECK) !== 0) {
    return "the passkey_challenges table has an unknown shape (it can't record workflow decisions from an iPhone)";
  }
  return null;
}

/** Runs in the store's migration transaction, with foreign keys disabled. Idempotent on already-widened tables. */
export function adoptPasskeyFlowVerb(db: Database): void {
  const sql = tableSql(db, "passkey_challenges");
  if (sql === null) throw new Error("the passkey_challenges table is missing");
  if ((occurrences(sql, V227_PASSKEY_CHALLENGES_KIND_CHECK) + occurrences(sql, V229_PASSKEY_CHALLENGES_KIND_CHECK)) === 1 && occurrences(sql, V215_PASSKEY_CHALLENGES_KIND_CHECK) === 0) return;
  if (occurrences(sql, V215_PASSKEY_CHALLENGES_KIND_CHECK) !== 1 || (occurrences(sql, V227_PASSKEY_CHALLENGES_KIND_CHECK) + occurrences(sql, V229_PASSKEY_CHALLENGES_KIND_CHECK)) !== 0) {
    throw new Error("the passkey_challenges table has an unknown shape; refusing to widen it");
  }
  const widened = sql.replace(V215_PASSKEY_CHALLENGES_KIND_CHECK, V227_PASSKEY_CHALLENGES_KIND_CHECK);
  rebuildPreserving(db, [{ table: "passkey_challenges", sql: widened, before: catalogOf(db, "passkey_challenges") }], 227);
}
