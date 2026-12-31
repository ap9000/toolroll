/**
 * One read-side answer to "will this task run?"
 *
 * The atomic claim remains the authority. This module owns the task-local
 * predicates that claim re-proves under its write transaction, then layers
 * fleet observations on top for people and agents reading the queue. A
 * diagnosis can go stale; it can never grant a lease.
 */

import { STARTING, STORAGE_HOLD_PREFIX } from "./needs-you.js";
import { followUpParentBlocker, PARENT_WAIT_OWNER, parentOfWaitReason, parentWaitWords } from "./follow-up-parent.js";
import { LAUNCH_HOLD_PREFIX, launchHoldSentence } from "./launch-failures.js";
import { authorityStandsSql } from "./approval-authority.js";
import { leadPlanSealStillStands } from "./lead-plan-approval.js";
import { isAlive, type Runner } from "./runner.js";
import { effectiveConcurrency, PROJECT_CONCURRENCY_DEFAULT, projectConcurrency } from "./project-concurrency.js";
import { updateAdmissionPaused, UPDATE_PAUSED } from "./update-gate.js";
import { approvalOf, checksOnlyRelease, type ExecutionProfile } from "./scope.js";
import { plannerSourceProblemOf } from "./planner-source.js";
import { authPauseOf, authWaitOf, messageCommand, pauseCommand, signInReason, type AuthPause } from "./provider-auth.js";
import { signInCommandFor } from "./first-run.js";
import { LOGIN_PROBE, PATH_PROBE } from "./phase-routing.js";
import { REVIEW_TOKENS, resultStatusOf, reviewFactsOf } from "./workspace-projection.js";
import { HIDDEN_TASK, replacedWords } from "./task-status.js";
import { failedAttemptSentence, latestFinishedAttempt } from "./needs-you.js";
import { buildReviewOf } from "./review-switch.js";
import { vanishedStopOf, vanishedStopSentence } from "./vanished-retry.js";
import { routeChangeOf } from "./route-change.js";
import { wasInterrupted } from "./run-ending.js";
import { BUILT_IN, PLANNER_INCIDENT_KINDS, refArchived, parseCapabilityKey, unmetEdgeSql, type ChatSnapshot, type ReviewRequestOrigin, type ReviewRetryState, type Store, type TaskState } from "./store.js";
import { shortWhen, viewerZone } from "./when.js";
import { quietHolds, RELEASE_CHECK_WAIT_DETAIL, runningReleaseCheck } from "./release-quiet.js";
import { notInstalledWords } from "./agent-detect.js";
import { ACP_AGENTS, isAcpProvider } from "./acp-agents.js";
import { INSTALLATION_SCOPE, reviewAgentName } from "./agentconfig.js";
import { START_HOLD_PREFIX } from "./fresh-start.js";
import { outOfQuota, peekDispatchEntryOf, QUOTA_HOLD_PREFIX, QUOTA_STALL_DETAIL, quotaStallWords, sealedBaseAuthModeOf } from "./fallback.js";
import { readAuthModeStrict, type AuthMode } from "./keys.js";

export type TaskReadinessBlocker =
  | { code: "unknown-task"; message: string }
  | { code: "state"; state: TaskState; message: string }
  | { code: "hold"; ownerKind: string; until: string | null; message: string; ownerId?: string }
  | { code: "dependency"; blockerId: string; blockerState: TaskState; untilLanded?: true; message: string }
  | { code: "follow-up-parent"; parentId: string; standing: "waiting" | "cancelled" | "archived" | "unresolved"; message: string }
  | { code: "archived"; message: string };

export type DispatchAction =
  | "open-result"
  | "retry-task"
  | "place-task"
  | "write-scope"
  | "select-agent"
  | "approve-scope"
  | "answer-decision"
  | "unhold"
  | "inspect-hold"
  | "repair-dependency"
  | "repair-capability"
  | "start-worker"
  /** v50: ask for the bounded explicit review retry (`task review <run>`
   * or the console's Retry review). */
  | "retry-review"
  /** v52: resume the exact stopped attempt (`task resume <id> --run <n>`
   * or the console's Resume). */
  | "resume-run";

type DispatchDiagnosisCode =
  | "updating"
  | "complete"
  | "needs-verification"
  | "proof-refuted"
  | "review-pending"
  | "reviewing"
  | "review-failed"
  /** v50: every root review attempt ended without a review; nothing retries. */
  | "review-exhausted"
  | "cancelled"
  | "failed"
  | "running"
  | "vanished-run"
  | "retry-scheduled"
  /** A planner's own backoff: the plan is tried again (stranger test round 10). */
  | "plan-retry"
  /** The project's latest code is still coming in from its remote (fresh-start.ts waitForStart). */
  | "getting-code"
  | "waiting-decision"
  | "waiting-incident"
  /** A planning incident (the plan or the planner's question failed its checks, or planning failed again and again):
   * Plan again is the way on, never Retry. */
  | "plan-stopped"
  /** Planning failed again and again with no valid plan (plan-attempts-exhausted): Plan again too. */
  | "planning-stopped"
  | "held"
  | "storage-blocked"
  /** A launch that failed the same way again and again (launch-failures.ts): its own words, and Try again. */
  | "launch-blocked"
  /** v52: an operator stopped one exact attempt; only resuming it lifts the pause. */
  | "stopped"
  | "waiting-dependency"
  | "terminal-dependency"
  | "needs-project"
  | "needs-scope"
  | "needs-agent-profile"
  | "needs-approval"
  | "missing-requirement"
  | "project-detached"
  | "no-worker-registered"
  | "no-worker-online"
  /** Self-healing: the builder checks in but its loop for this project stopped (no live watch lease); Toolroll is
   * restarting it. Never "ready" without a live watch. */
  | "watch-stalled"
  /** A release check is running on this Mac: new builds wait for it (release-quiet.ts), then start by themselves. */
  | "release-check-quiet"
  | "worker-at-capacity"
  | "provider-quota"
  /** The provider's sign-in stopped working; its dispatch is paused. */
  | "signed-out"
  /** The agent the task runs on isn't installed on any free builder (runner.ts PATH_PROBE); it starts once installed. */
  | "agent-not-installed"
  /** The ACP agent the task runs on has no recorded check on any free builder (operate.ts provider-unattested); it starts once checked. */
  | "agent-not-checked"
  | "planning-ready"
  | "planner-source"
  | "scouting-ready"
  | "ready";

