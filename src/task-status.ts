/** One answer per task, then the details (docs/design/task-status.md). Every
 * surface — the Tasks list, the task page, the build page, Crew, the Chat
 * result, the Telegram/Slack/Discord/Teams cards and `toolroll status` — reads
 * its headline, sentence, tone and detail rows from `taskStatusOf`, so the
 * words cannot drift apart again. Pure: it reads facts the existing
 * projections already recorded and never changes a check, approval or
 * completion.
 *
 * Severity: red belongs to the Failed headline alone. A detail problem that
 * doesn't undo the outcome (a pull request that couldn't open, shortened
 * output) is an ink note on its own row with one action; the exact
 * technical reason stays one tap away in `why`. */
import { VOCABULARY } from "./design/vocabulary.js";
import { DEFAULT_LEAD_NAME } from "./lead-identity.js";
import { html, type Html } from "./html.js";
import type { AssignmentSnapshot } from "./assignment.js";
import { FAILED_CHECK } from "./result-acts.js";
import { CODE_READING, NEEDS, needSentence, reviewSentence, waitSentence, type NeedAction, type NeedContext, type NeedKey, type ResultHoldUp, type WaitKey } from "./needs-you.js";
export type { WaitKey } from "./needs-you.js";

/** A cancelled task with a successor reads "Replaced by <id>" everywhere, never "Cancelled". */
/** What a reader sees when the replacement is in a project they cannot open. */
export const HIDDEN_TASK = "a task in another project";
export const replacedWords = (successor: string): string => `Replaced by ${successor}`;
const REPLACED = /^Replaced by \S+/;
/** Waiting: a reason no person can act on, worded as what it waits for (needs-you.ts). */
export const HEADLINES = Object.freeze(Object.values(VOCABULARY.status)
  .filter(status => status.word !== VOCABULARY.status.notInstalled.word).map(status => status.word));
export type Headline = (typeof HEADLINES)[number];
export type HeadlineTone = "neutral" | "live" | "attention" | "ready" | "success" | "danger";
export const HEADLINE_TONE: Readonly<Record<Headline, HeadlineTone>> = {
  Queued: "neutral", Planning: "live", "Needs you": "attention", Waiting: "neutral", Building: "live", Checking: "live", Reviewing: "live",
  "Ready": "ready", Complete: "success", Failed: "danger", Stopped: "neutral",
};

/** The project's own checks and the pull request's CI are two different things, never one word (Checks beside CI). */
const CHECKS_LABEL = "Project checks";
const PR_CI_LABEL = "PR CI";
/** The one verb for opening a saved result, on every surface. */
export const OPEN_RESULT = VOCABULARY.verbs.openResult;
/** A machine-run check under way (a prepared candidate: no agent runs), on every surface that has no richer words. */
export const MACHINE_CHECK_RUNNING = "Running the check on the prepared version.";

type DetailKey = "checks" | "pull-request" | "requirements" | "evidence";
/** The row's small icon: the only coloured part of a detail. `failed` is red
 * and only ever appears under the Failed headline; `note` is ink, with a caution mark. */
export type DetailMark = "ok" | "running" | "none" | "note" | "failed";
export type StatusAction = { label: string; href: string | null };
export type StatusDetail = { key: DetailKey; label: string; text: string; mark: DetailMark; href: string | null; action: StatusAction | null; why: string | null };
/** `need`: what a Needs you asks for and the one action that resolves it; null under every other headline. */
export type TaskStatus = { headline: Headline; tone: HeadlineTone; sentence: string; details: StatusDetail[]; primaryAction: StatusAction | null; why: string[];
  need?: { key: NeedKey; action: NeedAction } | null;
  /** The approved check as the Checks row shows it (`approvedCheckStateOf`): the road reads this, never the row's words. */
  check?: ApprovedCheckState | null };

export type TaskStage = "queued" | "planning" | "needs-you" | "waiting" | "building" | "checking" | "reviewing" | "finished" | "complete" | "failed" | "stopped";
export type ChecksFact = {
  status: "passed" | "failed" | "running" | "not-run" | "unavailable"; exitCode: number | null; head: string | null;
  /** The check level that ran (check-levels.ts). Off never reads Ready; a quick pass says so. */
  level?: "quick" | "full" | "off" | null;
  /** A follow-up check (Run checks) waiting or running on this commit. */
  running?: "quick" | "full" | null;
  /** A batch check (batch-checks.ts): waiting for its batch, or how it was checked. */
  batch?: ChecksBatch | null;
  /** Off: the passing full release check whose commit contains this one (release-coverage.ts), read at read time. */
  release?: { run: number; head: string } | null;
  /** Why it can't be read, when that is the project's check command approved again since it ran. */
  cause?: "command-changed" | null;
};
/** What checks Off leaves for a release: `pending` until a passing full release check contains the commit, then
 * `covered`. `running`: a check is waiting for its batch or running on this commit. */
export type ReleaseState = "pending" | "covered" | "running";
export const CHECKED_AT_RELEASE = "Checks deferred to release";
function releaseStateOf(checks: Pick<ChecksFact, "status" | "level" | "release"> | null | undefined): ReleaseState | undefined {
  if (checks?.level !== "off" || checks.status === "passed" || checks.status === "failed") return undefined;
  return checks.release != null ? "covered" : "pending";
}
/** How the project check stands for requirements that rest on it, read now: `covered` once a check passed on this
 * commit (its own, a follow-up, or a release check containing it), `pending` while checks Off wait for a release. */
export function checkBackingOf(checks: Pick<ChecksFact, "status" | "level" | "release" | "running" | "batch"> | null | undefined): ReleaseState | undefined {
  return checks?.status === "passed" ? "covered" : checksUnderway(checks) ? "running" : releaseStateOf(checks);
}
/**
 * Did the approved check pass for this result? The ONE answer the status headline and sentence, the Project checks
 * row, the road's Checks step and the result page all read, so none of them can say "passed" while another says the
 * check couldn't be read. Two records speak to it: the machine verdict sealed when the build finished, and the saved
 * check receipt read now (with any follow-up check on the same commit). Fail closed: the check passed only when the
 * receipt read now says so. A verdict that recorded a pass whose receipt is missing, says nothing ran, or can't be
 * read is unreadable; a verdict that recorded a failure stays failed unless a later check on the same commit passed.
 * `checks` undefined or null: nothing was read. Returns the check as every surface shows it (null: nothing to show).
 */
export function approvedCheckOf(verdict: string | null | undefined, reasons: readonly string[], checks: ChecksFact | null | undefined): ChecksFact | null {
  let failedExit: number | null = null;
  for (const reason of reasons) { const found = FAILED_CHECK.exec(reason); if (found !== null) { failedExit = Number(found[1]); break; } }
  const recordedFail = verdict === "refuted" && failedExit !== null;
  const recordedPass = verdict === "verified";
  const read = checks ?? null;
  if (read === null) {
    if (recordedFail) return { status: "failed", exitCode: failedExit, head: null };
    return recordedPass ? { status: "unavailable", exitCode: null, head: null } : null;
  }
  if (read.status === "passed" || read.status === "failed" || read.status === "running") return read;
  // Checks Off covered by a passing release check read as passed (the row says on which commit); nothing to correct.
  if (read.level === "off" && read.release != null && !recordedFail) return read;
  if (recordedFail) return { ...read, status: "failed", exitCode: failedExit };
  // The verdict says the check passed, the receipt read now can't show it: the two disagree, so it doesn't count.
  if (recordedPass) return { ...read, status: "unavailable", exitCode: null };
  return read;
}

/** How the approved check reads, in one word every surface shares (from `approvedCheckOf`'s answer): `running` while a
 * check is underway on the commit, else what it recorded. `stale`: its saved files are intact but the project's check
 * command was approved again since it ran — out of date, never a failure. `unreadable`: it couldn't be read or the
 * records disagree. Neither counts as passed. */
