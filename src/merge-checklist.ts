/** "Can I merge?" (docs/plans/plain-toolroll.md P1.6): one checklist per task, read from the records the task page,
 * the result page and the pull request row already read, with nothing recomputed and nothing checked live. Each row
 * says one fact about the task's current result; a blocker carries one existing act the person can take: Run checks,
 * Retry, or Ask the agent to fix (Send back with a note naming the blocker). Nothing here acts: it is a read, and every
 * act it names is the person's own post through its usual door.
 *
 * An unknown conflict or branch status calls for a check in the repository or on GitHub. */
import { assignmentOf, type AssignmentAccess, type AssignmentSnapshot } from "./assignment.js";
import { pullRequestFollowOf, pullRequestViewOf, publishingOf } from "./pull-request-flow.js";
import { releaseCiHoldOf, releaseCiRunningOf } from "./release-ci-hold.js";
import { isRevisionFeedback } from "./result-review.js";
import { approvalOf, deployGateScope } from "./scope.js";
import { shipChecksForTask, type Store } from "./store.js";
import { approvedCheckStateOf, completedByOf, requirementWordOf } from "./task-status.js";
import { projectCheckSet } from "./check-levels.js";
import { projectName } from "./project.js";
import { landingBranchOf, landingHistoryOf, publishesThroughPullRequests, shownName } from "./local-landing.js";
import { catchUpConflictOf, upToDateNote } from "./revision-catch-up.js";
import { standingBranch } from "./teardown-git.js";
import { recentGitReads, type GitRead, type TaskBaseView } from "./task-base.js";

/** The bounded git reads a checklist's landing history uses (display only, answers kept for a moment). */
const landingReads: GitRead = recentGitReads();

/** A task's landing history when its work is on its branch now (landingHistoryOf), else null: what the checklist says in
 * place of "Not yet" for work that already landed. Projects that publish through pull requests have none. */
export function landedNowOf(store: Store, assignment: AssignmentSnapshot, read: GitRead = landingReads): { words: string; reverted: boolean } | null {
  // Only accepted work lands: anything else reads nothing more (no statement, no git read).
  const head = assignment.state === "complete" ? assignment.receipt?.head ?? null : null;
  if (head === null || assignment.repo === null || publishesThroughPullRequests(store, assignment.repo)) return null;
  const history = landingHistoryOf(store, assignment.repo, assignment.rootId, head, read);
  return history !== null && history.landed ? { words: history.words, reverted: history.reverted } : null;
}

const CHECKLIST_KEYS = ["plan", "build", "checks", "requirements", "pull-request", "pr-ci", "up-to-date", "conflicts", "comments", "release"] as const;
export type ChecklistKey = (typeof CHECKLIST_KEYS)[number];
/** yes: done; no: in the way (with its act when one exists); waiting: under way, nothing to do yet; unknown: Toolroll
 * keeps no record of it; note: a fact worth seeing that is not in the way (no check is set: Land doesn't need one);
 * skip: doesn't apply to this task. */
type ChecklistMark = "yes" | "no" | "waiting" | "unknown" | "note" | "skip";
/** The existing act a blocker carries. `fix`: Send back, with `note` as its feedback (empty: send the saved notes). */
type ChecklistAct = { kind: "run-checks"; run: number } | { kind: "retry"; taskId: string } | { kind: "fix"; run: number; note: string };
type ChecklistRow = { key: ChecklistKey; label: string; mark: ChecklistMark; say: string; act: ChecklistAct | null };
export type MergeChecklist = {
  taskId: string; activeTaskId: string; run: number | null; head: string | null;
  /** yes: all applicable checks known and clear; no: a blocker; not-yet: waiting or unknown.
   * landed: its work is already on the branch (local-landing.ts landingHistoryOf): the sentence is that history and
   * there are no rows, since nothing is left to merge (everyday-9 E1). */
  answer: "yes" | "no" | "not-yet" | "merged" | "landed";
  sentence: string;
  rows: ChecklistRow[];
};