export type DispatchDiagnosis = {
  /** The four-state Never Stuck contract. */
  condition: "running" | "retrying" | "waiting" | "terminal";
  code: DispatchDiagnosisCode;
  summary: string;
  detail: string;
  action: DispatchAction | null;
  /** When the machine already knows the next automatic wake. */
  nextAt: string | null;
  /** The phase an eventual claim would dispatch. */
  role: "builder" | "planner" | "scout" | null;
  blockerTaskId: string | null;
  /** v50: the finished build's bounded review-retry status — null until a
   * review was ever asked for, and on every task that is not done. */
  review: ReviewDispatchView | null;
};

/** The typed review-retry facts a dispatch reader gets (v50): the source
 * build, the projection's state word, how many root attempts ran and how
 * many explicit retries remain, and the latest attempt's recorded reason. */
type ReviewDispatchView = {
  sourceRun: number;
  state: ReviewRetryState["state"];
  /** The attempt running, queued, or most recently ended (1..cap); null before any. */
  attempt: number | null;
  cap: number;
  retriesUsed: number;
  retriesRemaining: number;
  /** The most recently ended root attempt's run id and stored reason. */
  latestRun: number | null;
  latestReason: string | null;
  interrupted: boolean;
  /** The open ask, when one is queued: who asked and how it was produced
   * (explicit-only retries: a retry is always an operator's ask; an
   * automatic producer queues attempt 1 only). */
  queued: { requestedBy: string; origin: ReviewRequestOrigin } | null;
};

/**
 * Task state, active holds, and unfinished dependencies in the exact order
 * acquireIfReady checks them. The claim path calls this while holding its
 * write transaction; read surfaces call it only as a snapshot.
 */
export function taskReadinessBlocker(store: Store, taskRef: number, now: Date): TaskReadinessBlocker | null {
  const db = store.handle;
  const stamp = now.toISOString();
  const task = db
    .prepare(
      `SELECT task.id, task.state FROM task
       JOIN task_ref ON task_ref.external_id = task.id AND task_ref.backend = ?
       WHERE task_ref.id = ?`,
    )
    .get(BUILT_IN, taskRef);
  if (task === undefined) return { code: "unknown-task", message: "no such task" };
  // A put-away task (v145) never dispatches, whatever its state: restore it first.
  if (refArchived(store, taskRef)) return { code: "archived", message: "put away" };
  const state = String(task["state"]) as TaskState;
  if (state !== "queued") return { code: "state", state, message: `state is ${state}, not queued` };

  const hold = db
    .prepare(
      // A person's hold (or a question, an incident, a stop) is said before a backoff: the backoff ends on its own, the
      // other doesn't, so "Retry scheduled" over a task a person stopped would say what won't happen.
      `SELECT owner_kind, owner_id, until, reason FROM hold
       WHERE task_ref = ? AND (until IS NULL OR until > ?)
       ORDER BY owner_kind = 'backoff', held_at, id LIMIT 1`,
    )
    .get(taskRef, stamp);
  if (hold !== undefined) {
    return {
      code: "hold",
      ownerKind: String(hold["owner_kind"]),
      ownerId: String(hold["owner_id"] ?? ""),
      until: hold["until"] === null || hold["until"] === undefined ? null : String(hold["until"]),
      message: `held: ${String(hold["reason"])}`,
    };
  }

  const blocker = db
    .prepare(
      `SELECT blocker.id, blocker.state, task_edge.until_landed FROM task_edge
       JOIN task AS blocker ON blocker.id = task_edge.blocker
       WHERE task_edge.blocked = ? AND ${unmetEdgeSql("task_edge", "blocker")}
       ORDER BY blocker.id LIMIT 1`,
    )
    .get(String(task["id"]));
  if (blocker !== undefined) {
    const blockerId = String(blocker["id"]);
    const untilLanded = Number(blocker["until_landed"]) === 1;
    return {
      code: "dependency",
      blockerId,
      blockerState: String(blocker["state"]) as TaskState,
      ...(untilLanded ? { untilLanded: true as const } : {}),
      message: untilLanded ? `Waiting for ${blockerId} to land` : `waiting on ${blockerId}`,
    };
  }
  // Recheck any retained follow-up parent relationship in the admission transaction so a parent cancelled, put away, or
  // superseded after the hold was lifted can never let the follow-up claim against stale work.
  return followUpParentBlocker(store, String(task["id"]), taskRef);
}

/** The exact live approval predicate used by both the scheduler survey and
 * the atomic claim. Mode-backed approvals count only while their signer and
 * mode still stand. */
// Recovery reads this same live predicate; a completed run does not grandfather
// a revoked signer or mode, and this query never creates dispatch authority.
export function scopeApprovedForDispatch(store: Store, taskRef: number, now: Date): boolean {
  const row = store.handle
    .prepare(
      `SELECT task_scope.approval_basis AS basis, task_scope.task_id AS task_id FROM task_scope
       JOIN task_ref ON task_ref.id = ? AND task_scope.task_id = task_ref.external_id
       WHERE task_scope.approved_digest = task_scope.digest AND task_scope.approved_at IS NOT NULL
         AND ${authorityStandsSql("task_scope", "task_ref.repo", "?")}`,
    )
    .get(taskRef, now.toISOString(), now.toISOString(), now.toISOString(), now.toISOString());
  if (row === undefined) return false;
  // A lead-for-owner seal also needs the current approval rules and policy to still allow it (path matching is TS-only).
  if (row["basis"] === "lead-for-owner") return leadPlanSealStillStands(store, String(row["task_id"]), now);
  return true;
}

/** The phase the ordinary dispatch loop would choose before it resolves an
 * agent. */
function dispatchRoleFor(store: Store, taskRef: number, now: Date): "builder" | "planner" | "scout" {
  const ref = store.refForId(taskRef);
  const approved = scopeApprovedForDispatch(store, taskRef, now);
  if (ref?.plan === "requested" && !approved) return "planner";
  if (ref?.deliverable === "report" && approved) return "scout";
  return "builder";
}