export type ApprovedCheckState = "passed" | "failed" | "running" | "not-run" | "off" | "stale" | "unreadable";
export function approvedCheckStateOf(checks: Pick<ChecksFact, "status" | "level" | "release" | "running" | "batch" | "cause"> | null | undefined): ApprovedCheckState | null {
  if (checks == null) return null;
  // A failure stands while a new check runs: only its result can change the answer. A check that couldn't be read (a
  // result waiting for its batch check has none yet) reads running while one is underway, and never passed.
  if (checks.status === "failed") return "failed";
  if (checksUnderway(checks) || checks.status === "running") return "running";
  if (checks.status === "unavailable") return checks.cause === "command-changed" ? "stale" : "unreadable";
  if (checks.status === "passed") return "passed";
  if (checks.level === "off") return checks.release != null ? "passed" : "off";
  return "not-run";
}

/** The Project checks row for a check whose command was approved again since it ran (one whole sentence). */
const CHECKS_STALE_ROW = "Out of date: the check command changed since they ran";
/** The road's Checks step for a check whose command was approved again since it ran: out of date, never a failure. */
export const CHECKS_OUT_OF_DATE = "Checks out of date";
/** A saved check that can't be read, in the words every surface uses. */
export const CHECK_UNREADABLE = "The check result couldn't be read.";
const CHECK_UNREADABLE_ASK = `${CHECK_UNREADABLE} Run checks on it, or open the result to see why.`;
/** A saved check whose files are intact but whose command was approved again since it ran. */
export const CHECK_COMMAND_CHANGED = "The check command changed since this check; run checks again.";
const unreadableAsk = (checks: Pick<ChecksFact, "cause"> | null | undefined): string => checks?.cause === "command-changed" ? CHECK_COMMAND_CHANGED : CHECK_UNREADABLE_ASK;

/** What stands between a finished result and Complete (`completionBlockersOf`): each with the exact next step. */
export type CompletionBlocker = { key: "check-failed" | "check-missing" | "criteria" | "high" | "review-final" | "review-standing"; message: string };

/** Minimal shape of `CandidateReviewStanding` consumed by the shared standing gate (`reviewStandingBlockers`). */
export type ReviewStandingInput = {
  reviewState: "none" | "pending" | "reviewed" | "not-reviewed";
  primary: { state: "pending" | "reviewed" | "not-reviewed" } | null;
  final: { state: "pending" | "reviewed" | "not-reviewed"; reason?: string | null } | null;
  sentBackAs: string | null;
  unresolvedBlockers: readonly unknown[];
  finalPassBlocker: "pending" | "not-reviewed" | "blocked" | null;
  primaryRetriesExhausted?: boolean;
  finalRetriesExhausted?: boolean;
  mismatchReason: string | null;
  unreadable: boolean;
  unconfirmed?: string | null;
  passed: boolean;
};

function reviewMismatchMessage(reason: string): string {
  switch (reason) {
    case "reviewed-head-mismatch":
    case "final-head-mismatch":
      return "The automatic review checked a different commit than this result. Re-review this candidate before accepting it.";
    case "reviewed-scope-mismatch":
    case "final-scope-mismatch":
      return "The automatic review checked a different approved scope than this result. Re-review this candidate before accepting it.";
    default:
      return "This result's review standing does not match its current commit and scope. Reload or re-review before accepting it.";
  }
}

/**
 * One shared standing gate for manual completion, automatic finish, Work readiness, and deployment:
 * enforces unresolved blockers, unreadable findings, sent-back builds, candidate head/scope mismatches, and
 * primary/final pass states while preserving review-disabled policy when `requireReview` is false.
 */
export function reviewStandingBlockers(
  standing: ReviewStandingInput,
  options: { requireReview?: boolean; report?: boolean } = {},
): CompletionBlocker[] {
  const blockers: CompletionBlocker[] = [];
  const hasPass = standing.primary !== null || standing.final !== null;
  const requireReview = options.requireReview === true;
  const report = options.report === true;

  if (standing.unreadable) {
    blockers.push({
      key: "review-standing",
      message: "Saved review findings could not be read. Re-review this result before accepting it.",
    });
  }

  if (standing.sentBackAs !== null) {
    blockers.push({
      key: "review-standing",
      message: `This build was sent back for revision (${standing.sentBackAs}). Review the revision instead.`,
    });
  }

  if (standing.mismatchReason !== null) {
    const runDrift = standing.mismatchReason === "run-missing"
      || standing.mismatchReason === "run-head-mismatch"
      || standing.mismatchReason === "run-scope-mismatch";
    if (hasPass || requireReview || (!report && runDrift)) {
      blockers.push({
        key: "review-standing",
        message: reviewMismatchMessage(standing.mismatchReason),
      });
    }
  }

  if (standing.primary?.state === "pending" || (standing.reviewState === "pending" && standing.finalPassBlocker !== "pending")) {
    blockers.push({
      key: "review-standing",
      message: "The automatic review is still running. Wait for it to finish before accepting.",
    });
  } else if (requireReview && (standing.primary === null || standing.primary.state !== "reviewed")) {
    blockers.push({
      key: "review-standing",
      message: "Only a result whose automatic review finished with no HIGH finding finishes automatically.",
    });
  }

  // Only where a finished review is what lets the result through without a person (automatic finish).
  if (requireReview && standing.unconfirmed != null) blockers.push({ key: "review-standing", message: `${standing.unconfirmed} Check that yourself, then accept it.` });

  const highCount = standing.unreadable
    ? Math.max(0, standing.unresolvedBlockers.length - 1)
    : standing.unresolvedBlockers.length;
  if (highCount > 0) {
    blockers.push({
      key: "high",
      message: `The automatic review found ${highCount === 1 ? "a high-severity problem" : `${highCount} high-severity problems`}. Send it back before accepting it.`,
    });
  }

  if (standing.finalPassBlocker === "pending") {
    blockers.push({
      key: "review-final",
      message: "The required final review pass is still running. Wait for it to finish before accepting.",
    });
  } else if (standing.finalPassBlocker === "blocked") {
    const detail = standing.final?.reason?.trim();
    blockers.push({
      key: "review-final",
      message: detail && detail.length > 0
        ? detail
        : "Final review blocked: no independent second review model is configured. Configure a different review model with `toolroll config set review --tier strong --provider <provider> --model <model>` or in Settings → Models, then retry the final review.",
    });
  } else if (standing.finalPassBlocker === "not-reviewed") {
    blockers.push({
      key: "review-final",
      message: standing.finalRetriesExhausted === true
        ? "The required final review pass did not finish after retrying. Send it back to rebuild before accepting."
        : "The required final review pass did not finish. Retry the final review before accepting.",
    });
  }

  if (blockers.length === 0 && !standing.passed && (requireReview || hasPass || standing.reviewState !== "none")) {
    blockers.push({
      key: "review-standing",
      message: standing.primaryRetriesExhausted === true
        ? "The automatic review did not finish after retrying. Send it back to rebuild before accepting."
        : "This result's review standing did not pass. Review it again before accepting.",
    });
  }

  return blockers;
}
/** `waiting`: the result waits to be checked with others. Otherwise how its check ran: `together` on the
 * temporary batch commit `tested` with `peers`; `split` (its batch failed), `conflict` or `alone` on its own commit. */
export type ChecksBatch = { state: "waiting" | "together" | "split" | "conflict" | "alone"; tested: string | null; peers: string[] };

