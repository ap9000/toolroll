import { notReviewedWords, reviewValue } from "./review-words.js";
import { resultRowsOf } from "./sqlite-telemetry.js";
/** The per-project automatic review switch and the one review each finished
 * build gets (build-review.ts runs it): tables, and the read-only views every
 * surface shows. No schema version bump. Kept free of heavy imports so the
 * status readers can use it without an import cycle. */
import type { BuildFinding } from "./contracts/review-findings.js";
import { REVIEW_OFFLINE } from "./needs-you.js";
import type { Store } from "./store.js";

/** One automatic-review finding: how bad, where, and how it fails (src/contracts/review-findings.ts). */
export type { BuildFinding } from "./contracts/review-findings.js";


export type ReviewSwitch = { on: boolean; source: "project" | "hands-off" | "default"; changedBy: string | null; changedAt: string | null };

/** Whether a finished build of this task gets the automatic review: the project's switch, or a reviewer chosen on the
 * task where the project itself hasn't said. Read when the build settles and again when the review is queued. */
export function automaticReviewWanted(store: Pick<Store, "reviewSwitch" | "refForId">, repo: string, taskRef: number, now: Date): boolean {
  const review = store.reviewSwitch(repo, now);
  return review.on || (review.source !== "project" && store.refForId(taskRef)?.reviewerProvider != null);
}

/** How the policy log words a switch state. */
export function reviewSwitchWords(state: ReviewSwitch): string {
  if (state.source === "project") return state.on ? "on" : "off";
  if (state.source === "hands-off") return "on (hands-off default)";
  return state.on ? "on (reviewer default)" : "off (default)";
}

export type BuildReviewView = {
  run: number;
  state: "pending" | "reviewed" | "not-reviewed";
  reviewerRun: number | null;
  reviewPart?: string;
  offline?: boolean;
  /** Why it was not reviewed, in words. */
  reason: string | null;
  /** HIGH findings; they sent the task back when `sentBackAs` is set. */
  high: BuildFinding[];
  /** MEDIUM and LOW findings: suggested follow-ups, never blocking. */
  followUps: BuildFinding[];
  sentBackAs: string | null;
  /** The family's follow-up task, on the review that filed it. */
  followUpTask: string | null;
  /** The reviewed work is itself a follow-up: its MEDIUM/LOW findings stay on this result, never a new task. */
  followUpFolded?: boolean;
  finishedAt: string | null;
  /** Display name of the configured reviewer when pending (e.g. "Codex"). */
  reviewer?: string | null;
};

/** The ledger action that records a revision review's one follow-up task (outcome: its id). */
export const REVIEW_FOLLOW_UP_ACTION = "review-follow-up";

/** The ledger action that records a review of a follow-up keeping its findings on the result (outcome: the chain's original parent). */
export const REVIEW_FOLLOW_UP_FOLDED_ACTION = "review-follow-up-folded";

/** Whether a review's findings were folded into its follow-up chain instead of filing a new task. */
export function reviewFollowUpFolded(store: Pick<Store, "handle">, runId: number): boolean {
  const lines = resultRowsOf(store)?.ledger.get(runId);
  if (lines) return lines.some(line => line["action"] === REVIEW_FOLLOW_UP_FOLDED_ACTION);
  return store.handle.prepare("SELECT 1 FROM action_ledger WHERE run_id = ? AND action = ? LIMIT 1").get(runId, REVIEW_FOLLOW_UP_FOLDED_ACTION) !== undefined;
}

/** The follow-up task a review filed for its run, or null. */
export function reviewFollowUpOf(store: Pick<Store, "handle">, runId: number): string | null {
  const lines = resultRowsOf(store)?.ledger.get(runId);
  const row = lines ? lines.find(line => line["action"] === REVIEW_FOLLOW_UP_ACTION)
    : store.handle.prepare("SELECT outcome FROM action_ledger WHERE run_id = ? AND action = ? ORDER BY id LIMIT 1").get(runId, REVIEW_FOLLOW_UP_ACTION);
  return typeof row?.["outcome"] === "string" ? row["outcome"] : null;
}

// Only the worker saves these inputs and completed parts. Transcript text never advances the count.
export function reviewPartOf(store: Pick<Store, "handle">, run: number): string | undefined {
  try {
    const rows = store.handle.prepare(`SELECT DISTINCT capture FROM artifact WHERE run = ? AND (
        (kind = 'terminal-diff' AND capture GLOB 'review-part-[0-9][0-9][0-9][0-9].patch') OR
        (kind = 'structured-output' AND capture GLOB 'review-part-result-[0-9][0-9][0-9][0-9].json')
      ) LIMIT 40`).all(run);
    const captures = new Set(rows.map(row => String(row["capture"])));
    const parts = [...captures].filter(name => name.endsWith(".patch"));
    const total = parts.length;
    const done = parts.filter(name => captures.has(name.replace("part-", "part-result-").replace(".patch", ".json"))).length;
    if (total > 1) return `part ${Math.min(total, done + 1)} of ${total}`;
  } catch { /* A missing display count never changes review standing. */ }
  return undefined;
}