/** The first requirement this task fails, in words, or null. */
export function missingCapability(store: Store, taskRef: number, dispatchRepo: string | null, now: Date): string | null {
  const db = store.handle;
  const row = db.prepare("SELECT repo, capability_requirements FROM task_ref WHERE id = ?").get(taskRef);
  if (row === undefined) return "no such task reference";
  let keys: string[];
  try {
    keys = JSON.parse(String(row["capability_requirements"] ?? "[]")) as string[];
  } catch {
    keys = [];
  }
  if (keys.length === 0) return null;
  const repo = row["repo"] === null || row["repo"] === undefined ? dispatchRepo : String(row["repo"]);
  if (repo === null) return `requires ${keys[0]} but is placed in no repository`;
  const stamp = now.toISOString();
  for (const key of keys) {
    const parsed = parseCapabilityKey(key);
    if (parsed === null) return `requirement \`${key}\` is not a capability key`;
    const found = db.prepare("SELECT status, expires_at FROM capability WHERE repo = ? AND kind = ? AND name = ?").get(repo, parsed.kind, parsed.name);
    if (found === undefined) return `needs ${key} — unrecorded for ${repo}`;
    if (String(found["status"]) !== "verified") return `needs ${key} — not verified`;
    const expires = found["expires_at"];
    if (expires !== null && String(expires) <= stamp) return `needs ${key} — verification expired`;
  }
  return null;
}

function answer(
  code: DispatchDiagnosisCode,
  condition: DispatchDiagnosis["condition"],
  summary: string,
  detail: string,
  options: Partial<Pick<DispatchDiagnosis, "action" | "nextAt" | "role" | "blockerTaskId" | "review">> = {},
): DispatchDiagnosis {
  return {
    condition,
    code,
    summary,
    detail,
    action: options.action ?? null,
    nextAt: options.nextAt ?? null,
    role: options.role ?? null,
    blockerTaskId: options.blockerTaskId ?? null,
    review: options.review ?? null,
  };
}

/** Nothing stops it: it starts when a builder does, or one has `taken` it and its attempt isn't open yet. Both keep the
 * same codes: other lists, the iPhone app among them, know a task by them. */
function readyAnswer(role: "builder" | "planner" | "scout", taken = false): DispatchDiagnosis {
  if (taken) return answer(role === "planner" ? "planning-ready" : role === "scout" ? "scouting-ready" : "ready", "retrying", STARTING.summary, STARTING.detail, { role });
  if (role === "planner") return answer("planning-ready", "retrying", "Waiting to plan", "A builder can draft the plan next.", { role });
  if (role === "scout") return answer("scouting-ready", "retrying", "Waiting to research", "A builder can write the report next.", { role });
  return answer("ready", "retrying", "Ready to run", "A builder is free and nothing is in the way.", { role });
}

/** The review projection, shaped for readers (v50). */
function reviewViewOf(sourceRun: number, retry: ReviewRetryState): ReviewDispatchView {
  const current = retry.live ?? (retry.state === "queued" ? null : retry.latest);
  return {
    sourceRun,
    state: retry.state,
    attempt: retry.state === "queued" ? retry.nextAttempt : current?.attempt ?? null,
    cap: retry.cap,
    retriesUsed: retry.retriesUsed,
    retriesRemaining: retry.retriesRemaining,
    latestRun: retry.latest?.runId ?? null,
    latestReason: retry.latest?.reason ?? null,
    interrupted: retry.latest !== null && wasInterrupted(retry.latest),
    queued: retry.openRequest === null ? null : { requestedBy: retry.openRequest.requestedBy, origin: retry.openRequest.origin },
  };
}

function approvedProfile(scope: ReturnType<Store["getScope"]>): ExecutionProfile | null {
  if (scope === null) return null;
  return scope.approvedProfile ?? scope.profile ?? null;
}

/** The read-side lifecycle answer. Project access limits dependency detail, never the readiness gate. */
/** The builders that may take work in `repo`, as dispatch decides: registered and not retired (`all`), bound to the
 * project (`eligible`; only the assigned one when a task names one), and checking in now (`alive`). The first-run
 * "Builder connected" step reads the same answer, so it is done only when a task there could start. */
export function buildersFor(store: Store, repo: string, now: Date, assignedRunner: string | null = null): { all: Runner[]; eligible: Runner[]; alive: Runner[]; watching: Runner[] } {
  const all = store.listRunners().filter(one => one.retiredAt === null);
  const bound = all.filter(one => one.repos.includes(repo));
  const eligible = assignedRunner === null ? bound : bound.filter(one => one.name === assignedRunner);
  const alive = eligible.filter(one => isAlive(one, now));
  return { all, eligible, alive, watching: alive.filter(one => watchingProject(store, one.name, repo, now)) };
}

/**
 * Whether a checking-in builder's loop for `repo` is running (self-healing, item 2): it holds a live watch lease there,
 * or it never watched the project at all (a cron `tick` builder, which no watch lease describes). A builder whose
 * lease for the project lapsed is not free for it, however recently the builder itself checked in: its other projects'
 * loops keep its heartbeat fresh while this one is stopped.
 */
function watchingProject(store: Store, runner: string, repo: string, now: Date): boolean {
  const row = store.handle.prepare("SELECT MAX(expires_at) AS until FROM watch_lease WHERE runner = ? AND repo = ?").get(runner, repo);
  const until = row?.["until"];
  return until === null || until === undefined || String(until) > now.toISOString();
}

/** The words for a project whose builder checks in while its loop there stopped. */
const WATCH_STALLED_WORDS = "This project's builder stopped; Toolroll is restarting it.";
export const DETACHED_PROJECT = {
  summary: "Project isn't on a branch",
  detail: "The project folder has no branch checked out, so nothing can start. Switch it to a branch, such as main; the task then starts by itself.",
};

/** Whether a task in `repo` could start for want of nothing but a person: a live builder bound to it, whose loop for
 * the project is running. */
export function builderReadyFor(store: Store, repo: string | null, now: Date): boolean {
  return repo !== null && buildersFor(store, repo, now).watching.length > 0;
}

/** The project the first-run "Builder connected" step speaks for, on Chat and the board alike: the open one; else the
 * saved project of the first filed task the viewer may see (All projects); else, only before any task exists, the
 * first managed project. Null when tasks exist but none sits in a project the viewer may see: then nothing says done. */
export function firstRunBuilderRepo(store: Store, selected: string | null, visible: (repo: string | null) => boolean, managed: readonly string[]): string | null {
  if (selected !== null) return selected;
  const placed = store.handle.prepare("SELECT repo FROM task_ref WHERE repo IS NOT NULL ORDER BY id").all() as { repo: string }[];
  const first = placed.find(row => visible(row.repo));
  if (first !== undefined) return first.repo;
  return store.hasAnyWork() ? null : managed[0] ?? null;
}