const CHECKLIST_LABELS: Readonly<Record<ChecklistKey, string>> = {
  plan: "Plan approved",
  build: "Build finished",
  checks: "Project checks passed on this commit",
  requirements: "Requirements met",
  "pull-request": "Pull request open",
  "pr-ci": "PR CI passed on this exact commit",
  "up-to-date": "Up to date with main",
  conflicts: "No conflicts",
  comments: "Review comments answered",
  release: "Release check passed",
};
/** Branch standing has not been verified. Conflict checks name where to look. */
export const NOT_RECORDED_LOCAL = "Confirm the branch is up to date.";
/** The act labels, the same words the result page uses. */
const CHECKLIST_ACT_LABELS: Readonly<Record<ChecklistAct["kind"], string>> = { "run-checks": "Run checks", retry: "Retry", fix: "Ask the agent to fix" };

const short = (sha: string | null | undefined): string => sha == null ? "this commit" : sha.slice(0, 7);
/** A project with no check command: where a person sets one (Settings → Projects → the project → Checks). */
export const noCheckSetWords = (repo: string): string => `No check is set for ${projectName(repo)}. Set one in Settings → Projects → ${projectName(repo)} → Checks.`;

/** The checklist for a task's current result, as `access` may see it; null when the task isn't visible there. */
export function mergeChecklistOf(store: Store, taskId: string, now: Date, access: AssignmentAccess, root?: string): MergeChecklist | null {
  const assignment = assignmentOf(store, taskId, now, access, root);
  if (assignment === null) return null;
  return checklistFromAssignment(store, taskId, assignment, landedNowOf(store, assignment)?.words ?? null);
}

/** The checklist from an assignment snapshot already read (the task page reads one). `landed`: the task's landing
 * history words when its work is already on the branch (landedNowOf): the answer is then that history, with no rows. */