export function buildReviewOf(store: Pick<Store, "handle">, runId: number): BuildReviewView | null {
  let row: Record<string, unknown> | undefined;
  // A deploy reads this with the candidate's code over the INSTALLED runtime's file, before this version's migration
  // made the table: no table reads as no review.
  const reviews = resultRowsOf(store)?.reviews.get(runId);
  try { row = reviews ? reviews[0] : store.handle.prepare("SELECT * FROM build_review WHERE run = ?").get(runId); }
  catch (error) { if (/no such table: build_review/.test(String(error))) return null; throw error; }
  if (row === undefined) return null;
  // The row was validated when it was written (parseBuildFindings).
  let findings: BuildFinding[] = [];
  try {
    const saved = row["findings_json"] === null ? null : JSON.parse(String(row["findings_json"])) as { findings?: unknown };
    if (Array.isArray(saved?.findings)) findings = saved.findings as BuildFinding[];
  } catch { /* An unreadable saved row shows no findings; its state stays. */ }
  // An older store without the ledger reads as no follow-up.
  let followUpTask: string | null = null;
  let followUpFolded = false;
  try { followUpTask = reviewFollowUpOf(store, runId); followUpFolded = followUpTask === null && reviewFollowUpFolded(store, runId); }
  catch (error) { if (!/no such table: action_ledger/.test(String(error))) throw error; }
  const reviewPart = row["state"] === "pending" && row["reviewer_run"] != null ? reviewPartOf(store, Number(row["reviewer_run"])) : undefined;
  return {
    ...(reviewPart ? { reviewPart } : {}),
    run: runId,
    state: String(row["state"]) as BuildReviewView["state"],
    reviewerRun: row["reviewer_run"] === null ? null : Number(row["reviewer_run"]),
    reason: typeof row["reason"] === "string" ? row["reason"] : null,
    high: findings.filter(one => one.severity === "HIGH"),
    followUps: findings.filter(one => one.severity !== "HIGH"),
    sentBackAs: row["sent_back_as"] == null ? null : String(row["sent_back_as"]),
    followUpTask,
    ...(followUpFolded ? { followUpFolded: true } : {}),
    finishedAt: row["finished_at"] === null ? null : String(row["finished_at"]),
  };
}

export const findingWords = (finding: BuildFinding): string => `${finding.severity} ${finding.file}:${finding.line} — ${finding.scenario}`;

/** The review's standing in one line, or null while nothing was asked. */
function buildReviewHeadline(view: BuildReviewView | null): string | null {
  if (view === null) return null;
  if (view.offline) return REVIEW_OFFLINE;
  if (view.state === "pending" && view.reviewPart) return `Reviewing, ${view.reviewPart}`;
  if (view.state === "pending") {
    const reviewer = reviewValue(view.reviewer);
    return reviewer ? `Waiting for review by ${reviewer}.` : "Waiting for automatic review.";
  }
  if (view.state === "not-reviewed") return notReviewedWords(view.reason);
  if (view.sentBackAs != null) {
    const revision = reviewValue(view.sentBackAs);
    return revision ? `Sent back as ${revision}: ${view.high.length} high finding${view.high.length === 1 ? "" : "s"}.` : "Sent back. Open the task to check the revision.";
  }
  const suggested = `${view.followUps.length} suggested follow-up${view.followUps.length === 1 ? "" : "s"}`;
  const followUp = reviewValue(view.followUpTask);
  const filed = followUp !== null ? `. See follow-up task ${followUp}` : view.followUpFolded === true ? `; ${suggested} stay on this result` : "";
  if (view.high.length > 0) return `Reviewed: ${view.high.length} high finding${view.high.length === 1 ? "" : "s"} for you to decide${filed}.`;
  if (view.followUps.length === 0) return "Reviewed: no high findings.";
  return `Reviewed: no high findings${filed === "" ? `; ${suggested}` : filed}.`;
}

/** Plain lines for `task show` and `assignment show`. */
export function buildReviewLines(view: BuildReviewView | null): string[] {
  const headline = buildReviewHeadline(view);
  if (view === null || headline === null) return [];
  return [
    `  review: ${headline}`,
    ...view.high.map(one => `    ${findingWords(one)}`),
    ...view.followUps.map(one => `    suggested follow-up: ${findingWords(one)}`),
  ];
}