export function diagnoseTaskDispatch(
  store: Store,
  taskId: string,
  now: Date,
  readableRepos: readonly string[] | null = null,
  known?: { state: import("./store.js").TaskState; ref: { id: number; repo: string | null; assignedRunner: string | null; planProvider: string | null } },
): DispatchDiagnosis | null {
  const task = known !== undefined ? { state: known.state } : store.getTask(taskId);
  const ref = known !== undefined ? known.ref : store.lookupRef(taskId);
  if (task === null || ref === null) return null;

  if (task.state === "done") {
    const runs = store.runsFor(ref.id);
    const result = runs.find(run => (run.role === "builder" || run.role === "scout") && (run.outcome === "built" || run.outcome === "no-change") && run.finishedAt !== null);
    if (result?.role === "scout") return answer("complete", "terminal", "Report ready", "The research report is ready to review.", { action: "open-result" });
    const proof = result === undefined ? null : store.proofVerdictFor(result.id);
    const accepted = result !== undefined && store.proofAcceptance(result.id) !== null;
    // THE REVIEW STATUS (v50): read from the bounded retry projection — the
    // open request and the NEWEST root attempt in ordinal order — so a
    // queued retry is never hidden behind an older failed run, and every
    // answer below names the attempt count and the one explicit next act.
    const retry = result === undefined ? null : store.reviewRetryStateOf(result.id);
    const review = result === undefined || retry === null || retry.state === "unrequested" ? null : reviewViewOf(result.id, retry);
    // The words are the workspace's shared projection (package 1, review
    // fixes): the same label and detail the Work rows, task page, focused
    // chat, receipt, and review cockpit render for this exact result —
    // a review in flight included. The codes stay the contract.
    const autoReview = result === undefined ? null : buildReviewOf(store, result.id);
    const automaticPending = autoReview?.state === "pending";
    const reviewer = automaticPending ? reviewAgentName(store, taskId, ref.repo, autoReview?.reviewerRun) : null;
    const reviewFacts = reviewFactsOf(retry, runner => {
      const one = store.getRunner(runner)?.runner;
      return one !== undefined && isAlive(one, now);
    }, automaticPending, reviewer, autoReview?.reviewPart);
    // A no-change conclusion owes no proof beyond its handoff and sealed
    // diff (the task page's own "attested floor"); with both on record it
    // is complete, not verification-needed.
    const noChangeRecord =
      result === undefined || result.outcome !== "no-change"
        ? undefined
        : (() => { const kinds = new Set(store.artifactsFor(result.id).map(one => one.kind)); return kinds.has("handoff") && kinds.has("terminal-diff"); })();
    const status = resultStatusOf(
      result === undefined
        ? null
        : { runId: result.id, role: result.role, outcome: result.outcome, verdict: proof?.verdict ?? null, reasons: proof?.reasons ?? [], accepted, review: reviewFacts, ...(noChangeRecord === undefined ? {} : { recordComplete: noChangeRecord }) },
      result === undefined ? null : store.publicationForRun(result.id),
    );
    if (REVIEW_TOKENS.has(status.token)) {
      const code = status.token as "reviewing" | "review-pending" | "review-failed" | "review-exhausted";
      return answer(code, "waiting", status.label, status.detail, { action: !automaticPending && retry?.state === "retryable" ? "retry-review" : null, review });
    }
    if (!accepted && proof?.verdict === "refuted") return answer("proof-refuted", "waiting", status.label, `${status.detail} Open the result to send it back, or accept it with a reason.`, { action: "open-result", review });
    if (!accepted && proof?.verdict === "short") return answer("needs-verification", "waiting", status.label, `${status.detail} Open the result to see which requirements still need checking.`, { action: "open-result", review });
    if (!accepted && proof === null && noChangeRecord !== true) return answer("needs-verification", "waiting", status.label, status.detail, { action: "open-result", review });
    return answer(
      "complete",
      "terminal",
      status.label,
      review?.state === "succeeded" && review.attempt !== null && review.attempt > 1
        ? `${status.detail} Its independent review succeeded on attempt ${review.attempt} of ${review.cap}.`
        : status.detail,
      { action: "open-result", review },
    );
  }
  if (task.state === "cancelled") {
    // Replaced, never "Cancelled": a successor carries the work on.
    const successor = store.replacementOf(taskId);
    if (successor === null) return answer("cancelled", "terminal", "Cancelled", "Nothing else will run for this task.");
    const repo = readableRepos === null ? null : store.lookupRef(successor)?.repo ?? null;
    const words = replacedWords(readableRepos !== null && (repo === null || !readableRepos.includes(repo)) ? HIDDEN_TASK : successor);
    return answer("cancelled", "terminal", words, `${words}. Nothing else will run for this task.`);
  }
  if (task.state === "failed") {
    // The family's latest finished attempt's own recorded reason, or that none was recorded: never "review its incident".
    const family = store.taskFamilyOf(taskId, ref.repo === null ? [] : [ref.repo], ref.repo === null);
    const runs = family === null || family.problem !== null ? store.runsFor(ref.id) : family.versions.flatMap(version => store.runsFor(version.refId));
    const stopped = vanishedStopOf(store, ref.id);
    return answer("failed", "terminal", "Needs a retry", stopped === null ? failedAttemptSentence(latestFinishedAttempt(runs)?.reason) : vanishedStopSentence(stopped), { action: "retry-task" });
  }
  const lease = store.currentLiveLease(ref.id, now);
  if (lease !== null) {
    // Taken, with no attempt open (its checkout is being made, or its start failed and it's going back): it's starting.
    const open = store.handle.prepare("SELECT 1 FROM run WHERE task_ref = ? AND lease_id = ? AND outcome IS NULL LIMIT 1").get(ref.id, lease) !== undefined;
    if (!open && task.state === "queued") return readyAnswer(dispatchRoleFor(store, ref.id, now), true);
    return answer("running", "running", "Running now", "A builder is working on it now.");
  }
  if (task.state === "running") return answer("vanished-run", "waiting", "Build vanished", "The build stopped unexpectedly. Retry it.", { action: "retry-task" });
  if (updateAdmissionPaused(store.raw())) return answer("updating", "waiting", "Waiting for app update", UPDATE_PAUSED);

  const local = taskReadinessBlocker(store, ref.id, now);
  if (local?.code === "hold") {
    // The storage check couldn't finish (dispose.ts holdForStorage): its own words, and Try again.
    if (local.ownerKind === "backoff" && local.message.startsWith(`held: ${STORAGE_HOLD_PREFIX}`)) {
      const when = local.until === null ? "" : ` It tries again on its own ${retryWhenWords(local.until, now)}.`;
      return answer("storage-blocked", "waiting", "Needs macOS permission", `${local.message.slice(`held: ${STORAGE_HOLD_PREFIX}`.length)}${when}`, { action: "unhold", nextAt: local.until });
    }
    // A launch that kept failing (launch-failures.ts, owner launch:<ref>): what went wrong, and when it tries again or
    // that it waits on a person's Try again.
    if (local.ownerKind === "backoff" && (local.ownerId ?? "").startsWith("launch:") && local.message.startsWith(`held: ${LAUNCH_HOLD_PREFIX}`)) {
      const said = launchHoldSentence(local.message.slice("held: ".length));
      if (local.until === null) return answer("launch-blocked", "waiting", "Can't start", said, { action: "unhold" });
      return answer("retry-scheduled", "retrying", "Retry scheduled", `${said.replace(/ Try again[^.]*\.$/, "")} It tries again ${retryWhenWords(local.until, now)}.`, { nextAt: local.until });
    }
    // A follow-up waiting for its parent's work to land on main (follow-up-parent.ts): no question, it starts on its own.
    const parent = local.ownerKind === "backoff" && (local.ownerId ?? "").startsWith(PARENT_WAIT_OWNER) ? parentOfWaitReason(local.message.replace(/^held: /, "")) : null;
    if (parent !== null) {
      const parentRepo = readableRepos === null ? null : store.lookupRef(parent)?.repo ?? null;
      const hidden = readableRepos !== null && (parentRepo === null || !readableRepos.includes(parentRepo));
      return answer("waiting-dependency", "waiting", "Waiting for another task", parentWaitWords(hidden ? "a task in another project" : parent), { blockerTaskId: hidden ? null : parent });
    }
    if (local.ownerKind === "backoff" && (local.ownerId ?? "").startsWith(START_HOLD_PREFIX)) {
      return answer("getting-code", "waiting", "Getting the latest code", "It starts as soon as the project's latest code is here.", { nextAt: local.until });
    }
    // A planner's own backoff (claim.ts sealPlanFailure, owner plan:<ref>): the plan is tried again, never a build.
    if (local.ownerKind === "backoff" && (local.ownerId ?? "").startsWith("plan:")) {
      return answer("plan-retry", "retrying", "Retry scheduled", local.until === null ? "The plan is tried again soon." : `The plan is tried again ${retryWhenWords(local.until, now)}.`, { nextAt: local.until });
    }
    // Out of quota with no fallback and no reset time (claim.ts sealFailure): the stall sentence, never a retry count.
    if (local.ownerKind === "backoff" && (local.ownerId ?? "").startsWith(QUOTA_HOLD_PREFIX)) {
      return answer("provider-quota", "retrying", local.message.slice("held: ".length), QUOTA_STALL_DETAIL, { nextAt: local.until });
    }
    if (local.ownerKind === "backoff") {
      // Run 2085: an attempt that stopped before its handoff says so plainly.
      const last = store.runsFor(ref.id).find(one => one.role === "builder" && one.finishedAt !== null);
      // Said once, with a time a person reads (nextAt keeps the exact stamp for machines).
      const when = local.until === null ? "" : ` It tries again ${retryWhenWords(local.until, now)}.`;
      if (last?.reason === "no-handoff") return answer("retry-scheduled", "retrying", "Retry scheduled", `The agent stopped before handing off; its work was kept and it is being resumed.${when}`, { nextAt: local.until });
      return answer("retry-scheduled", "retrying", "Retry scheduled", local.until === null ? "The failed attempt is backing off before retrying." : `It tries again ${retryWhenWords(local.until, now)}.`, { nextAt: local.until });
    }
    if (local.ownerKind === "decision") return answer("waiting-decision", "waiting", "Waiting on your answer", "An agent parked a question; answering it resumes the task.", { action: "answer-decision" });
    const planning = local.ownerKind === "incident" ? plannerIncident(store, local.ownerId) : null;
    if (planning === "stalled") return answer("planning-stopped", "waiting", "Planning stopped", "Planning stopped after repeated failures. Plan again, or edit the task.");
    if (planning === "invalid") return answer("plan-stopped", "waiting", "Plan didn't pass", "The plan didn't pass its checks. Plan again, or edit the task.");
    if (local.ownerKind === "incident") return answer("waiting-incident", "waiting", "Needs a retry", "The last attempts failed the same way. Retry, or change the plan.", { action: "retry-task" });
    if (local.ownerKind === "stop") return answer("stopped", "waiting", "Paused", `${local.message.replace(/^held:\s*/, "")}. The attempt's work is preserved; resuming that exact attempt lifts this pause.`, { action: "resume-run" });
    return answer("held", "waiting", "On hold", local.message.replace(/^held:\s*/, ""), { action: local.ownerKind === "operator" ? "unhold" : "inspect-hold" });
  }
  if (local?.code === "dependency") {
    const terminal = local.blockerState === "failed" || local.blockerState === "cancelled";
    const blockerRepo = readableRepos === null ? null : store.lookupRef(local.blockerId)?.repo;
    const hidden = readableRepos !== null && (blockerRepo == null || !readableRepos.includes(blockerRepo));
    const blocker = hidden ? "A task in another project" : local.blockerId;
    const blockerTaskId = hidden ? null : local.blockerId;
    if (terminal) {
      return answer("terminal-dependency", "waiting", "A required task did not finish", `${blocker} ${local.blockerState === "cancelled" ? "was cancelled" : "failed"} before it finished.`, { action: "repair-dependency", blockerTaskId });
    }
    if (local.untilLanded === true) {
      return answer("waiting-dependency", "waiting", hidden ? "Waiting for another task to land" : `Waiting for ${blocker} to land`, `${blocker} must land on main before this task can start.`, { blockerTaskId });
    }
    return answer("waiting-dependency", "waiting", "Waiting for another task", `${blocker} must finish before this task can start.`, { blockerTaskId });
  }
  if (local?.code === "follow-up-parent") {
    const parentRepo = readableRepos === null ? null : store.lookupRef(local.parentId)?.repo ?? null;
    const hidden = readableRepos !== null && (parentRepo === null || !readableRepos.includes(parentRepo));
    const shown = hidden ? "a task in another project" : local.parentId;
    const blockerTaskId = hidden ? null : local.parentId;
    if (local.standing === "cancelled" || local.standing === "archived") {
      const cap = hidden ? "A task in another project" : local.parentId;
      return answer(
        "terminal-dependency",
        "waiting",
        "A required task did not finish",
        local.standing === "archived" ? `${cap} was put away, so this follow-up will close.` : `${cap} was cancelled with nothing replacing it.`,
        { blockerTaskId },
      );
    }
    return answer("waiting-dependency", "waiting", "Waiting for another task", parentWaitWords(shown), { blockerTaskId });
  }

  const role = dispatchRoleFor(store, ref.id, now);
  const scope = store.getScope(taskId);
  if (ref.repo === null) return answer("needs-project", "waiting", "Needs a project", "Choose a project for this task so it can start.", { action: "place-task", role });
  if (role !== "planner") {
    if (scope === null) return answer("needs-scope", "waiting", "Needs a plan", "Write the plan, or ask the planner to draft it.", { action: "write-scope", role });
    if (scope.profileState === "unresolved") return answer("needs-agent-profile", "waiting", "Needs an agent profile", scope.unresolvedReason ?? "Choose an available provider and model.", { action: "select-agent", role });
    if (!scopeApprovedForDispatch(store, ref.id, now) || !approvalOf(scope).approved) {
      return answer("needs-approval", "waiting", "Needs your approval", routeChangeOf(store, taskId) ?? "Review the plan and approve it so a builder can start.", { action: "approve-scope", role });
    }
  }

  const gap = missingCapability(store, ref.id, ref.repo, now);
  if (gap !== null) return answer("missing-requirement", "waiting", "Missing a requirement", gap, { action: "repair-capability", role });

  const { all, eligible, alive, watching } = buildersFor(store, ref.repo, now, ref.assignedRunner);
  if (eligible.length === 0) {
    const detail = ref.assignedRunner === null
      ? all.length === 0
        ? "This project has not been connected to a builder yet."
        : "Your connected builders do not include this project yet."
      : `This task is assigned to ${ref.assignedRunner}, but that builder is not connected to this project.`;
    return answer("no-worker-registered", "waiting", "Builder not connected", detail, { action: "start-worker", role });
  }
  if (alive.length === 0) {
    return answer(
      "no-worker-online",
      "waiting",
      "Builder disconnected",
      `${eligible.length === 1 ? "The builder for this project has" : "All builders for this project have"} stopped checking in. This task starts automatically when ${eligible.length === 1 ? "it reconnects" : "one reconnects"}.`,
      { action: "start-worker", role },
    );
  }
  if (watching.length === 0) return answer("watch-stalled", "waiting", "Builder restarting", WATCH_STALLED_WORDS, { role });
  const available = watching.filter(one => store.liveClaimCount(one.name, now) < one.capacity);
  if (available.length === 0) return answer("worker-at-capacity", "retrying", "Waiting its turn", "Builders are busy; it starts when one is free.", { role });

  const checksOnly = role === "builder" && checksOnlyRelease(scope, ref.repo);
  const profile = approvedProfile(scope);
  const runnerNames = available.map(one => one.name);
  const fallback = !checksOnly && role === "builder" && profile !== null ? peekDispatchEntryOf(store, ref.id, taskId, now, runnerNames) : null;
  const activeFallback = fallback !== null && !("problem" in fallback) ? fallback : null;
  const effectiveProfile = activeFallback !== null ? activeFallback.entry.profile : profile;
  const resolvedBaseAuthMode = (): AuthMode => {
    if (effectiveProfile === null) return "subscription";
    if (role === "builder") {
      const sealedAuth = sealedBaseAuthModeOf(store, taskId);
      if (sealedAuth !== null) return sealedAuth;
    }
    const strict = readAuthModeStrict(effectiveProfile.provider);
    return strict.ok ? strict.mode : "subscription";
  };
  const effectiveAuthMode: AuthMode = activeFallback !== null ? activeFallback.entry.authMode : resolvedBaseAuthMode();
  if (!checksOnly && effectiveProfile !== null && role === "builder") {
    // The agents' own usage readings or runner quota rows say the build agent is out, and no approved fallback takes it.
    const out = outOfQuota(store, { provider: effectiveProfile.provider, model: effectiveProfile.model, authMode: effectiveAuthMode }, now, { runners: runnerNames });
    if (out !== null) {
      return answer("provider-quota", "retrying", quotaStallWords(effectiveProfile.model, out, now), out.resetAt === null ? "It gave no reset time. Choose another agent, or wait for the limit to reset." : QUOTA_STALL_DETAIL, { action: out.resetAt === null ? "select-agent" : null, nextAt: out.resetAt, role });
    }
  }
  if (!checksOnly && effectiveProfile !== null) {
    const exhausted = available.map(one => store.readQuotaState(one.name, effectiveProfile.provider, effectiveProfile.model, now, effectiveAuthMode)).filter(one => one?.state === "exhausted");
    if (exhausted.length === available.length) {
      const resets = exhausted.map(one => one?.resetAt ?? null).filter((one): one is string => one !== null).sort();
      const nextAt = resets[0] ?? null;
      const window = nextAt === null ? null : Date.parse(nextAt) - now.getTime() > 5 * 3_600_000 ? "weekly" : "5-hour";
      return answer("provider-quota", "retrying", quotaStallWords(effectiveProfile.model, { window, resetAt: nextAt }, now), nextAt === null ? "It gave no reset time. Choose another agent, or wait for the limit to reset." : QUOTA_STALL_DETAIL, { action: nextAt === null ? "select-agent" : null, nextAt, role });
    }
  }

  // The sign-in pause: the task's provider stopped working; nothing it would
  // run starts until someone signs in (or a run or check on it works again).
  const provider = effectiveProfile?.provider ?? (role === "planner" ? ref.planProvider : null) ?? null;
  const signedOut = checksOnly ? null : provider !== null ? authPauseOf(store, provider) : authWaitOf(store, ref.id);
  if (signedOut !== null) {
    return answer("signed-out", "waiting", signInReason(signedOut), signInAgainWords(signedOut), { role });
  }

  // The first run before any agent is signed in (agentlessFirstRun: planning, nothing routed, no agent): say so and the
  // one command, never a routing hint. It starts by itself once a builder sees an agent signed in.
  const agentless = agentlessFirstRun(store, ref, role === "planner", alive.map(one => one.name));
  if (agentless !== null) return answer("signed-out", "waiting", NO_AGENT_TITLE, agentless.words, { role });

  // The agent it runs on isn't installed on any free builder (the readiness halt skips it there, operate.ts): said
  // once, with the exact install command. It starts by itself once a builder sees the agent (every two minutes).
  const routed = role === "planner"
    ? ref.planProvider ?? store.phaseConfig(ref.repo, "plan")?.provider ?? store.phaseConfig(INSTALLATION_SCOPE, "plan")?.provider ?? null
    : effectiveProfile?.provider ?? null;
  if (!checksOnly && routed !== null && available.every(one => { const seen = store.runnerReadinessOf(one.name, routed); return seen !== null && notInstalled(seen); })) {
    const words = notInstalledWords(routed);
    if (words !== null) return answer("agent-not-installed", "waiting", words.title, words.sentence, { role });
  }
  if (routed !== null && isAcpProvider(routed) && available.every(one => store.acpAttestationFor(routed, one.name) === null)) {
    const name = ACP_AGENTS[routed].name;
    const where = available.length === 1 ? available[0]!.name : "any free builder";
    return answer("agent-not-checked", "waiting", `${name} isn't checked`, `${name} isn't enabled on ${where}. Open Settings → Agents on the builder to enable it.`, { action: "repair-capability", role });
  }

  if (role === "planner") {
    // The filed request's own gate (contract handoff, task 1): a request
    // the planner could not be given whole is refused before spend, and
    // this is where the task page says so.
    const sourceProblem = plannerSourceProblemOf(store, taskId);
    if (sourceProblem !== null) return answer("planner-source", "waiting", sourceProblem.title, sourceProblem.detail, { action: "write-scope", role });
    return readyAnswer(role);
  }
  // Plane-enforced quiet (release-quiet.ts): the claim refuses the same fact, inside its transaction.
  if (quietHolds(role) && runningReleaseCheck(store, now, ref.id) !== null) return answer("release-check-quiet", "waiting", "Waiting for a release check", RELEASE_CHECK_WAIT_DETAIL, { role });
  if (role === "scout") return readyAnswer(role);
  if (role === "builder" && ref.repo !== null) {
    // Only the worker inspects HEAD. This observation never gates a claim or a later tick.
    if (store.handle.prepare("SELECT 1 FROM dispatch_skip WHERE task_ref = ? AND reason = 'project-detached' AND ended_at IS NULL").get(ref.id)) {
      return answer("project-detached", "waiting", DETACHED_PROJECT.summary, DETACHED_PROJECT.detail, { role });
    }
    // As the engine decides (scheduler.rs): each free builder holds this project to its own limit, builds only.
    const file = store.databaseFile(), setting = file === null ? PROJECT_CONCURRENCY_DEFAULT : projectConcurrency(file, ref.repo);
    const limits = available.map(one => effectiveConcurrency(setting, one.capacity));
    if (available.every((one, at) => (store.liveClaimCountsByRepo(one.name, now).get(ref.repo!) ?? 0) >= limits[at]!)) {
      const limit = Math.max(...limits);
      return answer("worker-at-capacity", "retrying", "Waiting its turn",
        `This project builds ${limit === 1 ? "one task" : `${limit} tasks`} at once. It starts when one finishes.`, { role });
    }
  }
  return readyAnswer(role);
}

