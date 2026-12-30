/**
 * What one person's ledger rows of one action say, kept per connection and read on from where it stopped. The ledger is
 * append-only (triggers refuse UPDATE and DELETE) and has no index by action, so asking it directly reads all that person
 * ever did: 150 ms at half a million rows, and that inside saves that run every few seconds.
 */
import type { Store } from "./store.js";

type Row = Record<string, unknown>;
type Marks = { through: number; last: Row | undefined; outcomes: Set<string> };
/** Enough for every person's few actions; past it the oldest is read again when asked for. */
const MOST = 200;
const kept = new WeakMap<object, Map<string, Marks>>();

/** The newest such row (undefined: none), and whether any says `outcome`. True of this moment, inside a transaction too:
 * rows that may yet be rolled back are read but not kept. */
export function ledgerMarks(store: Store, actor: string, action: string): { last: Row | undefined; has(outcome: string): boolean } {
  const db = store.handle;
  let all = kept.get(db);
  if (all === undefined) kept.set(db, all = new Map());
  const key = JSON.stringify([actor, action]);
  const top = Number(db.prepare("SELECT COALESCE(MAX(id), 0) AS top FROM action_ledger").get()?.["top"] ?? 0);
  let marks = all.get(key);
  // A ledger that went back (a restored database under the same connection): read it whole again.
  if (marks === undefined || marks.through > top) marks = { through: 0, last: undefined, outcomes: new Set() };
  const added = marks.through === top ? [] : db.prepare("SELECT * FROM action_ledger WHERE actor = ? AND id > ? AND id <= ? AND action = ? AND source = 'work' ORDER BY id")
    .all(actor, marks.through, top, action); // only what was added since the last look
  const last = added.at(-1) ?? marks.last;
  if ((db as { isTransaction?: boolean }).isTransaction !== false) {
    const known = marks.outcomes;
    return { last, has: outcome => known.has(outcome) || added.some(row => row["outcome"] === outcome) };
  }
  for (const row of added) marks.outcomes.add(String(row["outcome"]));
  marks.last = last;
  marks.through = top;
  all.delete(key);
  all.set(key, marks);
  if (all.size > MOST) all.delete(all.keys().next().value!);
  const outcomes = marks.outcomes;
  return { last, has: outcome => outcomes.has(outcome) };
}