/** "T2", "T2 and T3", "T2, T3 and 2 more": short enough for one line. The full list is on the result. */
function peerWords(peers: readonly string[], shown = 2): string {
  if (peers.length <= shown) return peers.length <= 1 ? peers.join("") : `${peers.slice(0, -1).join(", ")} and ${peers.at(-1)}`;
  return `${peers.slice(0, shown).join(", ")} and ${peers.length - shown} more`;
}
/** "Checked together with T2 on 1a2b3c4": every surface says a shared check the same way, naming the commit it tested. */
function checkedTogetherWords(batch: ChecksBatch): string | null {
  const sha = short(batch.tested);
  return batch.state === "together" && batch.peers.length > 0 && sha !== null ? `Checked together with ${peerWords(batch.peers)} on ${sha}` : null;
}
const BATCH_WHY: Partial<Record<ChecksBatch["state"], string>> = {
  split: "Its batch check failed, so it was checked on its own.",
  conflict: "It conflicted with another result when merged for a batch check, so it was checked on its own.",
};
export type PullRequestFact = {
  state: "none" | "opening" | "open" | "merged" | "closed" | "failed";
  number: number | null; url: string | null; ci: "running" | "passing" | "failing" | null; error: string | null;
  /** GitHub's compare page for the pushed branch: where a person opens it by hand. */
  compareUrl?: string | null;
  /** Who merged it and its merge commit, shown on request. */
  note?: string | null;
};
export type TaskStatusFacts = {
  stage: TaskStage;
  /** Needs you: what a person is asked for (needs-you.ts). The sentence names it. */
  need?: NeedKey;
  /** Waiting: what the work waits for when no person can act. */
  wait?: WaitKey;
  /** The build or agent a need's sentence names. */
  needContext?: NeedContext;
  /** The recorded reason in plain words, when the stage has one. */
  reason?: string | null;
  /** A research report rather than a code change. */
  report?: boolean;
  /** The machine runs this task's check on a prepared candidate; no agent runs (machine-check.ts). Building then says
   * the check is running, never "an agent". */
  machine?: boolean;
  checks?: ChecksFact | null;
  pullRequest?: PullRequestFact | null;
  /** `unverified`: the report is refuted, so no requirement counts as met however it was marked. `missed`: the ones it
   * failed or left unanswered. `atRelease`: checks Off, waiting for a release check. `unshown`: a required screenshot
   * is missing. `ask`: what a person is asked to look at first (a requirement they check, or a missing screenshot). */
  requirements?: { met: number; total: number; yours: number; missed?: number; unverified?: boolean; atRelease?: number; unshown?: number; ask?: string | null } | null;
  /** A person accepted this result's proof: their own check and a recorded exception need nothing more. */
  accepted?: boolean;
  /** What refuses Complete (`completionBlockersOf`); the first one is the sentence when it holds the result back. */
  blockers?: readonly CompletionBlocker[];
  evidence?: { shortened: number; missing: number; damaged: number } | null;
  completedBy?: string | null;
  /** Completed by a person themselves (assignment completion `person`): their yes answers the requirements they check. */
  personCompleted?: true;
  /** Marked complete by Toolroll because its work landed: why, in a few words ("its pull request merged"). */
  landed?: string | null;
  /** Finished by Toolroll on its own in Fast mode (auto-finish.ts): a green result nobody needed to look at. */
  automatic?: true;
  action?: StatusAction | null;
  /** Where a row's one action leads: the result (and its Checks tab), the task's pull request, Run checks. */
  links?: { result?: string | null; checks?: string | null; pullRequest?: string | null; runChecks?: string | null };
  /** Exact technical reasons, shown only on request. */
  why?: readonly string[];
  /** The person's lead took this on (lead-voice.ts): "on-it" reads "<name> is on it" and needs nobody; "lapsed"
   * (two hours without a lead act) is back with the person, and says so. */
  lead?: "on-it" | "lapsed" | null;
  /** What the person calls their lead (Settings → Lead); "Lead" when unnamed. */
  leadName?: string;
};

const short = (sha: string | null): string | null => sha !== null && /^[a-f0-9]{7,40}$/.test(sha) ? sha.slice(0, 7) : null;

/** A check waiting for its batch or running on this commit: the result reads Ready meanwhile, not Needs you. */
const checksUnderway = (checks: Pick<ChecksFact, "running" | "batch"> | null | undefined): boolean => checks?.batch?.state === "waiting" || checks?.running != null;
/** A finished result a person still has to act on before it can be complete: an unresolved HIGH finding or unmet
 * requirement, a missing check, or a requirement only they can confirm. Failed checks read Failed instead. */
function resultAsk(facts: Pick<TaskStatusFacts, "report" | "checks" | "requirements" | "accepted" | "blockers">): string | null {
  if (facts.report || facts.checks?.status === "failed") return null;
  const blocker = facts.blockers?.find(one => one.key !== "check-failed" && !(one.key === "check-missing" && checksUnderway(facts.checks)));
  if (blocker !== undefined) return blocker.message;
  const req = facts.requirements;
  if (req != null && facts.accepted !== true && req.unverified !== true && (req.yours > 0 || (req.unshown ?? 0) > 0) && req.ask != null) return req.ask;
  // A check that can't be read, or is out of date, is never a pass: a person runs it again or looks at why, unless they
  // already accepted.
  const check = approvedCheckStateOf(facts.checks);
  if (facts.accepted !== true && (check === "unreadable" || check === "stale")) return unreadableAsk(facts.checks);
  return null;
}

export function headlineOf(facts: Pick<TaskStatusFacts, "stage" | "checks" | "report" | "requirements" | "accepted" | "blockers">): Headline {
  switch (facts.stage) {
    case "queued": return "Queued";
    case "planning": return "Planning";
    case "needs-you": return "Needs you";
    case "waiting": return "Waiting";
    case "building": return "Building";
    case "checking": return VOCABULARY.status.checking.word;
    case "reviewing": return VOCABULARY.status.reviewing.word;
    case "finished":
      if (facts.report) return "Ready";
      if (facts.checks?.status === "failed") return "Failed";
      // A requirement a person checks, a missing screenshot, an unmet requirement or a HIGH finding: Needs you, with the ask.
      if (resultAsk(facts) !== null) return "Needs you";
      // Off: ready like any build; the sentence and the Checks row say it is checked at release.
      return "Ready";
    case "complete": return "Complete";
    case "failed": return "Failed";
    case "stopped": return "Stopped";
  }
}

function passedCheckLine(checks: ChecksFact): string {
  const peers = checks.batch?.state === "together" ? checks.batch.peers.length : 0;
  if (peers > 0) return `Checks passed together with ${peers === 1 ? "1 other result" : `${peers} other results`}`;
  const sha = short(checks.head);
  return `${checks.level === "quick" ? "Quick checks" : "Checks"} passed${sha === null ? "" : ` on ${sha}`}`;
}

/** Work's compact review line. The task keeps its full sentence and lifecycle headline. */
export function reviewOutcomeOf(facts: Pick<TaskStatusFacts, "checks" | "requirements" | "blockers" | "report" | "accepted"> & {
  mismatch?: boolean; holdUp?: Partial<ResultHoldUp> | null;
}) {
  const outcome = (word: string, tone: "" | "failed" | "live" = "", detail: string | null = null) => ({ word, tone, detail });
  const { checks, requirements, holdUp } = facts;
  const state = approvedCheckStateOf(checks);
  if (state === "failed") return outcome(checks?.level === "quick" ? "Quick checks failed" : "Checks failed", "failed");
  if (facts.mismatch) return outcome("Mismatch");
  if (holdUp) {
    if (holdUp.hold != null) return outcome("On hold");
    if (holdUp.planChanged) return outcome("Plan changed");
    if (holdUp.unapproved) return outcome("Plan not approved");
    if (holdUp.question) return outcome("Question open");
    if (holdUp.running) return outcome("Building", "live");
    if (holdUp.unfinished) return outcome("Unfinished attempt");
    if (holdUp.noCommit) return outcome(facts.report ? "Report incomplete" : "No saved commit");
    return outcome(facts.report ? "Review report" : "Review needed");
  }
  if (!facts.report && state === "unreadable") return outcome("Checks unavailable");
  if (state === "stale") return outcome(CHECKS_OUT_OF_DATE);
  if (requirements?.unverified) return outcome("Requirements unverified");
  const missed = requirements?.missed ?? 0;
  if (missed > 0) return outcome(`${missed} requirement${missed === 1 ? "" : "s"} unmet`);
  if (requirements?.yours && !facts.accepted) return {
    ...outcome(`${requirements.yours} requirement${requirements.yours === 1 ? "" : "s"} to check`), manual: true,
  };
  if (facts.blockers?.some(one => one.key === "high")) return outcome("High-severity finding");
  if (state === "running") return checks?.batch?.state === "waiting" ? outcome("Checks queued") : outcome("Checking", "live");
  if (facts.blockers?.some(one => one.key !== "check-missing")) return outcome("Review needed");
  if (facts.report) return outcome("Report ready");
  if (checks == null) return outcome("Checks unavailable");
  if (state === "off") return outcome(CHECKED_AT_RELEASE);
  if (state !== "passed") return outcome("Checks not run");
  return outcome("Ready", "", releaseStateOf(checks) === "covered"
    ? `Release checks passed on ${short(checks.release!.head) ?? "its release"}` : passedCheckLine(checks));
}