export function diagnosisIsDispatchable(diagnosis: DispatchDiagnosis | null): boolean {
  return diagnosis?.code === "ready" || diagnosis?.code === "planning-ready" || diagnosis?.code === "scouting-ready";
}

/** Attach the same lifecycle answer to the bounded fleet snapshot used by
 * both direct chat and the long-running lead. */
export function withDispatchDiagnoses(store: Store, snapshot: ChatSnapshot, now: Date): ChatSnapshot {
  return {
    ...snapshot,
    tasks: snapshot.tasks.map(one => ({ ...one, dispatch: diagnoseTaskDispatch(store, one.id, now) })),
  };
}

/** When a backed-off task tries again, as a person reads it: "in under a minute", "in 3 minutes", or later in this
 * computer's own time, as a usage limit's reset reads (resetWhenWords): "at 16:40", "tomorrow at 09:00". */
export function retryWhenWords(until: string, now: Date, zone: string = viewerZone()): string {
  const ms = Date.parse(until) - now.getTime();
  if (Number.isNaN(ms)) return "soon";
  if (ms <= 60_000) return "in under a minute";
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) return `in ${minutes} minutes`;
  return resetWhenWords(until, now, zone);
}

// ---- a first run with no coding agent signed in (W1) ---------------------------------------------------------------

