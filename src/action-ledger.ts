import { computerEvent } from "./computer-use/events.js";
import type { Database } from "./store.js";

/** v99: sign-ins (and refusals, lockouts, sign-outs) and policy changes are their own kinds of event.
 * v110: commands a person ran on this server with their API token, from the CLI ('api') or their agent ('mcp'). */
const LEDGER_SOURCES = ["work", "request", "access", "sign-in", "policy", "api", "mcp", "computer"] as const;
export type LedgerSource = typeof LEDGER_SOURCES[number];

export type LedgerEntry = {
  id: number; at: string; actor: string; repo: string | null;
  taskId: string | null; runId: number | null;
  action: string; outcome: string; source: LedgerSource;
  /** v99: what changed, in a short line (a policy's "before → after"); never a secret, prompt or body. */
  detail: string | null;
};

/** The largest structured detail kept whole (recordActionWhole). */
export const RECORD_WHOLE_MAX = 16_384;

/** An entry whose detail is structured JSON kept whole (a workbench change and its outcome: history that is settled
 * later must hold the full change, not store.recordAction's first 300 characters). The JSON carries no raw control
 * characters (stringify escapes them); it is bounded, refused past RECORD_WHOLE_MAX rather than cut, and shown cut
 * where it's displayed (detailShown). Append-only like every entry. */
export function recordActionWhole(db: Database, entry: Omit<LedgerEntry, "id" | "detail">, detail: unknown): number {
  if (entry.source === "computer") {
    const event = computerEvent.parse(detail);
    if (entry.action !== event.event || entry.outcome !== event.outcome) throw Error("Computer event does not match its ledger entry");
    detail = event;
  }
  const text = JSON.stringify(detail);
  if (text === undefined || text.length > RECORD_WHOLE_MAX || /[\u0000-\u001f\u007f]/.test(text)) throw new Error("Ledger detail is not storable");
  const row = db.prepare("INSERT INTO action_ledger(at,actor,repo,task_id,run_id,action,outcome,source,detail) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(entry.at, entry.actor, entry.repo, entry.taskId, entry.runId, entry.action, entry.outcome, entry.source, text);
  return Number(row.lastInsertRowid);
}

/** An entry's detail as shown on a page: at most DETAIL_SHOWN characters (a structured detail, recordActionWhole's,
 * is kept whole in the ledger and its exports; a page shows its start). */
const DETAIL_SHOWN = 300;
export function detailShown(detail: string): string {
  return detail.length <= DETAIL_SHOWN ? detail : `${detail.slice(0, DETAIL_SHOWN - 1)}…`;
}