function sentenceOf(headline: Headline, facts: TaskStatusFacts): string {
  const reason = facts.reason?.trim() || null;
  const sha = short(facts.checks?.head ?? null);
  switch (headline) {
    case "Queued": return reason ?? "Waiting its turn to start.";
    case "Planning": return reason ?? "The lead is writing the plan.";
    // One plain sentence per need (needs-you.ts); a recorded reason only where the need keeps one.
    case "Needs you": return facts.stage === "finished" ? resultAsk(facts) ?? needSentence("review-result", reason, facts.needContext) : needSentence(facts.need ?? "other", reason, facts.needContext);
    case "Waiting": return waitSentence(facts.wait, reason, facts.needContext);
    case "Checking": return facts.machine === true ? MACHINE_CHECK_RUNNING : "Project checks are running.";
    case "Reviewing": return reviewSentence(facts.needContext?.reviewer);
    case "Building": return facts.machine === true ? MACHINE_CHECK_RUNNING : reason ?? "An agent is working on it.";
    case "Ready":
      if (facts.report) return "The report is ready to read. Read it, then accept it.";
      if (releaseStateOf(facts.checks) === "covered") return `Release checks passed on ${short(facts.checks!.release!.head) ?? "its release"}. Review the change, then accept it.`;
      if (facts.checks?.level === "off" && facts.checks.status !== "passed") return "Checks deferred to release. Review the change, then accept it.";
      if (facts.checks?.status === "passed") return `${passedCheckLine(facts.checks)}. Review the change, then accept it.`;
      if (facts.checks?.batch?.state === "waiting") return "Its full check runs with other results within 10 minutes. Review the change, then accept it.";
      if (facts.checks?.status === "unavailable") return `${facts.checks.cause === "command-changed" ? CHECK_COMMAND_CHANGED : CHECK_UNREADABLE} Review the change, then accept it.`;
      // Never claim a check that isn't known to have passed.
      if (facts.checks == null) return "Review the change, then accept it.";
      return "Built without a passing project check. Review the change, then accept it.";
    case "Complete": {
      // Landed work says why once; its merged pull request is that reason, not a second sentence.
      if (facts.landed) return `Accepted automatically: ${facts.landed}.`;
      const pr = facts.pullRequest;
      // A completion is history (everyday-9 C1): checks that failed when they ran again later are a separate fact, said once.
      const again = facts.checks?.status === "failed" ? " Its checks failed when they ran again." : "";
      const merged = pr?.state === "merged" ? ` ${pr.number === null ? "Its pull request" : `Pull request #${pr.number}`} merged.` : "";
      // Finished on its own in Fast mode (auto-finish.ts): said once, with the pull request if it merged. Its checks passed
      // only while no later run failed; a later failure is said instead, never hidden behind the earlier pass.
      if (facts.automatic === true && facts.completedBy == null) return `Finished automatically.${merged || (again === "" ? " Its checks passed." : "")}${again}`;
      const by = facts.completedBy ? `Accepted by ${facts.completedBy}.` : "Accepted.";
      return `${by}${merged}${again}`;
    }
    case "Failed":
      if (facts.checks?.status === "failed") return `${facts.checks.level === "quick" ? "Quick checks" : "Checks"} failed${sha === null ? "" : ` on ${sha}`}. See what broke, then retry or send it back.`;
      return reason ?? "The last attempt stopped before it finished. Review it, then retry.";
    case "Stopped": return reason ?? "Stopped by a person. The work so far is kept.";
  }
}

/** A detail problem: red only under Failed, otherwise an ink note. */
const problem = (headline: Headline): DetailMark => headline === "Failed" ? "failed" : "note";