/** The title every surface shows while no coding agent is signed in where the work would run. */
export const NO_AGENT_TITLE = "No coding agent is signed in";
/** The one line after it: the command, and that nothing else is needed. */
export const noAgentWords = (command: string, modelsCleared = false): string => modelsCleared
  // Models were chosen here once and then cleared: a sign-in never fills them again (model-choices.ts
  // fillDefaultRouting), so nothing promises a start by itself; the person chooses them.
  ? `${NO_AGENT_TITLE}. Run \`${command}\`, then choose its models in Settings → Models.`
  : `${NO_AGENT_TITLE}. Run \`${command}\`, then it starts by itself.`;
/** Whether models were ever chosen or cleared here (a models generation exists): no automatic fill will run. */
export function modelsEverChosen(store: Store): boolean {
  return store.handle.prepare("SELECT 1 FROM models_generation LIMIT 1").get() !== undefined;
}

type AgentReadiness = { provider: string; state: string; probe: string };
/** Not on the builder's PATH at all (runner.ts PATH_PROBE). */
const notInstalled = (one: AgentReadiness): boolean => one.state === "unavailable" && one.probe === PATH_PROBE;
/** Its own login check said plainly that it is not signed in: Claude Code's `claude auth status` (LOGIN_PROBE), or
 * Codex's `codex login status`. A version failure, a timeout or an unreadable answer proves neither. */
