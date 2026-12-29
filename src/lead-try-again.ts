/** Facts about the lead's one more try at stuck work (lead-unstick.ts), read where alerts are sent. */
import type { Store } from "./store.js";

export const LEAD_TRY_AGAIN_ACTION = "lead tried stuck work again";
/** What one more try is for: this approved plan, or this planning round. A changed one may be tried again. */
function tryRoundOf(store: Store, runId: number, taskId: string): string {
  const run = store.getRun(runId);
  return run?.role === "planner" ? `plan:${run.planningGeneration}` : `build:${run?.scopeDigest ?? store.getScope(taskId)?.digest ?? ""}`;
}
/** How long an alert about stuck work waits for the lead, which wakes after two quiet minutes. It then goes out by itself, whatever the lead did. */
const LEAD_FIRST_MS = 8 * 60_000;
const STUCK_KINDS: ReadonlySet<string> = new Set(["attempts-exhausted", "plan-attempts-exhausted", "malformed-plan", "malformed-decision"]);

/** Until when an alert about stuck work waits for this person's lead to try once more, or null to send it now. */
export function leadGoesFirstUntil(store: Store, row: { kind: string; run: number | null; createdAt?: string }, account: string, now: Date): string | null {
  if (!STUCK_KINDS.has(row.kind) || row.run === null || row.createdAt === undefined) return null;
  const until = new Date(Date.parse(row.createdAt) + LEAD_FIRST_MS);
  if (!(until > now)) return null;
  const stuck = store.handle.prepare("SELECT r.reason, t.repo, t.external_id FROM run r JOIN task_ref t ON t.id = r.task_ref WHERE r.id = ?").get(row.run);
  if (stuck === undefined || stuck["reason"] === "agent-error" || stuck["reason"] === "tool-denied" || stuck["reason"] === "environment-blocked") return null;
  if (store.handle.prepare("SELECT 1 FROM action_ledger WHERE task_id = ? AND action = ? AND outcome = ? LIMIT 1").get(String(stuck["external_id"]), LEAD_TRY_AGAIN_ACTION, tryRoundOf(store, row.run, String(stuck["external_id"]))) !== undefined) return null;
  const follow = store.handle.prepare("SELECT outcome FROM action_ledger WHERE actor = ? AND action = 'lead follow configured' AND source = 'work' ORDER BY id DESC LIMIT 1").get(account);
  try {
    const grant = JSON.parse(String(follow?.["outcome"])) as { enabled?: unknown; repos?: unknown };
    return grant.enabled === true && Array.isArray(grant.repos) && grant.repos.includes(stuck["repo"]) ? until.toISOString() : null;
  } catch { return null; }
}

/** The lead's suggestion for this approved plan's next attempt. A model wrote it, so it is never one of the person's notes. */
export function leadSuggestionFor(store: Store, taskId: string, digest: string): string | null {
  const row = store.handle.prepare("SELECT detail FROM action_ledger WHERE task_id = ? AND action = ? AND outcome = ? ORDER BY id DESC LIMIT 1").get(taskId, LEAD_TRY_AGAIN_ACTION, `build:${digest}`);
  return row?.["detail"] == null ? null : String(row["detail"]);
}

/** True when the lead set this task going again since `since`, so it no longer needs the person. */
export function leadTriedSince(store: Store, taskId: string, since: Date): boolean {
  return store.handle.prepare("SELECT 1 FROM action_ledger WHERE task_id = ? AND action = ? AND at >= ? LIMIT 1").get(taskId, LEAD_TRY_AGAIN_ACTION, since.toISOString()) !== undefined;
}
