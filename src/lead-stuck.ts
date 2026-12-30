/**
 * Work that still runs or will run again, but isn't getting anywhere: an agent gone quiet, the same failure twice, or
 * two agents on one file that nobody settled. It wakes the Lead (lead-follow.ts), which looks at that task alone and can
 * tell its agent what to do (lead-step.ts). Read from Toolroll's own records and the clock, never from what an agent says about itself.
 */
import { openAgentQuestions } from "./agent-board.js";
import { directionsSinceProgress, DIRECTIONS_WITHOUT_PROGRESS, movedAt } from "./lead-may.js";
import { failedAttemptSentence } from "./needs-you.js";
import type { Store } from "./store.js";

/** How long an overlap may stay open before the Lead hears of it. */
const OVERLAP_OPEN_MS = 5 * 60_000;
/** An agent that keeps going quiet without progress wakes the Lead this often: to direct it twice, then to tell the person. */
const QUIET_WAKES = DIRECTIONS_WITHOUT_PROGRESS + 1;
/** Failures of the setting, not of the work: another try or a person fixes those, and words to the agent don't. */
const NOT_THE_WORK = new Set(["agent-error", "tool-denied", "environment-blocked", "interrupted", "usage-exhausted", "auth-expired", "provider-init", "provider-protocol", "spawn-failed", "setup", "git", "fenced"]);
const SOFT_STALLS = { quiet: "Gone quiet: ", repeat: "The same failure twice: ", overlap: "Two agents, one file: " } as const;

export const isSoftStall = (detail: string): boolean => Object.values(SOFT_STALLS).some(start => detail.startsWith(start));

/** What holds this task up, in one stable sentence, or null. The words change only when the facts do, and `stream` (one
 * grant's status events, lead-follow.ts) hears the same words once: a hold-up that comes and goes isn't news again. */
export function softStallOf(store: Store, taskId: string, root: string, stream: string, now: Date): string | null {
  const ref = store.lookupRef(taskId), task = store.getTask(taskId);
  if (!ref || !task || task.state === "done" || task.state === "cancelled" || task.state === "failed") return null;
  if (openAgentQuestions(store, ref.id).length > 0) return null;
  const run = store.handle.prepare(`SELECT r.id, r.outcome, r.reason, r.scope_digest, n.stuck_at,
      (SELECT 1 FROM run_stop s WHERE s.run=r.id) AS stopping, (SELECT 1 FROM run_pause p WHERE p.run=r.id AND p.resumed_at IS NULL AND p.ended_at IS NULL) AS paused
    FROM run r LEFT JOIN agent_now n ON n.run=r.id AND n.attempt_key=r.attempt_key WHERE r.task_ref=? AND r.role='builder' ORDER BY r.id DESC LIMIT 1`).get(ref.id);
  if (!run || run["stopping"] != null || run["paused"] != null) return null;
  const heard = store.handle.prepare(`SELECT at, json_extract(outcome,'$.assignment.detail') AS detail FROM action_ledger
    WHERE task_id=? AND action='assignment status observed' AND source='work' AND actor=? ORDER BY id DESC LIMIT 20`).all(root, stream).map(row => ({ at: String(row["at"]), detail: String(row["detail"]) }));
  const news = (said: string | null) => said !== null && (heard[0]?.detail === said || !heard.some(one => one.detail === said)) ? said : null;
  const silent = quiet(run), moved = movedAt(store, ref.id);
  const before = new Set(heard.filter(one => one.at > moved && one.detail !== silent && one.detail.startsWith(SOFT_STALLS.quiet)).map(one => one.detail)).size;
  return (before < QUIET_WAKES ? news(silent) : null) ?? news(repeated(store, ref.id, run)) ?? news(overlap(store, taskId, now));
}

const quiet = (run: Record<string, unknown>): string | null => run["outcome"] !== null || run["stuck_at"] == null ? null
  : `${SOFT_STALLS.quiet}attempt ${Number(run["id"])} has shown nothing new since ${String(run["stuck_at"])}.`;

/** The last two attempts at this plan ended for the same reason, and a third is coming or running. */
function repeated(store: Store, ref: number, run: Record<string, unknown>): string | null {
  const ended = store.handle.prepare(`SELECT id, outcome, reason FROM run WHERE task_ref=? AND role='builder' AND outcome IS NOT NULL AND scope_digest IS ? ORDER BY id DESC LIMIT 2`).all(ref, run["scope_digest"]);
  const [last, first] = ended, reason = String(last?.["reason"] ?? "");
  if (!last || !first || last["outcome"] !== "failed" || first["outcome"] !== "failed" || !reason || first["reason"] !== last["reason"] || NOT_THE_WORK.has(reason)) return null;
  return `${SOFT_STALLS.repeat}${failedAttemptSentence(reason)} Attempts ${Number(first["id"])} and ${Number(last["id"])}.`;
}

/** What the Lead's step for this task is told (lead-step.ts). The other agent's title is another task's words, so it stays out. */
export const stallFact = (detail: string): string => detail.startsWith(SOFT_STALLS.overlap)
  ? `${SOFT_STALLS.overlap}another agent reserved a file before this one did, and nobody has settled who changes it. Until then this agent works on its other files.` : detail;

/** Both agents still hold the same file, and no decision came since. Said for the one that took it second. */
function overlap(store: Store, taskId: string, now: Date): string | null {
  const at = now.toISOString(), since = new Date(now.getTime() - OVERLAP_OPEN_MS).toISOString();
  const row = store.handle.prepare(`SELECT o.path, o.lane, mine.created_at FROM crew_overlap o JOIN crew_post mine ON mine.id=o.post JOIN crew_post theirs ON theirs.id=o.other
      JOIN crew_board b ON b.id=mine.board_id AND b.enabled=1
    WHERE mine.board_id=(SELECT board_id FROM crew_member WHERE lane_id=?) AND mine.author=? AND mine.kind='claim' AND theirs.kind='claim' AND mine.id>theirs.id AND mine.created_at<=?
      AND EXISTS (SELECT 1 FROM crew_claim c WHERE c.post_id=mine.id AND c.released_at IS NULL AND c.expires_at>?)
      AND EXISTS (SELECT 1 FROM crew_claim c WHERE c.post_id=theirs.id AND c.released_at IS NULL AND c.expires_at>?)
      AND NOT EXISTS (SELECT 1 FROM crew_post d WHERE d.board_id=mine.board_id AND d.id>mine.id AND d.kind='decision')
    ORDER BY mine.id DESC LIMIT 1`).get(taskId, JSON.stringify({ kind: "lane", lane: taskId }), since, at, at);
  if (!row) return null;
  return `${SOFT_STALLS.overlap}it and "${store.getTask(String(row["lane"]))?.title ?? String(row["lane"])}" have both reserved ${String(row["path"])} since ${String(row["created_at"])}. Nobody has settled it.`;
}

/** The person hears of it once the Lead has said all it may without progress. */
export function softStallNeedsPerson(store: Store, taskId: string): boolean {
  const ref = store.lookupRef(taskId), digest = store.getScope(taskId)?.digest;
  return !!ref && !!digest && directionsSinceProgress(store, taskId, ref.id, digest) >= DIRECTIONS_WITHOUT_PROGRESS;
}