export function checklistFromAssignment(store: Store, taskId: string, assignment: AssignmentSnapshot, landed: string | null = null,
  /** The project's main as the task's Base line names it (task-base.ts taskBaseOf), when the caller read it already (the
   * task page). Undefined: read here, for a project without pull requests. */
  base?: Pick<TaskBaseView, "main"> | null,
  /** The bounded git read "Up to date with main" uses (display only). */
  read: GitRead = landingReads): MergeChecklist {
  const active = assignment.activeTaskId;
  if (landed !== null) return { taskId, activeTaskId: active, run: assignment.receipt?.runId ?? null, head: assignment.receipt?.head ?? null, answer: "landed", sentence: landed, rows: [] };
  const scope = store.getScope(active);
  const task = store.getTask(active);
  const receipt = assignment.receipt;
  const run = receipt?.runId ?? null;
  const head = receipt?.head ?? null;
  const rows: ChecklistRow[] = [];
  const row = (key: ChecklistKey, mark: ChecklistMark, say: string, act: ChecklistAct | null = null) => rows.push({ key, label: CHECKLIST_LABELS[key], mark, say, act });
  // Complete: its completion is on record (a completion is history: it stays when its checks run again later); Land
  // lands it on its checks and main alone (below). Only a person's own completion (never a lead's token, a coordinator
  // or a machine credential) answers the requirements a person checks and says who accepted it.
  const accepted = assignment.state === "complete" && assignment.completion !== null;
  const acceptedByPerson = accepted && assignment.completion!.person !== undefined;

  // Plan approved: the approval as dispatch reads it.
  if (scope === null) row("plan", "no", "There's no plan yet.");
  else if (approvalOf(scope).approved) row("plan", "yes", scope.approvedBy == null ? "Approved." : scope.approvalBasis === "lead-for-owner" ? `Approved by your lead for ${scope.approvedBy}.` : `Approved by ${scope.approvedBy}.`);
  else row("plan", "no", "The plan waits for your approval.");

  // Build finished: a result is recorded; a failed task retries.
  if (task?.state === "failed") row("build", "no", "The last build failed.", { kind: "retry", taskId: active });
  else if (receipt !== null) row("build", "yes", `Build #${receipt.runId} finished.`);
  else if (assignment.state === "working" || assignment.state === "checking") row("build", "waiting", "Building now.");
  else row("build", "waiting", "Nothing is built yet.");

  // Project checks on this commit: the approved check as the Checks row reads it.
  const check = receipt === null ? null : approvedCheckStateOf(receipt.checks);
  if (receipt === null || check === null) row("checks", "waiting", "Waits for a build.");
  else if (check === "passed") row("checks", "yes", receipt.checks.release != null && receipt.checks.status !== "passed" ? `Covered by release check #${receipt.checks.release.run}.` : `Passed on ${short(head)}.`);
  else if (check === "failed") row("checks", "no", `Failed on ${short(head)}${receipt.checks.exitCode === null ? "" : ` (exit ${receipt.checks.exitCode})`}.`,
    { kind: "fix", run: receipt.runId, note: `The project checks failed on ${short(head)}${receipt.checks.exitCode === null ? "" : ` (exit ${receipt.checks.exitCode})`}. Fix them so they pass.` });
  else if (check === "running") row("checks", "waiting", "Running now.");
  else if (check === "off") row("checks", "waiting", "Checks are off for this project; they run at release.");
  // No check command at all: Run checks could only refuse, so the row says how to set one instead. Not in the way: Land
  // lands work from a project with no check (local-landing.ts), and so does Accept.
  else if (check === "not-run" && assignment.repo !== null && !projectCheckSet(store, assignment.repo)) {
    row("checks", "note", noCheckSetWords(assignment.repo));
  }
  else row("checks", "no", check === "unreadable" ? "The check result couldn't be read." : check === "stale" ? "The check command changed since they ran on this commit." : "No check ran on this commit.", { kind: "run-checks", run: receipt.runId });

  // Requirements: the result's own blockers, as Accept reads them.
  const criteria = assignment.readiness?.blockers.filter(one => one.key === "criteria" || one.key === "high" || one.key === "review-final" || one.key === "review-standing") ?? [];
  if (receipt === null) row("requirements", "waiting", "Waits for a build.");
  else if (acceptedByPerson) { const by = completedByOf(assignment.completion); row("requirements", "yes", by === null ? "Accepted." : `Accepted by ${by}.`); }
  else if (criteria.length > 0) row("requirements", "no", criteria[0]!.message, { kind: "fix", run: receipt.runId, note: criteria.map(one => one.message).join("\n") });
  else if (assignment.readiness?.verdict === "refuted") row("requirements", "no", "The result doesn't match its plan.", { kind: "fix", run: receipt.runId, note: "The result doesn't match its plan. Fix it so it does." });
  else {
    // A requirement only a person can confirm, not yet confirmed (no acceptance of this result): it waits on them.
    const yours = receipt.proofAcceptance !== null ? 0
      : (receipt.proof?.matrix ?? []).filter(one => requirementWordOf(one, receipt.proof?.verdict ?? null) === "You check").length;
    if (yours > 0) row("requirements", "waiting", `You check ${yours} requirement${yours === 1 ? "" : "s"}.`);
    else row("requirements", "yes", "Every requirement is met.");
  }

  // The pull request and its CI, as the task's pull request row reads them.
  const view = run === null ? null : pullRequestViewOf(store, run);
  const publishing = publishingOf(store, assignment.repo);
  let merged = false;
  if (view === null) {
    if (!publishing.on) {
      row("pull-request", "skip", "This project doesn't open pull requests.");
      row("pr-ci", "skip", "No pull request.");
    } else {
      row("pull-request", "waiting", receipt === null ? "Opens once it's built and accepted." : "Opens when you accept it.");
      row("pr-ci", "waiting", "Runs once the pull request opens.");
    }
  } else {
    merged = view.state === "merged";
    if (merged) row("pull-request", "yes", view.prNumber === null ? "Merged." : `#${view.prNumber} merged.`);
    else if (view.state === "opening") row("pull-request", "waiting", "Opening now.");
    else if (view.state === "failed" || view.state === "closed") row("pull-request", "no", view.detail);
    else row("pull-request", "yes", `#${view.prNumber} is open.`);
    const publication = store.publicationForRun(view.runId);
    const follow = publication === null ? null : pullRequestFollowOf(store, publication.id);
    const ship = shipChecksForTask(store, active);
    const exact = publication !== null && follow !== null && follow.readyHead === publication.headSha;
    if (merged) row("pr-ci", "yes", "Merged.");
    else if (view.state === "ready" || (view.state === "waiting" && view.fullCheck !== null)) row("pr-ci", exact ? "yes" : "waiting", exact ? `Passed on ${short(publication!.headSha)}.` : "Passed, on an earlier commit.");
    else if (view.state === "failing") {
      const failing = ship?.checks.filter(one => one.state === "failed").map(one => one.workflow === null ? one.name : `${one.workflow} / ${one.name}`) ?? [];
      const said = `Failed on ${short(publication?.headSha)}${failing.length === 0 ? "" : `: ${failing.slice(0, 3).join(", ")}${failing.length > 3 ? ", …" : ""}`}.`;
      // A revision Toolroll already filed with the failure is the fix under way: no second one from here.
      if (view.revisionTask !== null) row("pr-ci", "no", `${said} Revision ${view.revisionTask} was filed with the failure.`);
      else row("pr-ci", "no", said, receipt === null ? null : { kind: "fix", run: receipt.runId, note: `PR CI failed on ${short(publication?.headSha)}${failing.length === 0 ? "" : ` (${failing.join(", ")})`}. Fix it so it passes.` });
    } else if (view.state === "running") row("pr-ci", "waiting", "Running now.");
    else if (view.state === "opening") row("pr-ci", "waiting", "Runs once the pull request opens.");
    else row("pr-ci", view.state === "failed" || view.state === "closed" ? "skip" : "waiting", view.state === "failed" || view.state === "closed" ? "No open pull request." : "No CI has reported yet.");
  }

  // Up to date with main and conflicts: Toolroll keeps no record of either, except a batch check's conflict. Where to
  // look is GitHub only when this project opens pull requests there. A project without pull requests reads git itself
  // (everyday-9 E3): the commits on main the RESULT doesn't contain (main..its head), since its work lands only on top
  // of main. A result that already contains main's newer commits is up to date, whatever base its review started from
  // (review round 1); the review base itself is unchanged.
  const standing = merged || publishing.on || receipt === null || assignment.repo === null ? null : behindMainOf(store, assignment, base === undefined ? undefined : base?.main ?? null, read);
  if (merged) row("up-to-date", "yes", "Merged.");
  else if (standing == null || standing.main === null || standing.behind === null) row("up-to-date", "unknown", NOT_RECORDED_LOCAL);
  else if (standing.behind === 0) row("up-to-date", "yes", `Up to date with ${standing.main}.`);
  else {
    const missing = `Behind ${standing.main} by ${standing.behind} ${standing.behind === 1 ? "commit" : "commits"}.`;
    // A send back starts the next attempt with main merged in (revision-catch-up.ts); when that merge last conflicted
    // with exactly this main, another would too, so the row says how to bring them together instead.
    if (standing.conflict !== null) row("up-to-date", "no", `${missing} The last merge conflicted${conflictNames(standing.conflict)}. Resolve the conflicts in your repository or file a new task on the current ${standing.main}.`);
    else row("up-to-date", "no", `${missing} Send it back to rebuild with the latest changes from ${standing.main}.`, { kind: "fix", run: receipt!.runId, note: upToDateNote(standing.main) });
  }
  const checkConflicts = publishing.on ? "Check for conflicts on GitHub." : "Check for conflicts in your repository.";
  if (merged) row("conflicts", "yes", "Merged.");
  else if (receipt?.checks.batch?.state === "conflict") row("conflicts", "no", "It conflicted with another result in its batch check.", { kind: "fix", run: receipt.runId, note: "It conflicts with another change. Rebase it on main and resolve the conflict." });
  else row("conflicts", "unknown", checkConflicts);

  // Review comments: the saved notes and pull request review comments not yet sent back.
  const notes = run === null ? [] : store.liveDiffComments(run).filter(one => isRevisionFeedback(one));
  if (run === null) row("comments", "waiting", "Waits for a build.");
  else if (notes.length === 0) row("comments", "yes", "None open.");
  // Accepted work lands without them (local-landing.ts): a saved note is still offered, never in the way.
  else row("comments", accepted ? "note" : "no", `${notes.length} note${notes.length === 1 ? "" : "s"} not sent back yet.`, { kind: "fix", run, note: "" });

  // A release: its own check, as the release card reads it.
  if (scope !== null && deployGateScope(scope)) {
    if (releaseCiHoldOf(store, active) !== null || releaseCiRunningOf(store, active) !== null) row("release", "waiting", "GitHub's checks are still running.");
    else if (receipt !== null && receipt.checks.level === "full" && receipt.checks.status === "passed") row("release", "yes", `The full check passed on ${short(head)}.`);
    else if (receipt !== null && receipt.checks.status === "failed") row("release", "no", "The release check failed.", { kind: "fix", run: receipt.runId, note: "The release check failed. Fix it so it passes." });
    else row("release", "waiting", "The release check hasn't run on this commit yet.");
  } else row("release", "skip", "Not a release.");

  const first = rows.find(one => one.mark === "no");
  const waiting = rows.find(one => one.mark === "waiting");
  // A positive verdict requires every applicable check. Lead with conflicts when both facts are unknown.
  const unknown = rows.filter(one => one.mark === "unknown" && one.key !== "conflicts");
  const conflicts = rows.find(one => one.key === "conflicts" && one.mark === "unknown");
  if (conflicts) unknown.unshift(conflicts);
  const answer: MergeChecklist["answer"] = merged ? "merged" : first ? "no" : waiting || unknown.length > 0 ? "not-yet" : "yes";
  const sentence = merged ? "Already merged."
    : first ? `Not yet: ${first.label.toLowerCase()} — ${first.say}`
    : waiting ? `Not yet: ${waiting.label.toLowerCase()} — ${waiting.say}`
    : unknown.length > 0 ? unknown.map(one => one.say).join(" ")
    : "Yes, as far as Toolroll records.";
  return { taskId, activeTaskId: active, run, head, answer, sentence, rows };
}