const signedOut = (one: AgentReadiness): boolean => one.state === "unavailable" && (one.probe === LOGIN_PROBE || (one.provider === "codex" && one.probe === "identity"));
// (A login check that timed out or failed some other way is recorded as IDENTITY_FAILED_PROBE: never a sign-out.)

/** The sign-in command for an install with no agent: `claude auth login` when Claude Code is there, `codex login` when
 * only Codex is, else install Claude Code and sign in (first-run.ts signInCommandFor, the welcome's own rule). */
export function agentlessCommand(claudeInstalled: boolean, codexInstalled: boolean, platform: NodeJS.Platform = process.platform): string {
  return signInCommandFor({ claude: claudeInstalled ? "signed-out" : "not-installed", codex: codexInstalled ? "signed-out" : "not-installed" }, platform);
}

/**
 * Whether no coding agent is signed in on any of these builders: on every one, Claude Code and Codex were each
 * observed (runner.ts observeProviderReadiness) specifically not installed or not signed in, and no agent at all is
 * ready or unknown there. Null otherwise: any agent could run, an observation doesn't prove sign-out (a version check
 * failed, a probe timed out), a builder hasn't reported both (a test's fake agent, an older builder), or there is no
 * builder — then the other, more specific answers apply.
 */
function agentlessSignIn(store: Store, runners: readonly string[], platform: NodeJS.Platform = process.platform): { command: string; words: string } | null {
  if (runners.length === 0) return null;
  let claudeInstalled = false, codexInstalled = false;
  for (const name of runners) {
    const reported = store.providerReadiness(name);
    const claude = reported.find(one => one.provider === "claude"), codex = reported.find(one => one.provider === "codex");
    if (claude === undefined || codex === undefined || reported.some(one => one.state !== "unavailable")) return null;
    if (!(notInstalled(claude) || signedOut(claude)) || !(notInstalled(codex) || signedOut(codex))) return null;
    claudeInstalled ||= signedOut(claude);
    codexInstalled ||= signedOut(codex);
  }
  const command = agentlessCommand(claudeInstalled, codexInstalled, platform);
  return { command, words: noAgentWords(command, modelsEverChosen(store)) };
}