function detailsOf(headline: Headline, facts: TaskStatusFacts): StatusDetail[] {
  const rows: StatusDetail[] = [];
  const row = (key: DetailKey, label: string, text: string, mark: DetailMark, extra: Partial<Pick<StatusDetail, "href" | "action" | "why">> = {}) =>
    rows.push({ key, label, text, mark, href: extra.href ?? null, action: extra.action ?? null, why: extra.why ?? null });
  const checks = facts.checks;
  if (checks != null && !facts.report) {
    const sha = short(checks.head);
    const checksHref = facts.links?.checks ?? facts.links?.result ?? null;
    const runChecks = facts.links?.runChecks === undefined ? null : { label: "Run checks", href: facts.links.runChecks };
    const quick = checks.level === "quick";
    const batch = checks.batch ?? null;
    const together = batch === null ? null : checkedTogetherWords(batch);
    const batchWhy = batch === null ? null : BATCH_WHY[batch.state] ?? null;
    // A failure or an unreadable check keeps its words while a new check runs, so the row never reads better than the answer.
    const again = checksUnderway(checks) && checks.status === "failed" ? " · running again" : "";
    if (again !== "") row("checks", CHECKS_LABEL, `${quick ? "Quick checks failed" : "Failed"}${checks.exitCode === null ? "" : ` (exit ${checks.exitCode})`}${again}`, problem(headline),
      headline === "Failed" ? { href: checksHref } : { action: { label: "See what failed", href: checksHref } });
    else if (batch?.state === "waiting") row("checks", CHECKS_LABEL, "Waiting to check with other results", "running", { href: checksHref });
    else if (checks.running != null) row("checks", CHECKS_LABEL, `${checks.running === "quick" ? "Quick" : "Full"} checks running`, "running", { href: checksHref });
    else if (checks.status === "passed" && together !== null) row("checks", CHECKS_LABEL, together, "ok", { href: checksHref });
    else if (checks.status === "passed" && batchWhy !== null) row("checks", CHECKS_LABEL, `Passed on its own${sha === null ? "" : ` on ${sha}`}`, "ok", { href: checksHref, why: batchWhy });
    else if (checks.status === "failed" && batchWhy !== null) row("checks", CHECKS_LABEL, `Failed on its own${checks.exitCode === null ? "" : ` (exit ${checks.exitCode})`}`, problem(headline),
      headline === "Failed" ? { href: checksHref, why: batchWhy } : { action: { label: "See what failed", href: checksHref }, why: batchWhy });
    else if (checks.status === "passed") row("checks", CHECKS_LABEL, `${quick ? "Quick checks passed" : "Passed"}${sha === null ? "" : ` on ${sha}`}`, "ok",
      quick && runChecks !== null && headline !== "Complete" ? { href: checksHref, action: { label: "Run full checks", href: runChecks.href } } : { href: checksHref });
    // Under any other headline (a Complete task whose checks ran again and failed): what failed is the row's own link,
    // and Run checks stays its act, so it can run again from the top (everyday-9 E3).
    else if (checks.status === "failed") row("checks", CHECKS_LABEL, `${quick ? "Quick checks failed" : "Failed"}${checks.exitCode === null ? "" : ` (exit ${checks.exitCode})`}`, problem(headline),
      headline === "Failed" ? { href: checksHref } : runChecks !== null ? { href: checksHref, action: runChecks } : { action: { label: "See what failed", href: checksHref } });
    else if (checks.status === "running") row("checks", CHECKS_LABEL, "Running", "running");
    else if (checks.level === "off" && checks.release != null) row("checks", CHECKS_LABEL, `Release checks passed on ${short(checks.release.head) ?? `build #${checks.release.run}`}`, "ok", { href: checksHref });
    else if (checks.level === "off") row("checks", CHECKS_LABEL, CHECKED_AT_RELEASE, "none", runChecks === null ? {} : { action: runChecks });
    else if (checks.status === "not-run") row("checks", CHECKS_LABEL, "Didn't run", "none", runChecks === null ? {} : { action: runChecks });
    // A saved check that can't be read is run again where that is possible.
    else if (checks.cause === "command-changed") row("checks", CHECKS_LABEL, CHECKS_STALE_ROW, "note", { action: runChecks ?? { label: OPEN_RESULT, href: facts.links?.result ?? null }, why: CHECK_COMMAND_CHANGED });
    else row("checks", CHECKS_LABEL, "Couldn't be read", "note", { action: runChecks ?? { label: OPEN_RESULT, href: facts.links?.result ?? null } });
  }
  const pr = facts.pullRequest;
  if (pr != null) {
    const name = pr.number === null ? "Pull request" : `#${pr.number}`;
    const github = pr.url !== null && pr.url.startsWith("https://github.com/") ? pr.url : null;
    if (pr.state === "none") row("pull-request", "Pull request", "None", "none");
    else if (pr.state === "opening") row("pull-request", "Pull request", "Opening…", "running", { why: pr.error });
    else if (pr.state === "merged") row("pull-request", "Pull request", `${name} merged`, "ok", { href: github, why: pr.note ?? null });
    else if (pr.state === "closed") row("pull-request", "Pull request", `${name} closed without merging`, "none", { href: github });
    else if (pr.state === "failed") row("pull-request", "Pull request", "Couldn't open", "note",
      { action: pr.compareUrl ? { label: "Open it on GitHub", href: pr.compareUrl } : { label: "See why", href: facts.links?.pullRequest ?? null }, why: pr.error === null ? "Publishing gave up. The commit is safe locally." : `${pr.error} The commit is safe locally.` });
    else if (pr.ci === "running") row("pull-request", "Pull request", `${name} open · ${PR_CI_LABEL} running`, "running", { href: github });
    else if (pr.ci === "passing") row("pull-request", "Pull request", `${name} open · ${PR_CI_LABEL} passed`, "ok", { href: github });
    else if (pr.ci === "failing") row("pull-request", "Pull request", `${name} open · ${PR_CI_LABEL} failing`, "note", { action: { label: "Open it on GitHub", href: github } });
    else row("pull-request", "Pull request", `${name} open`, "none", { href: github });
  }
  const req = facts.requirements;
  // A failed result names how many it missed, refuted or not: that is what failed.
  if (req != null && req.total > 0 && headline === "Failed" && (req.missed ?? 0) > 0) row("requirements", "Requirements", `${req.missed} missed`, "failed");
  else if (req != null && req.total > 0 && req.unverified === true) row("requirements", "Requirements", "Unverified", "none");
  else if (req != null && req.total > 0) {
    const atRelease = req.atRelease ?? 0;
    // Complete by a person: their completion answered every requirement a person checks; none still waits on "You check".
    // Work a machine or the lead completed keeps them open.
    const yours = headline === "Complete" && facts.personCompleted === true ? 0 : req.yours, met = req.met + req.yours - yours;
    const unmet = req.total - met - yours - atRelease;
    const text = `${met} of ${req.total} met${atRelease > 0 ? ` · ${atRelease} at release` : ""}${yours > 0 ? ` · You check ${yours}` : ""}`;
    row("requirements", "Requirements", text, unmet > 0 ? problem(headline) : met === req.total ? "ok" : "none",
      unmet > 0 && headline !== "Failed" ? { action: { label: "See which", href: facts.links?.checks ?? facts.links?.result ?? null } } : {});
  }
  const evidence = facts.evidence;
  if (evidence != null) {
    const action = { label: "See what was kept", href: facts.links?.result ?? null };
    if (evidence.damaged > 0) row("evidence", "Saved files", "Some saved files changed", problem(headline), headline === "Failed" ? {} : { action });
    else if (evidence.missing > 0) row("evidence", "Saved files", "Some saved files are missing", problem(headline), headline === "Failed" ? {} : { action });
    else if (evidence.shortened > 0) row("evidence", "Saved files", "Some output shortened", "note", { action });
    else row("evidence", "Saved files", "All kept", "ok");
  }
  return rows;
}

/** What the lead's claim says, in place of "waits for you" (lead-voice.ts). */
export const leadOnIt = (name: string = DEFAULT_LEAD_NAME): string => `${name} is on it.`;
export const leadLapsed = (name: string = DEFAULT_LEAD_NAME): string => `${name} hasn't acted on this for 2 hours, so it's back with you.`;
/** The headlines a lead's claim speaks for: the ones that would otherwise wait on a person. */
const LEAD_HEADLINES: ReadonlySet<Headline> = new Set(["Needs you", "Failed", "Ready", "Stopped"]);

function leadSentence(headline: Headline, facts: TaskStatusFacts): string {
  const sha = short(facts.checks?.head ?? null);
  // A failed check stays said: the claim changes who acts next, never the result.
  if (headline === "Failed" && facts.checks?.status === "failed") return `${facts.checks.level === "quick" ? "Quick checks" : "Checks"} failed${sha === null ? "" : ` on ${sha}`}. ${leadOnIt(facts.leadName)}`;
  return leadOnIt(facts.leadName);
}

/** The one status every surface shows (console list, task and result pages, CLI, chat, phone, `status`). */
export function taskStatusOf(facts: TaskStatusFacts): TaskStatus {
  const read = headlineOf(facts);
  const lead = facts.lead != null && LEAD_HEADLINES.has(read) ? facts.lead : null;
  // The lead has it: nothing waits on the person, so a Needs you reads Waiting.
  const headline: Headline = lead === "on-it" && read === "Needs you" ? "Waiting" : read;
  // Every Needs you carries the one action that resolves it, worded the same everywhere; a finished result's is Open result.
  const needKey: NeedKey = facts.stage === "finished" ? "review-result" : facts.need ?? "other";
  const need = headline === "Needs you" ? { key: needKey, action: NEEDS[needKey].action } : null;
  const ownWords = need !== null && (need.key === "other" || need.key === "review-result") && facts.action != null;
  const primaryAction = need === null || ownWords ? facts.action ?? null : { label: need.action.label, href: facts.action?.href ?? null };
  const sentence = lead === "on-it" ? leadSentence(headline, facts) : lead === "lapsed" ? `${leadLapsed(facts.leadName)} ${sentenceOf(headline, facts)}` : sentenceOf(headline, facts);
  return { headline, tone: HEADLINE_TONE[headline], sentence, details: detailsOf(headline, facts),
    primaryAction, why: [...new Set(facts.why ?? [])].filter(one => one.trim() !== ""), need, check: facts.report ? null : approvedCheckStateOf(facts.checks) };
}


// ---- reading the existing projections ----------------------------------------

/** Codes that read Needs you whoever asks (their reason is a person's by nature). Any other need reads Needs you
 * only when the caller says a person is needed; otherwise it waits in the queue. */
const ALWAYS_NEEDS: ReadonlySet<string> = new Set(["planner-source", "signed-out", "agent-not-installed", "agent-not-checked", "needs-approval", "waiting-decision", "decision-queue"]);

/** Queue reasons worth a sentence of their own; any other queued or
 * building reason is scheduler wording, and the default sentence is plainer. */
const QUEUED_REASONS = new Set(["worker-at-capacity", "watch-stalled", "release-check-quiet", "waiting-dependency", "retry-scheduled", "plan-retry", "getting-code", "updating", "planning-ready", "scouting-ready", "provider-quota"]);
export function plainReasonOf(stage: TaskStage, code: string, detail: string | null | undefined): string | null {
  if (stage === "building" || stage === "checking" || stage === "reviewing" || stage === "planning") return null;
  if (stage === "queued") return QUEUED_REASONS.has(code) ? detail ?? null : null;
  return detail ?? null;
}

/** Every dispatch or work-index code, as the stage it means (needs-you.ts CODE_READING, the one table). Unknown
 * codes that wait on a person stay Needs you; everything else waits in the queue. */
export function stageOfCode(code: string, options: { needsPerson?: boolean; planning?: boolean; operatorHold?: boolean } = {}): { stage: TaskStage; need?: TaskStatusFacts["need"]; wait?: WaitKey } {
  if (code === "running" && options.planning) return { stage: "planning" };
  if (code === "held") return options.operatorHold === false ? { stage: "needs-you", need: "hold" } : { stage: "stopped" };
  const known = Object.prototype.hasOwnProperty.call(CODE_READING, code) ? CODE_READING[code] : undefined;
  if (known !== undefined && (known.stage !== "needs-you" || ALWAYS_NEEDS.has(code))) {
    return { stage: known.stage, ...(known.need === undefined ? {} : { need: known.need }), ...(known.wait === undefined ? {} : { wait: known.wait }) };
  }
  return options.needsPerson === false ? { stage: "queued" } : { stage: "needs-you", need: known?.need ?? "other" };
}

/** The pull request as the task page's follower reports it, or the bare publication row. */
export function pullRequestFactOf(publication: { state: string; prNumber?: number | null; prUrl: string | null; remoteState: string | null; lastCheckState?: string | null; lastError?: string | null; merged?: boolean;
  githubRepo?: string; base?: string; head?: string } | null): PullRequestFact | null {
  if (publication === null) return null;
  const safe = (part: string | undefined) => part !== undefined && /^[A-Za-z0-9_./-]+$/.test(part) && !part.includes("..") ? part : null;
  const repo = safe(publication.githubRepo), from = safe(publication.base), to = safe(publication.head);
  const compareUrl = repo !== null && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) && from !== null && to !== null ? `https://github.com/${repo}/compare/${from}...${to}?expand=1` : null;
  const seen = publication.lastCheckState;
  const ci: PullRequestFact["ci"] = seen === "running" || seen === "passing" || seen === "failing" ? seen : null;
  const fromUrl = /\/pull\/(\d+)$/.exec(publication.prUrl ?? "");
  const number = publication.prNumber ?? (fromUrl === null ? null : Number(fromUrl[1]));
  const base = { number, url: publication.prUrl, ci, error: publication.lastError ?? null, compareUrl };
  if (publication.merged === true || publication.remoteState === "MERGED") return { ...base, state: "merged" };
  if (publication.remoteState === "CLOSED") return { ...base, state: "closed" };
  if (publication.state === "failed") return { ...base, state: "failed" };
  if (publication.state === "opened") return { ...base, state: "open" };
  return { ...base, state: "opening" };
}