/** The branch `repo`'s work lands on: the recorded destination, else the branch the project folder stands on. */
export function landsOn(store: Store, repo: string, read: GitRead = landingReads): string | null {
  const recorded = landingBranchOf(store, repo, null);
  if (recorded !== null) return recorded;
  const standing = standingBranch(repo);
  return standing !== undefined ? standing : read(repo, ["symbolic-ref", "--short", "-q", "HEAD"]) || null;
}
/** A few conflicted names, made safe to show. */
const conflictNames = (files: readonly string[]): string => files.length === 0 ? "" : ` in ${files.slice(0, 3).map(one => shownName(one)).join(", ")}${files.length > 3 ? ", …" : ""}`;

/** Where a result stands against its project's main (resultBehindMain), and the files the family's last catch-up
 * conflicted in when that was against main's commit now (revision-catch-up.ts catchUpConflictOf). Display only. */
export function behindMainOf(store: Store, assignment: AssignmentSnapshot, main: string | null | undefined, read: GitRead = landingReads): { main: string | null; behind: number | null; conflict: string[] | null } | null {
  const receipt = assignment.receipt;
  if (receipt === null || assignment.repo === null) return null;
  // Against the branch work lands on and a send back merges in (local-landing.ts landingBranchOf): the recorded
  // destination, else the branch the project folder stands on.
  const checkedOut = main === undefined ? read(assignment.repo, ["symbolic-ref", "--short", "-q", "HEAD"]) || null : main;
  const standing = resultBehindMain(assignment.repo, receipt.head, landingBranchOf(store, assignment.repo, checkedOut), read);
  if (standing.main === null || standing.behind === null || standing.behind === 0) return { ...standing, conflict: null };
  const tip = read(assignment.repo, ["rev-parse", "--verify", "-q", `refs/heads/${standing.main}^{commit}`]);
  return { ...standing, conflict: tip === null ? null : catchUpConflictOf(store, receipt.taskId, tip) };
}