/** No models chosen anywhere here: no role row, tier row or other-provider candidate, at the installation or any
 * project (the same test as model-choices.ts fillDefaultRouting's "nothing set"). */
function modelsUnset(store: Store): boolean {
  return store.handle.prepare("SELECT 1 FROM phase_config UNION ALL SELECT 1 FROM phase_tier_config UNION ALL SELECT 1 FROM phase_tier_alternate LIMIT 1").get() === undefined;
}

/**
 * The first run's one wait, said as such: a task waiting for its plan, with no planner pinned and no models chosen
 * anywhere (so nothing else can be its blocker), on builders where no coding agent is signed in (agentlessSignIn).
 * Null for anything with a route of its own: its routed provider's own blocker (quota, key, sign-in, version) applies.
 */
export function agentlessFirstRun(store: Store, ref: { planProvider: string | null }, planning: boolean, runners: readonly string[], platform: NodeJS.Platform = process.platform): { command: string; words: string } | null {
  if (!planning || ref.planProvider !== null || !modelsUnset(store)) return null;
  return agentlessSignIn(store, runners, platform);
}

/** An expired sign-in's line: what happened, the command, and that the task starts again by itself once it works. */
export function signInAgainWords(pause: Pick<AuthPause, "provider" | "authMode">): string {
  if (!pauseCommand(pause)) return `${signInReason(pause)}.`;
  return `${signInReason(pause)}. Run \`${messageCommand(pause)}\`, then it starts again by itself.`;
}

/** When a usage limit resets, in this computer's own time: "at 16:40", "tomorrow at 09:00", "on Nov 14 09:00". */
function resetWhenWords(at: string, now: Date, zone: string = viewerZone()): string {
  const words = shortWhen(at, now, zone, true);
  if (words === at) return "later";
  if (/^\d/.test(words)) return `at ${words}`;
  if (words.startsWith("Tomorrow ")) return `tomorrow at ${words.slice("Tomorrow ".length)}`;
  if (words.startsWith("Yesterday ")) return "now";
  return `on ${words}`;
}

/** An incident hold's planning incident, by kind: "stalled" (planning failed again and again), "invalid" (the plan or
 * the planner's question failed its checks), or null (no planning incident). */
function plannerIncident(store: Store, ownerId: string | undefined): "stalled" | "invalid" | null {
  if (ownerId === undefined || !/^[1-9][0-9]*$/.test(ownerId)) return null;
  const row = store.handle.prepare("SELECT incident.kind, run.role FROM incident JOIN run ON run.id = incident.run WHERE incident.id = ?").get(Number(ownerId));
  if (row === undefined || row["role"] !== "planner" || !PLANNER_INCIDENT_KINDS.has(String(row["kind"]))) return null;
  return row["kind"] === "plan-attempts-exhausted" ? "stalled" : "invalid";
}

/**
 * Self-healing, for `toolroll doctor` and anything else that compares the queue with the builders: each project whose
 * builders check in while none holds a live watch lease there (watchingProject), with how many queued tasks there now
 * wait on it (their diagnosis is watch-stalled). A project whose builder never watched it (a cron builder) is never
 * listed. Read-only; at most `limit` queued tasks are diagnosed.
 */
export function watchStalledProjects(store: Store, now: Date, limit = 500): { repo: string; ready: number }[] {
  const ready = new Map<string, number>();
  const queued = store.handle.prepare(`SELECT t.id AS id, tr.repo AS repo FROM task t JOIN task_ref tr ON tr.backend = ? AND tr.external_id = t.id
    WHERE t.state = 'queued' AND tr.repo IS NOT NULL ORDER BY t.id LIMIT ?`).all(BUILT_IN, limit);
  for (const row of queued) {
    if (diagnoseTaskDispatch(store, String(row["id"]), now)?.code !== "watch-stalled") continue;
    ready.set(String(row["repo"]), (ready.get(String(row["repo"])) ?? 0) + 1);
  }
  const repos = new Set<string>(ready.keys());
  for (const runner of store.listRunners()) if (runner.retiredAt === null) for (const repo of runner.repos) repos.add(repo);
  return [...repos].sort().flatMap(repo => {
    const builders = buildersFor(store, repo, now);
    return builders.alive.length > 0 && builders.watching.length === 0 ? [{ repo, ready: ready.get(repo) ?? 0 }] : [];
  });
}