/** The assignment's stage. The work status, when the caller read one, names
 * the exact reason (a running planner, a pause, a failed attempt, a sign-in). */
export function assignmentStageOf(assignment: Pick<AssignmentSnapshot, "state" | "primaryAction"> & { checking?: boolean; review?: AssignmentSnapshot["review"]; need?: AssignmentSnapshot["need"] }, work?: { token: string; views?: readonly string[] } | null, planning = false): { stage: TaskStage; need?: TaskStatusFacts["need"]; wait?: WaitKey } {
  // A finding held for a person outlives the stage the work is in, a saved result included: only a person closes it.
  if (work?.token === "finding-held" && assignment.state !== "cancelled") return { stage: "needs-you", need: "finding" };
  // The assignment's own reading (a build Toolroll can't confirm stopped) comes first.
  const own = assignment.need ?? null;
  if (own !== null && (assignment.state === "working" || assignment.state === "needs-decision")) return "wait" in own ? { stage: "waiting", wait: own.wait } : { stage: "needs-you", need: own.key };
  switch (assignment.state) {
    case "cancelled": return { stage: "stopped" };
    case "complete": return { stage: "complete" };
    case "ready-to-check": return { stage: "finished" };
    case "stalled": return { stage: "needs-you", need: "other" };
    case "checking": return assignment.review?.state === "pending" ? { stage: "reviewing" } : { stage: "checking" };
    case "working": {
      const token = work?.token ?? "running";
      const read = stageOfCode(token, { needsPerson: work?.views?.includes("needs-you") ?? false, planning });
      if (read.stage === "building" && assignment.checking) return { stage: "checking" };
      return read.stage === "finished" || read.stage === "complete" ? { stage: "building" } : read;
    }
    case "needs-decision": {
      const action = assignment.primaryAction?.code;
      if (action === "approve-scope") return { stage: "needs-you", need: "approval" };
      if (action === "answer-decision") return { stage: "needs-you", need: "answer" };
      if (action === "inspect-decisions") return { stage: "needs-you", need: "questions" };
      if (action === "inspect-findings") return { stage: "needs-you", need: "finding" };
      const token = work?.token ?? "";
      // A failed attempt is Failed. A saved result that still needs a decision
      // (its scope, a hold, a process exit) is Needs you, even if its checks
      // failed: the decision is the next step, and the Checks row says the rest.
      if (token === "failed" || token === "waiting-incident") return { stage: "failed" };
      const read = stageOfCode(token, { needsPerson: true, operatorHold: action === "unhold" });
      if (read.stage === "stopped" || read.stage === "waiting") return read;
      // A saved result that isn't ready keeps its own reading; a task's dispatch reason names its need.
      return { stage: "needs-you", need: read.need ?? "other" };
    }
  }
}

type RequirementRow = { id?: string; statement?: string; state: string; requiredEvidence?: readonly string[]; answered?: readonly { kind: string }[];
  detail?: readonly string[]; assessment?: { evidenceState?: string; detail?: readonly string[] } | undefined; review?: unknown };
/** Evidence that passed and only awaits the retired assessment step is met. */
const requirementMet = (row: RequirementRow): boolean => row.state === "pass" || (row.assessment?.evidenceState === "pass" && (row.review ?? null) === null);
/** A requirement whose only gap is the project check: every other kind it needs was shown, none is a person's check. */
const onlyCheckMissing = (row: RequirementRow): boolean => {
  const needs = row.requiredEvidence ?? [];
  const answered = new Set((row.answered ?? []).map(one => one.kind));
  if (row.state !== "missing" || row.review != null || row.assessment?.evidenceState === "failed" ||
    !needs.includes("check") || needs.includes("manual-review") || !needs.every(kind => kind === "check" || answered.has(kind))) return false;
  // `answered` contains claims, not validated evidence. In legacy matrices a missing
  // check takes precedence over an invalid screenshot/changed path in `state`.
  // Only the stored validator's check-only gaps establish that every other
  // reference resolved. Direct assessment keeps these outcomes in its own detail.
  const detail = row.assessment?.detail ?? row.detail ?? [];
  const checkGaps = new Set([
    `criterion "${row.id}" requires check evidence, which the proof does not reference`,
    `criterion "${row.id}" is waiting for the final check`,
    `criterion "${row.id}" needs a passing approved project check`,
  ]);
  return (needs.every(kind => kind === "check") || detail.length > 0) && detail.every(one => checkGaps.has(one));
};
/** A required screenshot nobody captured. */
const screenshotMissing = (row: RequirementRow): boolean =>
  (row.requiredEvidence ?? []).includes("screenshot") && !(row.answered ?? []).some(one => one.kind === "screenshot");
/** One requirement's state in words: the card's Requirements row and the Checks tab read this one source, so they
 * can't disagree. A refuted report verifies none of its requirements, so each reads Unverified, as the card does.
 * With checks Off, a requirement that waits only on the check reads Checks deferred to release, then Met once a passing full
 * release check contains the commit. */
export type RequirementWord = "Met" | "You check" | "Not shown yet" | "Checks deferred to release" | "Waiting for checks" | "Not met" | "Unverified";
export function requirementWordOf(row: RequirementRow, verdict?: string | null, release?: ReleaseState): RequirementWord {
  if (verdict === "refuted") return "Unverified";
  if (requirementMet(row)) return "Met";
  if (release !== undefined && onlyCheckMissing(row)) return release === "covered" ? "Met" : release === "running" ? "Waiting for checks" : CHECKED_AT_RELEASE;
  if (row.state === "manual-review") return "You check";
  return row.state === "missing" || screenshotMissing(row) ? "Not shown yet" : "Not met";
}