/** How many commits on the project's main the result's head doesn't contain (`rev-list --count <head>..main`), and which
 * branch main is (`main` from the caller, else the project's checked-out branch). Null counts when git can't say.
 * Display only: it decides nothing. */
function resultBehindMain(repo: string, head: string | null, main: string | null | undefined, read: GitRead): { main: string | null; behind: number | null } {
  const branch = main === undefined ? read(repo, ["symbolic-ref", "--short", "-q", "HEAD"]) || null : main;
  if (branch === null || head === null || !/^[0-9a-f]{40}$/.test(head)) return { main: branch, behind: null };
  const counted = read(repo, ["rev-list", "--count", `${head}..refs/heads/${branch}`]);
  return { main: branch, behind: counted !== null && /^\d+$/.test(counted) ? Number(counted) : null };
}

/** The checklist as plain lines (the CLI, the lead, the TUI): the answer, then one line per row that applies. */
export function checklistLines(list: MergeChecklist): string[] {
  if (list.answer === "landed") return [list.sentence];
  const MARK: Readonly<Record<ChecklistMark, string>> = { yes: "✓", no: "✗", waiting: "…", unknown: "?", note: "–", skip: "–" };
  return [`Can I merge ${list.activeTaskId}? ${list.sentence}`,
    // A blocker's act is a button on the task's page; in plain text it says where to find it, never a fake button.
    ...list.rows.filter(one => one.mark !== "skip").map(one => `  ${MARK[one.mark]} ${one.label}: ${one.say}${one.act === null ? "" : ` Next: ${CHECKLIST_ACT_LABELS[one.act.kind]}, on the task's page.`}`)];
}