const ASK_STATEMENT = 140;
const quoted = (statement: string | undefined): string => {
  const one = (statement ?? "").replace(/\s+/g, " ").trim();
  return one.length > ASK_STATEMENT ? `${one.slice(0, ASK_STATEMENT - 1)}…` : one;
};
/** The ask for one unresolved requirement: what is wrong with it, and the two ways on. */
function unresolvedAsk(row: RequirementRow, word: RequirementWord): string {
  const what = word === "Not shown yet" && screenshotMissing(row) ? "A screenshot is missing for"
    : word === "Not shown yet" ? "Nothing shows this requirement is met" : word === "Unverified" ? "This requirement couldn't be verified" : "This requirement isn't met";
  return `${what}: ${quoted(row.statement) || row.id || "a requirement"}. Send it back, or accept the result with a reason.`;
}
/** Requirements from the stored matrix: met, the ones only a person confirms, and the total. */
export function requirementsOf(matrix: readonly RequirementRow[] | null | undefined, release?: ReleaseState): NonNullable<TaskStatusFacts["requirements"]> | null {
  if (!matrix || matrix.length === 0) return null;
  const words = matrix.map(row => requirementWordOf(row, null, release));
  const yours = matrix.find((_, index) => words[index] === "You check");
  const unshown = matrix.filter((row, index) => words[index] === "Not shown yet" && screenshotMissing(row));
  const ask = yours !== undefined ? `Check this requirement yourself, then accept it: ${quoted(yours.statement)}`
    : unshown.length > 0 ? unresolvedAsk(unshown[0]!, "Not shown yet") : null;
  return { met: words.filter(word => word === "Met").length, total: matrix.length, yours: words.filter(word => word === "You check").length,
    missed: words.filter(word => word === "Not met" || word === "Not shown yet").length,
    ...(release !== "pending" ? {} : { atRelease: words.filter(word => word === CHECKED_AT_RELEASE).length }),
    ...(unshown.length === 0 ? {} : { unshown: unshown.length }),
    ...(ask === null ? {} : { ask }) };
}

/** A direct rerun can answer every outstanding requirement without supplying a reviewer judgement. */
export function recheckSettled<T extends { matrix: readonly RequirementRow[]; reasons: readonly string[] }>(recorded: T | null, shown: T | null): boolean {
  return shown !== null && shown !== recorded && !shown.reasons.length && requirementsOf(shown.matrix)?.met === shown.matrix.length;
}

/** What refuses Complete, for `task complete`, the console and chat completion and deploy-candidate alike: a failed
 * check; a required check that is missing (checks deliberately Off are not missing: they are checked at release);
 * an unresolved requirement (a person's own check is theirs to give by completing; a recorded acceptance resolves
 * the rest); an unresolved HIGH review finding. A release check that covers the commit counts as passed. */
export function completionBlockersOf(f: {
  report: boolean; checks: Pick<ChecksFact, "status" | "exitCode" | "level" | "release" | "running" | "batch" | "cause"> | null; checkRequired: boolean;
  matrix: readonly RequirementRow[] | null | undefined; verdict: string | null | undefined; accepted: boolean; high: number;
  finalPassBlocker?: "pending" | "not-reviewed" | "blocked" | null;
  standing?: ReviewStandingInput | null;
}): CompletionBlocker[] {
  const blockers: CompletionBlocker[] = [];
  const release = releaseStateOf(f.checks);
  const backing = checkBackingOf(f.checks);
  if (!f.report && f.checks?.status === "failed") {
    blockers.push({ key: "check-failed", message: `Checks failed${f.checks.exitCode === null ? "" : ` (exit ${f.checks.exitCode})`}. Fix them and run checks again, or send it back.` });
  } else if (!f.report && f.checkRequired && f.checks?.status !== "passed" && release === undefined) {
    blockers.push({ key: "check-missing", message: checksUnderway(f.checks) ? "Its project check hasn't finished yet. Accept it once it passes."
      : f.checks?.status === "unavailable" ? f.checks.cause === "command-changed" ? `${CHECK_COMMAND_CHANGED.replace(/; run checks again\.$/, ".")} Run checks again, then accept it.` : `${CHECK_UNREADABLE} Run checks on it, then accept it.`
      : "No passing project check is recorded for this result. Run checks on it, then accept it." });
  }
  if (!f.accepted && f.checks?.status !== "failed") {
    const refuted = f.verdict === "refuted";
    const unresolved = (f.matrix ?? []).map(row => ({ row, word: requirementWordOf(row, refuted ? "refuted" : null, backing) }))
      .filter(one => one.word === "Not met" || one.word === "Not shown yet" || one.word === "Unverified");
    if (unresolved.length === 1) blockers.push({ key: "criteria", message: unresolvedAsk(unresolved[0]!.row, unresolved[0]!.word) });
    else if (unresolved.length > 1) {
      const ids = unresolved.map(one => one.row.id ?? "?");
      blockers.push({ key: "criteria", message: `${unresolved.length} requirements ${unresolved.every(one => one.word === "Unverified") ? "couldn't be verified" : "aren't met yet"} (${ids.slice(0, 6).join(", ")}${ids.length > 6 ? ", …" : ""}). Send it back, or accept the result with a reason.` });
    }
  }
  if (f.standing != null) {
    blockers.push(...reviewStandingBlockers(f.standing, { report: f.report }));
  } else {
    if (f.high > 0) blockers.push({ key: "high", message: `The automatic review found ${f.high === 1 ? "a high-severity problem" : `${f.high} high-severity problems`}. Send it back before accepting it.` });
    if (f.finalPassBlocker === "pending") blockers.push({ key: "review-final", message: "The required final review pass is still running. Wait for it to finish before accepting." });
    else if (f.finalPassBlocker === "blocked") blockers.push({ key: "review-final", message: "Final review blocked: no independent second review model is configured. Configure a different review model with `toolroll config set review --tier strong --provider <provider> --model <model>` or in Settings → Models, then retry the final review." });
    else if (f.finalPassBlocker === "not-reviewed") blockers.push({ key: "review-final", message: "The required final review pass did not finish. Retry the final review before accepting." });
  }
  return blockers;
}

/** A refuted report verifies none of its requirements, whatever it marked met (a person's acceptance doesn't change that). */
export function unverifiedWhenRefuted(requirements: NonNullable<TaskStatusFacts["requirements"]> | null, verdict: string | null | undefined): NonNullable<TaskStatusFacts["requirements"]> | null {
  return requirements === null || verdict !== "refuted" ? requirements : { ...requirements, unverified: true };
}

/** Saved evidence health from the receipt's artifact list and its caveats. */
function evidenceOf(receipt: AssignmentSnapshot["receipt"], problems: readonly string[] = receipt?.caveats ?? []): NonNullable<TaskStatusFacts["evidence"]> | null {
  if (receipt === null) return null;
  // The check's own reading is the Project checks row's to say (a changed command is not a missing file).
  problems = problems.filter(one => one !== receipt.checks.detail);
  const shortened = receipt.artifacts.filter(one => !one.complete).length + problems.filter(one => /shortened|cut short/.test(one)).length;
  const damaged = problems.filter(one => /unavailable or changed|no longer verif|cannot be read|could not be read|failed capture|altered|damaged/i.test(one)).length;
  const missing = problems.filter(one => /missing|ambiguous|no longer exists/i.test(one) && !/unavailable or changed/.test(one)).length;
  return { shortened, missing, damaged };
}

/** A saved check reading as the shared fact (head, level, a follow-up running, a batch, release coverage). */
export function checksFactOf(checks: NonNullable<AssignmentSnapshot["receipt"]>["checks"], head: string | null): ChecksFact {
  return { status: checks.status, exitCode: checks.exitCode, head,
    ...(checks.level == null ? {} : { level: checks.level }), ...(checks.running == null ? {} : { running: checks.running }),
    ...(checks.batch == null ? {} : { batch: checks.batch }), ...(checks.release == null ? {} : { release: checks.release }),
    ...(checks.cause == null ? {} : { cause: checks.cause }) };
}
/** A receipt's approved check, as every surface reads it (`approvedCheckOf` over its verdict and its saved check). */
export function receiptChecksOf(receipt: NonNullable<AssignmentSnapshot["receipt"]>): ChecksFact | null {
  return approvedCheckOf(receipt.proof?.verdict ?? null, receipt.proof?.reasons ?? [], checksFactOf(receipt.checks, receipt.head));
}

/** Who accepted a completed task, as its status says it ("Accepted by sam."): the lead, or the person's name; null when
 * nobody did (not complete, or Toolroll completed it because its work landed). */
export function completedByOf(completion: AssignmentSnapshot["completion"]): string | null {
  // A person's own yes names them, even when a machine or the lead completed it first.
  if (completion !== null && completion.person !== undefined) return completion.person;
  return completion === null || completion.landed !== undefined || completion.automatic === true ? null : completion.lead === true ? "the lead" : completion.actor.replace(/^(?:operator|coordinator|lead):/, "");
}

/** The status facts of one assignment, as every surface reads them. */
export function assignmentStatusFacts(assignment: AssignmentSnapshot, options: {
  work?: { token: string; views?: readonly string[]; detail?: string } | null; planning?: boolean;
  pullRequest?: PullRequestFact | null; action?: StatusAction | null; links?: TaskStatusFacts["links"];
  evidence?: TaskStatusFacts["evidence"]; why?: readonly string[];
} = {}): TaskStatusFacts {
  const { stage, need, wait } = assignmentStageOf(assignment, options.work ?? null, options.planning ?? false);
  const build = assignment.need?.build ?? null;
  const reviewer = assignment.review?.state === "pending" ? assignment.review.reviewer ?? null : null;
  const needContext: NeedContext = { ...(build === null ? {} : { build }), ...(reviewer === null ? {} : { reviewer }) };
  const receipt = assignment.receipt;
  const finished = stage === "finished" || stage === "complete";
  // A saved result's rows show whenever it is the reason a person is needed, too.
  const withResult = finished || stage === "failed" || ((stage === "needs-you" || stage === "waiting" || stage === "reviewing") && receipt !== null);
  const report = receipt?.completionKind === "research-report";
  const checks: ChecksFact | null = receipt === null || !withResult ? null : receiptChecksOf(receipt);
  const requirements = withResult ? assignment.readiness?.requirements ?? requirementsOf(receipt?.proof?.matrix, checkBackingOf(checks)) : null;
  // Keep the ledger entry, but a machine's completion never answers a personal check.
  const personal = stage === "complete" && assignment.completion?.person === undefined && receipt?.proofAcceptance === null && (requirements?.yours ?? 0) > 0;
  const publication = assignment.publication;
  const pullRequest = options.pullRequest !== undefined ? options.pullRequest
    : publication === null ? (withResult && !report ? { state: "none" as const, number: null, url: null, ci: null, error: null } : null)
    : pullRequestFactOf(publication);
  // Ready, Complete and Failed speak for themselves; every other stage keeps its recorded reason.
  const reason = stage === "needs-you" || stage === "waiting" || stage === "stopped" || stage === "queued" || (stage === "failed" && checks?.status !== "failed")
    ? stage === "stopped" && assignment.state === "cancelled" ? REPLACED.test(assignment.detail) ? assignment.detail : "Cancelled. Nothing else will run." : plainReasonOf(stage, options.work?.token ?? "", options.work?.detail ?? assignment.detail)
    : null;
  return {
    stage: personal ? "finished" : stage, ...(need === undefined ? {} : { need }), ...(wait === undefined ? {} : { wait }), ...(Object.keys(needContext).length === 0 ? {} : { needContext }), reason, report,
    checks,
    pullRequest: withResult ? pullRequest : null,
    requirements: unverifiedWhenRefuted(requirements, assignment.readiness?.verdict ?? receipt?.proof?.verdict),
    ...(withResult && receipt?.proofAcceptance != null ? { accepted: true } : {}),
    ...(withResult && (assignment.readiness?.blockers.length ?? 0) > 0 ? { blockers: assignment.readiness!.blockers } : {}),
    evidence: withResult ? options.evidence ?? evidenceOf(receipt, [...(receipt?.caveats ?? []), ...assignment.attention]) : null,
    completedBy: completedByOf(assignment.completion),
    ...(assignment.completion?.person !== undefined ? { personCompleted: true as const } : {}),
    ...(assignment.completion?.landed === undefined ? {} : { landed: assignment.completion.landed }),
    ...(assignment.completion?.automatic === true && assignment.completion.person === undefined ? { automatic: true as const } : {}),
    action: options.action ?? null,
    ...(options.links === undefined ? {} : { links: options.links }),
    why: options.why ?? [],
    ...(assignment.lead == null ? {} : { lead: assignment.lead.state }),
  };
}

// ---- rendering helpers shared by the server pages and chat cards ------------

/** The legacy work tone each headline wears where a surface still keys off StatusTone. */
export function workToneOf(headline: Headline): "attention" | "problem" | "live" | "ready" | "done" | "muted" {
  switch (headline) {
    case "Needs you": return "attention";
    case "Failed": return "problem";
    case "Building": case "Planning": case "Checking": case "Reviewing": return "live";
    case "Ready": return "ready";
    case "Complete": return "done";
    default: return "muted";
  }
}

/** One plain-text line per detail for chat cards: an icon, the label, the words. */
export function statusDetailLines(status: TaskStatus): string[] {
  const icon: Record<DetailMark, string> = { ok: "✓", running: "●", none: "○", note: "⚠", failed: "✕" };
  return status.details.map(one => `${icon[one.mark]} ${one.label} · ${one.text}${one.action === null ? "" : ` — ${one.action.label}`}`);
}

/** The headline's emoji for chat cards (colour is never the only signal: the words follow). */
export function headlineEmoji(headline: Headline): string {
  return ({ Queued: "🕓", Planning: "📝", "Needs you": "👋", Waiting: "⏸", Building: "⏳", Checking: "⏳", Reviewing: "🔎", "Ready": "✅", Complete: "✅", Failed: "❌", Stopped: "⏹" } as const)[headline];
}

const ICON_PATHS: Record<DetailMark, Html> = {
  ok: html`<path d="M20 6 9 17l-5-5"/>`,
  running: html`<circle cx="12" cy="12" r="4"/>`,
  none: html`<circle cx="12" cy="12" r="3"/>`,
  note: html`<path d="M12 8v5"/><path d="M12 16.5h.01"/><path d="M10.3 3.9 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>`,
  failed: html`<path d="M18 6 6 18M6 6l12 12"/>`,
};
const statusIconSvg = (mark: DetailMark): Html =>
  html`<svg class="status-icon status-icon--${mark}" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[mark]}</svg>`;

/** The detail rows as server HTML: quiet rows, colour only on the icon. */
export function statusDetailsHtml(status: TaskStatus): Html {
  if (status.details.length === 0) return html``;
  return html`<ul class="status-details" aria-label="Status">${status.details.map(one => {
    const text = one.href === null ? one.text : html`<a href="${one.href}">${one.text}</a>`;
    const action = one.action === null ? "" : one.action.href === null ? html`<span class="status-detail-act">${one.action.label}</span>` : html`<a class="status-detail-act" href="${one.action.href}">${one.action.label}</a>`;
    return html`<li class="status-detail status-detail--${one.mark}" data-status-detail="${one.key}" data-mark="${one.mark}">${statusIconSvg(one.mark)}<span class="status-detail-label">${one.label}</span><span class="status-detail-text"><span>${text}</span>${action}</span></li>`;
  })}</ul>`;
}

/** The status card's fold of exact reasons: "More", never a third thing called Details. */
export const STATUS_MORE = "More";


/** A dispatch diagnosis as its stage, for the phone and CLI reads that hold
 * no assignment. A done task is Complete once a person marked its result;
 * a refuted result whose project check failed is Failed. */
export function stageOfDispatch(d: { code: string; condition: string; action: string | null; role?: string | null; detail?: string },
  options: { completed?: boolean } = {}): { stage: TaskStage; need?: TaskStatusFacts["need"]; wait?: WaitKey } {
  if (d.code === "review-pending") return stageOfCode(d.code);
  if (d.code === "complete" || d.code.startsWith("review-")) return { stage: options.completed ? "complete" : "finished" };
  if (d.code === "proof-refuted") return /approved check failed|checks failed/i.test(d.detail ?? "") ? { stage: "failed" } : { stage: "needs-you", need: "review-result" };
  if (d.code === "needs-verification") return { stage: "needs-you", need: "review-result" };
  return stageOfCode(d.code, { needsPerson: d.condition === "waiting" && d.action !== null, planning: d.condition === "running" && d.role === "planner", operatorHold: d.action === "unhold" });
}

/** The demo runs no checks: a Checks row that would offer to run one (or open one that never ran) says so instead. */
export const DEMO_CHECKS = "Can't run in the demo";
export function demoChecksOf(status: TaskStatus): TaskStatus {
  return { ...status, details: status.details.map(one => one.key !== "checks" || one.mark === "ok" || one.mark === "failed" || one.mark === "running" ? one
    : { ...one, text: DEMO_CHECKS, mark: "none", href: null, action: null, why: null }) };
}
