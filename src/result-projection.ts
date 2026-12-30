import type { DisplayRun } from "./run-model.js";
import { phaseOf } from "./activity-line.js";
import { resultRowsOf } from "./sqlite-telemetry.js";
/**
 * Pure non-HTML result, proof-bundle, diff, and completion-receipt projections shared
 * by the console, engine API, and SSR views. Zero HTML/kit/chrome/when-html dependencies.
 */
import { createHash } from "node:crypto";
import { assignmentActionHref, assignmentPresentationOf, assignmentStatusOf, assignmentWithEvidence, historicalAssessmentReason, shortenedMaterialReason } from "./assignment-presentation.js";
import { assignmentChecksForRun, owedAcceptance, type AssignmentSnapshot } from "./assignment.js";
import type {
  BrowserCheckItem,
  BrowserCompletionReceipt,
  BrowserFamilyHistory,
  BrowserNeedAction,
  BrowserResultChangesView,
  BrowserResultChecksView,
  BrowserResultIntent,
  BrowserResultLearning,
  BrowserResultNextControl,
  BrowserResultPanel,
  BrowserResultRequest,
  BrowserResultRequestComment,
  BrowserResultSummaryView,
  BrowserResultView,
} from "./browser-workspace.js";
import { CHECK_LEVEL_WORDS, liveQuickCommand } from "./check-levels.js";
import { CHECK_SCREENSHOT_CAPTURE } from "./check-screenshots.js";
import type { CheckAccess } from "./check-access.js";
import { LIMITS } from "./decision.js";
import type { RunNetworkRecord } from "./egress.js";
import { readVerifiedArtifact, readVerifiedProofForRun, reportShotsOf, type ReportShot, type verifyArtifact } from "./evidence.js";
import { isInternalErrorReason, NEEDS, runReasonWords, type FailureExplanation } from "./needs-you.js";
import type { RouteStamp } from "./phase-routing.js";
import { oneLineOf } from "./plain-words.js";
import { projectName } from "./project.js";
import { coverageStateWords, coverageWords, dispatchStatusToken, GOAL_ASSESSMENT_PENDING, manualReviewCriterionOf, manualReviewOnly, passFraction, personCheckWords, plainReasonWords, reviewConflict, semanticCoverage, type CriterionEvidenceRef, type CriterionMatrixRow, type ParsedProof, type ProofVerdict } from "./proof.js";
import type { PullRequestView } from "./pull-request-flow.js";
import { releaseCoverageOf } from "./release-coverage.js";
import { acceptWithChecksOf, resultActsOf, SEND_BACK_PUBLISHED, SEND_BACK_UNPUBLISHED, type ResultActFacts } from "./result-acts.js";
import { SCREENSHOT_CAPTURE, structuredHandoffView, terminalDiffView, type AgentReport, type StructuredHandoffView, type TerminalDiffView } from "./result-evidence-readers.js";
import { ADD_TESTS_ACTION, followUpChecksOf, type FollowUpCheck } from "./result-follow-ups.js";
import { evidenceHealthOf, evidenceProblemDetailsOf, evidenceResultStatusOf, isRevisionFeedback, RESULT_TABS, resultFactsAttributeMap, resultLeadOf, revisionBatchOf, revisionSourceOf, type ResultScreenshot, type ResultTab, type SharedResultFacts } from "./result-review.js";
import { UNCONFIRMED_PREFIX } from "./findings.js";
import { notReviewedWords } from "./review-words.js";
import { findingWords, type BuildReviewView } from "./review-switch.js";
import type { RunEfficiency } from "./run-efficiency.js";
import { parseReport, type ReportItem } from "./scout-report.js";
import type { AcceptanceCriterion, approvalOf } from "./scope.js";
import type { Artifact, DiffComment, Publication, RepairChainRow, ReviewRetryState, Run, Store, TaskState, TypedNote } from "./store.js";
import { safePrUrl, taskLinkOf } from "./task-link.js";
import { publicationFactsOf, statusActionHref } from "./task-projection.js";
import { approvedCheckOf, approvedCheckStateOf, checkBackingOf, CHECKED_AT_RELEASE, checksFactOf, CHECK_UNREADABLE, demoChecksOf, pullRequestFactOf, receiptChecksOf, requirementsOf, requirementWordOf, type ChecksFact, type PullRequestFact, type TaskStatus } from "./task-status.js";
import { ACCEPT_NEEDS_REASON as WORKSPACE_ACCEPT_NEEDS_REASON, acceptWordsOf, cantAcceptYetOf, evidenceProblemOf, MISMATCH_HEADLINE, receiptHeadingOf, receiptPublicationWords, reportMismatchesOf, RESULT_DECISION_SENTENCE, resultHeadlineOf, resultStatusOf, REVIEW_TOKENS, type DisplayStatus, type PublicationFacts, type ReviewFacts } from "./workspace-projection.js";
import { when } from "./server/chrome-helpers.js";
import { chatResultHref, reviewHref, taskChatHref, taskHref } from "./server/http.js";

/**
 * A vscode://file href, or null (arc 6, finding 2): the link exists only
 * when every part is provably tame — an absolute, control-free worktree;
 * a relative, single-line path whose segments contain no empty, dot,
 * dot-dot, or backslash components (so lexical resolution stays below the
 * worktree); a line inside the same 1..1,000,000 range the comment form
 * enforces. Encoding failures return null — a file row degrades to plain
 * text, never to a 500. The scheme is a constant, never data.
 */
export function editorFileHref(worktree: string, path: string, line?: number | null): string | null {
  if (!worktree.startsWith("/") || /[\u0000-\u001f\u007f]/.test(worktree)) return null;
  if (path === "" || /[\u0000-\u001f\u007f]/.test(path) || path.startsWith("/") || path.includes("\\")) return null;
  const segments = path.split("/");
  if (segments.some(segment => segment === "" || segment === "." || segment === "..")) return null;
  const rootSegments = worktree.replace(/\/+$/, "").split("/");
  if (rootSegments.some(segment => segment === "." || segment === "..")) return null;
  try {
    const root = rootSegments.map(segment => encodeURIComponent(segment)).join("/");
    const file = segments.map(segment => encodeURIComponent(segment)).join("/");
    const at = line !== undefined && line !== null && Number.isInteger(line) && line >= 1 && line <= 1_000_000 ? `:${line}` : "";
    return `vscode://file${root}/${file}${at}`;
  } catch {
    return null;
  }
}

export type EvidenceLinkMap = ReadonlyMap<string, number>;
const CHECK_LOG_CAPTURE = /^sh -c "(.+)" \(exit \d+(?:, timed out)?\)$/;
export function evidenceLinksFor(artifacts: readonly Artifact[]): EvidenceLinkMap {
  const map = new Map<string, number>();
  for (const artifact of artifacts) {
    if (artifact.kind === "screenshot") {
      const path = SCREENSHOT_CAPTURE.exec(artifact.capture)?.[1];
      if (path !== undefined) map.set(`screenshot:${path}`, artifact.id);
    } else if (artifact.kind === "check-log") {
      const command = CHECK_LOG_CAPTURE.exec(artifact.capture)?.[1];
      if (command !== undefined) map.set(`check:${command}`, artifact.id);
    } else if (artifact.kind === "terminal-diff") {
      map.set("changed-path:*", artifact.id);
    }
  }
  return map;
}

/** The words a result page shows for a refusal its own form led to, by the fixed code a redirect carries. */
export const ACCEPT_ANYWAY_NEEDS_REASON = "Accepting anyway needs a reason.";
export const RESULT_REFUSALS: Record<string, string> = { reason: ACCEPT_ANYWAY_NEEDS_REASON };

/** A same-site page address with a refusal code added, before any fragment. */
export function withRefusal(href: string, code: keyof typeof RESULT_REFUSALS): string {
  const at = href.indexOf("#");
  const [path, hash] = at === -1 ? [href, ""] : [href.slice(0, at), href.slice(at)];
  return `${path}${path.includes("?") ? "&" : "?"}refused=${code}${hash}`;
}

/** The queue reads at most this many completed tasks — the store's own
 * page ceiling, admission bound before it. */
export const REVIEW_QUEUE_CAP = 100;

export type ReviewPriority = { band: 0 | 1 | 2; label: "needs action" | "review" | "no flags"; reasons: string[] };

export type ReviewQueueFacts = {
  /** Only an exact current task/run match carries the assignment status. */
  assignment?: AssignmentSnapshot | null;
  proofReasons?: readonly string[];
  runId: number | null;
  outcome: string | null;
  proofVerdict: ProofVerdict | null;
  proofAccepted: boolean;
  proofMatrix: readonly CriterionMatrixRow[];
  ciFailing: boolean;
  publicationState: string | null;
};

const PRIORITY_LABELS: Record<ReviewPriority["band"], ReviewPriority["label"]> = { 0: "needs action", 1: "review", 2: "no flags" };

export function reviewPriorityOf(row: ReviewQueueFacts): ReviewPriority {
  if (row.assignment != null && (row.assignment.receipt?.runId ?? null) === row.runId) {
    const presentation = assignmentPresentationOf(row.assignment);
    const band = row.assignment.state === "needs-decision" ? 0 : row.assignment.state === "ready-to-check" ? 1 : 2;
    return { band, label: PRIORITY_LABELS[band], reasons: band === 2 ? [] : [presentation.status.label] };
  }
  const reasons: string[] = [];
  let band: ReviewPriority["band"] = 2;
  const raise = (to: ReviewPriority["band"], why: string): void => {
    if (to < band) band = to;
    reasons.push(why);
  };
  if (row.runId === null) {
    raise(1, "no build record");
    return { band, label: PRIORITY_LABELS[band], reasons };
  }
  const ids = (predicate: (one: CriterionMatrixRow) => boolean): string => row.proofMatrix.filter(predicate).map(one => one.id).join(", ");
  const contradicted = ids(one => one.review?.judgement === "contradicts");
  const broken = ids(one => one.state === "failed" || one.state === "missing");
  const manual = ids(one => one.state === "manual-review");
  const humanReview = manualReviewOnly({ verdict: row.proofVerdict ?? "", reasons: row.proofReasons ?? [], matrix: row.proofMatrix });
  if (row.proofVerdict === "refuted") {
    raise(row.proofAccepted ? 1 : 0, row.proofAccepted ? "the report doesn't match the changes — accepted with a reason" : "the report doesn't match the changes");
  } else if (humanReview) {
    raise(1, row.proofAccepted ? "accepted after human review" : "human review needed");
  } else if (row.proofVerdict === "short") {
    raise(row.proofAccepted ? 1 : 0, row.proofAccepted ? "not all requirements shown — accepted with a reason" : "not all requirements shown");
  }
  if (contradicted !== "") raise(row.proofAccepted ? 1 : 0, `reviewer raised a concern with ${contradicted}`);
  if (broken !== "") raise(row.proofAccepted ? 1 : 0, `not shown, or shown failing, for ${broken}`);
  if (row.ciFailing) raise(0, "CI failing on its pull request — observed, not inferred");
  if (row.publicationState === "failed") raise(1, "publication failed — the branch never reached its remote");
  if (manual !== "" && !row.proofAccepted && !humanReview) raise(1, `manual review needed for ${manual}`);
  if (row.proofVerdict === null && row.outcome !== "no-change") raise(1, "no verification result");
  return { band, label: PRIORITY_LABELS[band], reasons };
}

/** Ranked, stable: band first, then newest completion, then task id — the
 * same input always yields the same queue, whoever loads it. */
export function rankReviewQueue<T extends ReviewQueueFacts & { completedAt: string; taskId: string }>(rows: readonly T[]): (T & { priority: ReviewPriority })[] {
  return rows
    .map(row => ({ ...row, priority: reviewPriorityOf(row) }))
    .sort((a, b) =>
      a.priority.band !== b.priority.band
        ? a.priority.band - b.priority.band
        : a.ciFailing !== b.ciFailing
          ? Number(b.ciFailing) - Number(a.ciFailing)
        : a.completedAt !== b.completedAt
          ? b.completedAt.localeCompare(a.completedAt)
          : a.taskId.localeCompare(b.taskId),
    );
}

/** Whether a changed path sits inside the scope's signed "touches" — an
 * exact file, a directory prefix (with or without its slash), or a plain
 * `*` / `**` glob. Touches are advisory in the scope; here they only
 * decide which files wear the "outside the signed touches" flag. */
export function withinSignedTouches(path: string, touches: readonly string[]): boolean {
  return touches.some(raw => {
    const touch = raw.trim().replace(/^\.\//, "");
    if (touch === "") return false;
    if (touch.includes("*")) return touchGlob(touch).test(path);
    const dir = touch.endsWith("/") ? touch : `${touch}/`;
    return path === touch || path.startsWith(dir);
  });
}

function touchGlob(raw: string): RegExp {
  const touch = raw.replace(/\/+$/, "");
  let pattern = "";
  for (let at = 0; at < touch.length; ) {
    if (touch.startsWith("**/", at)) {
      pattern += "(?:[^/]*/)*";
      at += 3;
    } else if (touch.startsWith("**", at)) {
      pattern += ".*";
      at += 2;
    } else if (touch[at] === "*") {
      pattern += "[^/]*";
      at += 1;
    } else {
      pattern += (touch[at] as string).replace(/[.+?^${}()|[\]\\]/g, "\\$&");
      at += 1;
    }
  }
  return new RegExp(`^${pattern}(?:/.*)?$`);
}

/** A stable, attribute-safe anchor for one file of the sealed patch —
 * derived from the path's bytes, never from the path's characters, so a
 * hostile file name can neither break the id nor escape the attribute. */
export function diffFileAnchor(path: string): string {
  return `diff-file-${createHash("sha256").update(path, "utf8").digest("hex").slice(0, 16)}`;
}

export type ReviewFileRow = {
  path: string;
  additions: number | null;
  deletions: number | null;
  renamedFrom: string | null;
  anchor: string | null;
  outsideTouches: boolean;
  cited: boolean;
};

const SENSITIVE_PATH =
  /(^|\/)(\.github|migrations?)\/|(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|Dockerfile|\.env(\.[^/]+)?|schema[^/]*\.(sql|prisma)|(?:[^/]*[-_.])?(auth|secrets?|tokens?|credentials?)(?:[-_.][^/]*)?)$/i;
const LARGE_CHANGE_LINES = 200;

export function reviewFilePriority(file: ReviewFileRow, proofCitesPaths: boolean): ReviewPriority {
  const reasons: string[] = [];
  let band: ReviewPriority["band"] = 2;
  const raise = (to: ReviewPriority["band"], why: string): void => {
    if (to < band) band = to;
    reasons.push(why);
  };
  if (file.outsideTouches) raise(0, "outside approved paths");
  if (file.additions === null || file.deletions === null) raise(1, "binary file — preview unavailable");
  if (SENSITIVE_PATH.test(file.path)) raise(1, "dependencies, CI, schema, or credentials");
  if (proofCitesPaths && !file.cited) raise(1, "not referenced by a requirement");
  if (file.additions !== null && file.deletions !== null && file.additions + file.deletions >= LARGE_CHANGE_LINES) raise(1, "a large change");
  if (file.anchor === null) raise(1, "not in the recorded diff — see the full diff");
  return { band, label: PRIORITY_LABELS[band], reasons };
}

export function orderChangedFiles(files: readonly ReviewFileRow[], proofCitesPaths: boolean): (ReviewFileRow & { priority: ReviewPriority })[] {
  const churn = (file: ReviewFileRow): number => (file.additions ?? 0) + (file.deletions ?? 0);
  return files
    .map(file => ({ ...file, priority: reviewFilePriority(file, proofCitesPaths) }))
    .sort((a, b) =>
      a.priority.band !== b.priority.band
        ? a.priority.band - b.priority.band
        : churn(a) !== churn(b)
          ? churn(b) - churn(a)
          : a.path.localeCompare(b.path),
    );
}

export type CompletedWorkRow = ReturnType<Store["listCompletedWorkScoped"]>[number] & { historyProblem?: string | null };
export type RankedReviewRow = CompletedWorkRow & { ciFailing: boolean; priority: ReviewPriority; assignment?: AssignmentSnapshot | null };

/** Turn verifier records into one sentence a project owner can act on. */
export function verificationExplanation(verdict: ProofVerdict | null, reasons: readonly string[]): string {
  const plain = reasons.map(reason => {
    if (
      reason === "the approved verification command passed after the approved setup command ran"
      || reason === "the approved verification command passed after the approved setup command restored project dependencies"
    ) {
      return "Toolroll ran the approved setup automatically, then the project check passed.";
    }
    if (
      reason === "the approved verification command could not start because a required project executable was unavailable and no approved recovery was enabled"
      || reason === "the approved verification command could not start because a project dependency was unavailable and no approved recovery was enabled"
    ) {
      return "The project check couldn't start because a required project executable was missing. Automatic recovery wasn't enabled for this check.";
    }
    if (
      reason === "automatic recovery stopped because the approved setup changed after self-healing was authorized"
      || reason === "automatic recovery stopped because its approved setup or project-check settings changed"
      || reason === "automatic recovery stopped because the project setup or check changed"
    ) {
      return "Automatic recovery stopped because the project setup or check changed. Review and reapprove automatic recovery before retrying.";
    }
    if (
      reason === "the approved setup command failed during automatic recovery"
      || reason === "the approved setup command could not restore the project dependencies"
    ) {
      return "The approved project setup failed, so automatic recovery stopped before retrying the project check.";
    }
    if (reason === "automatic recovery stopped because the setup command changed tracked files after the build") {
      return "Automatic recovery stopped because project setup changed files after the build. Review those changes before retrying.";
    }
    if (reason === "automatic recovery stopped because tracked files no longer matched the built result") {
      return "Automatic recovery stopped because files changed after the build was saved. Review those changes before retrying.";
    }
    if (reason === "automatic recovery stopped because the checkout moved away from the built commit") {
      return "Automatic recovery stopped because Toolroll found a different project version than the one it built. Review the build log before retrying.";
    }
    if (reason === "automatic recovery stopped because Toolroll could not confirm that the built checkout was unchanged") {
      return "Automatic recovery stopped because Toolroll couldn't confirm that no files changed after the build was saved. Review the build log, then try again.";
    }
    if (
      reason === "the required project executable was still unavailable after replaying the approved setup command"
      || reason === "project dependencies were still unavailable after replaying the approved setup command"
    ) {
      return "Automatic recovery ran once, but the required project executable was still missing.";
    }
    if (reason === "the retried verification command timed out after automatic recovery") {
      return "Automatic recovery ran the approved setup, but the retried project check timed out.";
    }
    if (reason === "the retried verification command could not be started after automatic recovery") {
      return "Automatic recovery ran the approved setup, but Toolroll still couldn't start the project check.";
    }
    if (reason === "automatic recovery stopped because this worker no longer owned the build") {
      return "Automatic recovery stopped because this builder no longer had the build. Another builder can retry it safely.";
    }
    if (reason === "the approved verification command could not be run") {
      return "Toolroll couldn't run the project check.";
    }
    const recoveredFailure = /^the repository's approved verification command exited (-?[0-9]+) after the approved setup command was replayed$/.exec(reason);
    if (recoveredFailure !== null) {
      return `Automatic recovery ran the approved setup, but the project check still failed (exit ${Number(recoveredFailure[1])}).`;
    }
    const exit = /^the repository's approved verification command exited (-?[0-9]+)$/.exec(reason);
    if (exit !== null) {
      const code = Number(exit[1]);
      return code === 127
        ? "Toolroll couldn't run the project check because a required command wasn't available."
        : `The project check failed (exit ${code}).`;
    }
    if (reason === "the sealed diff is unavailable or truncated; the claimed changed paths cannot be verified against it") {
      return "The recorded changes were incomplete, so they could not be verified.";
    }
    const plainWords = plainReasonWords(reason);
    if (plainWords !== reason) return plainWords;
    const sentence = reason.trim();
    return sentence === "" ? "" : `${sentence[0]?.toUpperCase() ?? ""}${sentence.slice(1)}${/[.!?]$/.test(sentence) ? "" : "."}`;
  }).filter(Boolean);
  if (plain.length > 0) return [...new Set(plain)].join(" ");
  if (verdict === "verified") return "Toolroll independently verified this result.";
  if (verdict === "attested") return "The agent reported its own checks, but no project check could run to confirm them.";
  if (verdict === "short") return "Some approved requirements aren't shown yet.";
  if (verdict === "refuted") return "What the build reported doesn't match its changes.";
  return "No verification result is available for this build.";
}

export function verificationRecovered(reasons: readonly string[]): boolean {
  return reasons.some(reason =>
    reason === "the approved verification command passed after the approved setup command ran"
    || reason === "the approved verification command passed after the approved setup command restored project dependencies"
  );
}

/** What Accept and finish owes before it completes, as the form asks for it: the server's own rule
 * (owedAcceptance), so the form asks for exactly what the completion requires. */
export function owedAcceptanceOf(receipt: AssignmentSnapshot["receipt"]): { note: string | null } | null {
  const owed = owedAcceptance(receipt);
  return owed === null ? null : owed === "person-check" ? { note: null } : { note: "Why is this safe to accept?" };
}

/** What the task page shows about a result's pull request: the view, or the offer to open one. */
export type TaskPullRequest = { taskId: string; view: PullRequestView | null; offer: { taskId: string; runId: number; digest: string } | null; target: string | null;
  /** The same pull request as the shared status's detail row reads it. */
  fact?: PullRequestFact | null };

/** An agent's phase on the home card, from the machine's own vocabulary. */
export function homePhaseWords(run: Pick<Run, "role" | "phase">): string {
  if (run.role === "planner") return "Planning";
  if (run.role === "reviewer") return "Reviewing";
  if (run.role === "scout") return "Investigating";
  return phaseOf(run.phase)?.live ?? "Starting";
}

export function phaseWords(phase: string): string {
  return phaseOf(phase)?.subject ?? "the agent is working";
}

/** A recorded reason in one plain line; machine output (a stack trace, a path, "Error:" text) waits on the run record. */
export function reasonWords(reason: string): string {
  return isInternalErrorReason(reason) ? "stopped with an internal error" : oneLineOf(runReasonWords(reason.trim().split(/\r?\n/, 1)[0] ?? ""), 140);
}

const INCIDENT_WORDS: Record<string, string> = {
  "malformed-decision": "the agent's question was malformed",
  "attempts-exhausted": "failed too many times in a row",
  "commit-failure": "the commit failed",
  "malformed-plan": "the plan was malformed",
  "plan-attempts-exhausted": "planning failed too many times",
  "malformed-report": "the research report was malformed",
};

export function incidentWords(kind: string): string {
  return INCIDENT_WORDS[kind] ?? "something went wrong — the run records have the detail";
}

const EVIDENCE_WORDS: Record<string, string> = {
  diff: "Diff",
  status: "Build status",
  "park-payload": "Question record",
  plan: "Plan",
  "terminal-diff": "Final diff",
  "diff-stat": "Change summary",
  "base-tree": "Starting files",
  handoff: "Agent handoff",
  "revision-brief": "Revision brief",
  report: "Report",
  proof: "Agent report",
  "check-log": "Check log",
  screenshot: "Screenshot",
  "structured-output": "Agent response",
  "plan-contract": "Your request",
  "review-context": "Review context",
};

export function evidenceWords(kind: string): string {
  return EVIDENCE_WORDS[kind] ?? "a stored record";
}

export const runNoun = (run: Pick<Run, "role">): string =>
  run.role === "planner" ? "plan" : run.role === "reviewer" ? "review" : run.role === "scout" ? "report" : "build";

export type ProofBundleView = {
  verdict: ProofVerdict | null;
  reasons: string[];
  accepted: { by: string; note: string | null; at: string } | null;
  proof: { criteria: { statement: string; verdict: string; how: string }[]; checks: { command: string; exitCode: number; summary: string }[]; caveats: string[] } | null;
  proofProblem: string | null;
  checkLog: { text: string; artifactId: number; truncated: boolean; problem: string | null; bytesOriginal: number; bytesStored: number } | null;
  screenshots: ResultScreenshot[];
  uncapturedScreenshots: string[];
  matrix: CriterionMatrixRow[];
  matrixLinks: EvidenceLinkMap;
  machineVerdict: ProofVerdict | null;
  repairChain: RepairChainRow | null;
  qualityMode: "default" | "strict";
  checks?: ChecksFact | null;
};

export type CompletionReceiptView = {
  runId: number;
  role: string;
  outcome: string | null;
  summary: string | null;
  verdict: ProofVerdict | null;
  reasons: string[];
  accepted: boolean;
  recordComplete: boolean;
  publication: PublicationFacts;
  review: ReviewFacts | null;
  matrix: CriterionMatrixRow[];
  coverage: string[];
  coverageSecondary: boolean;
  diff:
    | { fileCount: number; additions: number; deletions: number; binaryCount: number; filesTruncated: boolean }
    | { problem: string }
    | null;
  screenshots: ResultScreenshot[];
  caveats: string[];
  report: RunReportView | null;
  facts: SharedResultFacts;
  checks?: ChecksFact | null;
};

type RunReportView =
  | { ok: true; artifactId: number; title: string; summary: string; document: string; followUps: number; truncated: boolean; items: ReportItem[]; shots: ReportShot[] }
  | { ok: false; artifactId: number; problem: string };

function runReportView(artifacts: Artifact[], root: string): RunReportView | null {
  const artifact = [...artifacts].reverse().find(one => one.kind === "report");
  if (artifact === undefined) return null;
  let read: ReturnType<typeof readVerifiedArtifact>;
  try {
    read = readVerifiedArtifact(root, artifact);
  } catch {
    return { ok: false, artifactId: artifact.id, problem: "the report file could not be read" };
  }
  if (!read.ok) return { ok: false, artifactId: artifact.id, problem: read.problem };
  const parsed = parseReport(read.content.toString("utf8"), { stored: true });
  if (!parsed.ok) return { ok: false, artifactId: artifact.id, problem: artifact.truncated ? "the report was shortened at storage and cannot be read; the missing part was never captured" : "the stored report is not a report this console can read" };
  return { ok: true, artifactId: artifact.id, title: parsed.report.title, summary: parsed.report.summary, document: parsed.report.report, followUps: parsed.report.followUps.length, truncated: artifact.truncated,
    items: parsed.report.items, shots: reportShotsOf(artifacts, root, artifact.run, parsed.report.images) };
}

function sharedResultFactsOf(
  run: Run,
  proof: ProofBundleView | null,
  terminal: TerminalDiffView | null,
  handoff: StructuredHandoffView | null,
  report: RunReportView | null,
  publication: PublicationFacts,
): SharedResultFacts {
  const stat = terminal?.stat ?? null;
  const statOk = stat !== null && !("problem" in stat);
  const passed = proof === null || proof.matrix.length === 0 ? null : passFraction(proof.matrix);
  const patch = terminal?.patch ?? null;
  const evidenceProblems = evidenceProblemDetailsOf({
    proofProblem: proof?.proofProblem ?? null,
    diff: patch === null ? null : "problem" in patch ? { problem: patch.problem } : { truncated: patch.truncated },
    stat: stat === null ? null : "problem" in stat ? { problem: stat.problem } : { filesTruncated: stat.filesTruncated },
    checkLog:
      proof?.checkLog === null || proof?.checkLog === undefined
        ? null
        : proof.checkLog.problem === null ? { truncated: proof.checkLog.truncated } : { problem: proof.checkLog.problem },
    screenshots: proof?.screenshots ?? [],
    uncapturedScreenshots: proof?.uncapturedScreenshots ?? [],
    report: report === null ? null : report.ok ? { ok: true, truncated: report.truncated } : { problem: report.problem },
    reportExpected: run.role === "scout",
    handoffPresent: handoff !== null,
    outcome: run.outcome,
  });
  return {
    runId: run.id,
    base: statOk ? stat.base : run.baseRevision,
    head: statOk ? stat.head : run.headRevision,
    headSource: statOk ? "saved diff" : run.headRevision === null ? null : "build record",
    checks: passed === null ? null : { passed: passed.passed, total: passed.total },
    caveats: proof?.proof?.caveats ?? [],
    evidenceProblems: evidenceProblems.map(one => one.words),
    evidenceHealth: evidenceHealthOf(evidenceProblems),
    publicationState: publication === null ? "none" : publication.state,
    publicationWords: receiptPublicationWords(publication),
  };
}

export function resultScreenshotPath(run: Run, artifact: Artifact) {
  if (artifact.kind !== "screenshot" || artifact.run !== run.id) return;
  const check = CHECK_SCREENSHOT_CAPTURE.exec(artifact.capture);
  if (check && check[2] !== run.headRevision) return;
  const path = check?.[1] ?? SCREENSHOT_CAPTURE.exec(artifact.capture)?.[1];
  return path === undefined ? undefined : { path, fromCheck: check !== null };
}

export function screenshotView(run: Run, screenshotArtifacts: Artifact[], root: string, proof: ParsedProof | null,
  verify: typeof verifyArtifact) {
  // Two names cleaned to the same words don't say whose caption it is.
  const captionFor = (path: string): string => { const said = proof?.screenshots.filter(one => one.path === path) ?? []; return said.length === 1 ? said[0]!.caption : path; };
  const screenshots = screenshotArtifacts.flatMap((artifact): ResultScreenshot[] => {
    const shot = resultScreenshotPath(run, artifact);
    if (!shot) return [];
    const { path, fromCheck } = shot;
    let problem: string | null = null;
    try {
      const read = verify(root, artifact);
      if (!read.ok) problem = read.problem;
    } catch {
      problem = "the file could not be read";
    }
    return [{ path, caption: fromCheck ? `From Checks: ${path.slice("evidence/checks/".length)}` : captionFor(path), artifactId: artifact.id, sha256: artifact.sha256, problem }];
  });
  const stored = new Set(screenshots.map(one => one.path));
  const uncapturedScreenshots = (proof?.screenshots ?? []).map(one => one.path).filter(path => !stored.has(path));

  return { screenshots, uncapturedScreenshots };
}

export function proofBundleView(store: Store, run: Run, artifacts: Artifact[], root: string, includeChecks = true): ProofBundleView | null {
  const verdictRow = store.proofVerdictFor(run.id);
  const acceptanceRow = store.proofAcceptance(run.id);
  const proofView = readVerifiedProofForRun(store, root, run.id);
  const checkLogArtifact = artifacts.find(one => one.kind === "check-log") ?? null;
  const screenshotArtifacts = artifacts.filter(one => one.kind === "screenshot");

  if (verdictRow === null && proofView === null && checkLogArtifact === null && screenshotArtifacts.length === 0) {
    return null;
  }

  const proof = proofView !== null && proofView.ok ? proofView.proof : null;
  const { screenshots, uncapturedScreenshots } = screenshotView(run, screenshotArtifacts, root, proof, readVerifiedArtifact);

  let checkLog: ProofBundleView["checkLog"] = null;
  if (includeChecks && checkLogArtifact !== null) {
    let read: ReturnType<typeof readVerifiedArtifact>;
    try {
      read = readVerifiedArtifact(root, checkLogArtifact);
    } catch {
      read = { ok: false, problem: "the file could not be read" };
    }
    const sizes = { bytesOriginal: checkLogArtifact.bytesOriginal, bytesStored: checkLogArtifact.bytesStored };
    checkLog = read.ok
      ? { text: read.content.toString("utf8"), artifactId: checkLogArtifact.id, truncated: checkLogArtifact.truncated, problem: null, ...sizes }
      : { text: "", artifactId: checkLogArtifact.id, truncated: checkLogArtifact.truncated, problem: read.problem, ...sizes };
  }

  return {
    ...(includeChecks && run.finishedAt !== null && run.role !== "scout" && run.role !== "reviewer" && run.role !== "planner" ? { checks: savedChecksOf(store, root, run, new Date()) } : {}),
    verdict: verdictRow?.verdict ?? null,
    reasons: verdictRow?.reasons ?? [],
    accepted: acceptanceRow === null ? null : { by: acceptanceRow.approver, note: acceptanceRow.note, at: acceptanceRow.acceptedAt },
    proof:
      proof === null
        ? null
        : {
            criteria: proof.criteria.map(one => ({ statement: one.statement, verdict: one.verdict, how: one.how })),
            checks: proof.checks,
            caveats: proof.caveats,
          },
    proofProblem: proofView !== null && !proofView.ok ? proofView.problem : null,
    checkLog,
    screenshots,
    uncapturedScreenshots,
    matrix: verdictRow?.matrix ?? [],
    matrixLinks: (() => {
      const damaged = new Set([...screenshots.filter(one => one.problem !== null).map(one => one.artifactId), ...(checkLog !== null && checkLog.problem !== null ? [checkLog.artifactId] : [])]);
      return new Map([...evidenceLinksFor(artifacts)].filter(([, id]) => !damaged.has(id)));
    })(),
    machineVerdict: verdictRow?.machineVerdict ?? null,
    qualityMode: run.qualityMode ?? "default",
    repairChain: store.repairChainFor(run.id) ?? (() => {
      const ref = store.refById(run.taskRef);
      return ref === null ? null : store.repairChainForDraft(ref.externalId);
    })(),
  };
}

/** What the verdict recorded when the build finished, said beside what holds now: a recorded pass is restated only
 * when the check read now passed; unread, it points to the result; unreadable or failed since, it says so. */
export function completionWords(verdict: ProofVerdict | null, reasons: readonly string[], checks: ChecksFact | null | undefined): string {
  const recorded = verificationExplanation(verdict, reasons);
  if (verdict !== "verified") return recorded;
  const now = approvedCheckStateOf(approvedCheckOf(verdict, reasons, checks));
  if (checks !== undefined && (now === "passed" || (now === "running" && checks?.status === "passed"))) return recorded;
  if (checks === undefined) return "Open the result to see its checks.";
  const said = now === "failed" ? `the approved check failed against it${checks?.exitCode == null ? "" : ` (exit ${checks.exitCode})`}.`
    : checks?.cause === "command-changed" ? "the check command changed since this check." : `${CHECK_UNREADABLE.charAt(0).toLowerCase()}${CHECK_UNREADABLE.slice(1)}`;
  return `At completion: ${recorded} Now: ${said} It doesn't count as passed.`;
}

function savedChecksOf(store: Store, root: string, run: Run, now: Date): ChecksFact {
  const own = checksFactOf(assignmentChecksForRun(store, root, run.id, now), run.headRevision);
  if (own.level !== "off" || own.status === "passed" || own.status === "failed") return own;
  const repo = store.refById(run.taskRef)?.repo ?? null;
  const release = releaseCoverageOf(store, root, repo, run.headRevision);
  return release == null ? own : { ...own, release };
}

export function completionReceiptView(store: Store, run: Run, artifacts: Artifact[], root: string, review: ReviewFacts | null = null, now: Date = new Date()): CompletionReceiptView {
  const handoff = structuredHandoffView(artifacts, root);
  const proof = proofBundleView(store, run, artifacts, root);
  const terminal = terminalDiffView(artifacts, root);
  const report = runReportView(artifacts, root);
  const stat = terminal?.stat ?? null;
  const coverage = semanticCoverage(proof?.matrix ?? [], run.qualityMode ?? "default");
  const publication = publicationFactsOf(store.publicationForRun(run.id));
  return {
    runId: run.id,
    role: run.role,
    outcome: run.outcome,
    summary: run.role === "scout" ? report?.ok ? report.summary : "The report needs attention." : handoff?.conclusion ?? run.handoff,
    verdict: proof?.verdict ?? null,
    reasons: proof?.reasons ?? [],
    accepted: proof?.accepted !== null && proof?.accepted !== undefined,
    recordComplete: handoff !== null && terminal !== null,
    publication,
    review,
    matrix: proof?.matrix ?? [],
    diff:
      stat === null || "problem" in stat
        ? stat
        : {
            fileCount: stat.fileCount,
            additions: stat.additions,
            deletions: stat.deletions,
            binaryCount: stat.binaryCount,
            filesTruncated: stat.filesTruncated,
          },
    screenshots: proof?.screenshots ?? [],
    caveats: proof?.proof?.caveats ?? [],
    coverage: coverage.contextGaps.length > 0 || (proof?.matrix ?? []).some(row => row.review != null || row.assessment !== undefined) ? coverageWords(coverage) : [],
    coverageSecondary: coverage.contextGaps.length === 0 && (coverage.satisfied === true || (coverage.satisfied === null && !coverage.required)),
    report,
    facts: sharedResultFactsOf(run, proof, terminal, handoff, report, publication),
    ...(run.role === "scout" ? {} : { checks: savedChecksOf(store, root, run, now) }),
  };
}

type ReviewDiffLine = {
  kind: "context" | "addition" | "deletion" | "meta";
  text: string;
  oldLine: number | null;
  newLine: number | null;
};
export type ReviewDiffHunk = { header: string; lines: ReviewDiffLine[] };
export type ReviewDiffFile = { path: string; oldPath: string | null; meta: string[]; hunks: ReviewDiffHunk[] };
export type ReviewDiff = { files: ReviewDiffFile[]; linesTruncated: boolean };

export const REVIEW_HUNK_HEADER = /^@@ -([0-9]+)(?:,[0-9]+)? \+([0-9]+)(?:,[0-9]+)? @@(.*)$/;
const REVIEW_DIFF_LINE_CAP = 4_000;

export function parseReviewDiff(text: string, mode: "lines" | "index" = "lines"): ReviewDiff {
  const files: ReviewDiffFile[] = [];
  let file: ReviewDiffFile | null = null;
  let hunk: ReviewDiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;
  let rendered = 0;
  let linesTruncated = false;

  const pathOf = (raw: string): string => {
    const withoutTimestamp = raw.split("\t", 1)[0]?.trim() ?? raw.trim();
    let decoded = withoutTimestamp;
    if (decoded.startsWith('"') && decoded.endsWith('"')) {
      try { decoded = JSON.parse(decoded) as string; } catch { decoded = decoded.slice(1, -1); }
    }
    return decoded === "/dev/null" ? decoded : decoded.replace(/^[ab]\//, "");
  };

  for (const raw of text.replace(/\r\n/g, "\n").split("\n")) {
    if (raw.startsWith("diff --git ")) {
      const at = raw.lastIndexOf(" b/");
      file = { path: at === -1 ? "changed file" : pathOf(raw.slice(at + 1)), oldPath: null, meta: [raw], hunks: [] };
      files.push(file);
      hunk = null;
      continue;
    }
    if (file === null) continue;
    if (hunk === null && raw.startsWith("--- ")) {
      file.oldPath = pathOf(raw.slice(4));
      file.meta.push(raw);
      continue;
    }
    if (hunk === null && raw.startsWith("+++ ")) {
      const nextPath = pathOf(raw.slice(4));
      if (nextPath !== "/dev/null") file.path = nextPath;
      file.meta.push(raw);
      continue;
    }
    const hunkHeader = REVIEW_HUNK_HEADER.exec(raw);
    if (hunkHeader !== null) {
      oldLine = Number(hunkHeader[1]);
      newLine = Number(hunkHeader[2]);
      hunk = { header: raw, lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (hunk === null) {
      if (mode === "lines" && raw !== "") file.meta.push(raw);
      continue;
    }
    if (rendered >= REVIEW_DIFF_LINE_CAP) {
      linesTruncated = true;
      continue;
    }
    rendered += 1;
    if (mode === "index") continue;
    if (raw.startsWith("+")) {
      hunk.lines.push({ kind: "addition", text: raw.slice(1), oldLine: null, newLine });
      newLine += 1;
    } else if (raw.startsWith("-")) {
      hunk.lines.push({ kind: "deletion", text: raw.slice(1), oldLine, newLine: null });
      oldLine += 1;
    } else if (raw.startsWith(" ")) {
      hunk.lines.push({ kind: "context", text: raw.slice(1), oldLine, newLine });
      oldLine += 1;
      newLine += 1;
    } else {
      hunk.lines.push({ kind: "meta", text: raw, oldLine: null, newLine: null });
    }
  }
  return { files, linesTruncated };
}

const diffFileHref = (runId: number, path: string): string => `/r/${Math.trunc(runId)}?fragment=diff-file&path=${encodeURIComponent(path)}`;

export type ResultFollowUps = { repo: string | null; checks: FollowUpCheck[]; testsTask: string | null; quick: boolean; full: boolean };

/** A result's follow-ups: checks run on its commit since it finished, and its tests task. */
export function followUpsFor(store: Store, evidenceRoot: string, run: Run, now: Date): ResultFollowUps | null {
  if (run.role !== "builder" || run.finishedAt === null || run.headRevision === null) return null;
  const repo = store.refById(run.taskRef)?.repo ?? null;
  const ledger = resultRowsOf(store)?.ledger.get(run.id);
  const tests = ledger ? ledger.filter(one => one["action"] === ADD_TESTS_ACTION).at(-1)
    : store.handle.prepare("SELECT outcome FROM action_ledger WHERE run_id = ? AND action = ? ORDER BY id DESC LIMIT 1").get(run.id, ADD_TESTS_ACTION);
  return { repo, checks: followUpChecksOf(store, run.id, now, evidenceRoot), testsTask: tests === undefined ? null : String(tests["outcome"]),
    quick: repo !== null && liveQuickCommand(store, repo) !== null, full: repo !== null && store.liveVerifyCommand(repo) !== null };
}

const FOLLOW_UP_WORDS: Record<FollowUpCheck["state"], string> = { waiting: "waiting for a builder", running: "running", passed: "passed", failed: "failed", "not-run": "didn't run" };

export function receiptStatusOf(view: CompletionReceiptView, review: ReviewFacts | null = view.review): DisplayStatus {
  return evidenceResultStatusOf(
    { runId: view.runId, role: view.role, outcome: view.outcome, verdict: view.verdict, reasons: view.reasons, accepted: view.accepted, recordComplete: view.recordComplete, review,
      ...(view.checks === undefined ? {} : { checks: view.checks }) },
    view.publication, view.facts.evidenceHealth,
  );
}

/** Older machine-checked results saved a mechanical sentence; say the same
 * facts in plain words (the version id stays, shortened). */
export function plainConclusionOf(conclusion: string): string {
  const prepared = /^Prepared candidate ([0-9a-f]{7,40}) was checked out by the machine; no agent ran\. (The branch already matched it\.|The sealed diff spans this task's base to that candidate\.)/.exec(conclusion);
  if (prepared === null) return conclusion;
  const rest = conclusion.slice(prepared[0].length).trim();
  return `Checked the prepared version ${prepared[1]!.slice(0, 7)}; no agent ran. ${prepared[2]!.startsWith("The branch") ? "The branch already matched it." : "The changes cover everything since the task started."}${rest === "" ? "" : ` ${rest}`}`;
}

const CHECK_EXCERPT_LINES = 12;

function personCheckItems(proof: ProofBundleView, patchText: string | null, shots: readonly ResultScreenshot[], runId: number): BrowserCheckItem[] {
  const rows = proof.matrix.filter(row => row.state === "manual-review");
  if (rows.length === 0) return proof.reasons.some(reason => manualReviewCriterionOf(reason) !== null)
    ? [{ id: "you-check", statement: "", words: personCheckWords(null), note: null, excerpts: [], shots: [] }] : [];
  const diff = patchText === null ? null : parseReviewDiff(patchText);
  const excerptOf = (file: ReviewDiffFile, cited: boolean): BrowserCheckItem["excerpts"][number] => {
    const changed = file.hunks.flatMap(hunk => hunk.lines).filter((line): line is ReviewDiffLine & { kind: "addition" | "deletion" } => line.kind === "addition" || line.kind === "deletion");
    return { path: file.path, cited, lines: changed.slice(0, CHECK_EXCERPT_LINES).map(line => ({ kind: line.kind, line: line.newLine ?? line.oldLine, text: line.text })), more: Math.max(0, changed.length - CHECK_EXCERPT_LINES) };
  };
  return rows.map(row => {
    const refs = row.answered ?? [];
    const paths = refs.filter(one => one.kind === "changed-path").map(one => one.ref);
    const files = diff === null ? [] : paths.length > 0 ? diff.files.filter(file => paths.includes(file.path)).map(file => excerptOf(file, true))
      : diff.files.slice(0, 1).map(file => excerptOf(file, false));
    const cited = refs.filter(one => one.kind === "screenshot").map(one => one.ref);
    const pictures = cited.length > 0 ? shots.filter(shot => cited.includes(shot.path)) : shots;
    const notes = refs.filter(one => one.kind === "manual-review").map(one => one.ref.trim()).filter(one => one !== "");
    return {
      id: row.id, statement: row.statement, words: personCheckWords(row.statement), note: notes.length === 0 ? null : notes.join(" "),
      excerpts: files.filter(one => one.lines.length > 0).slice(0, 3),
      shots: pictures.slice(0, 4).map(shot => ({ src: `/r/${runId}/evidence/${shot.artifactId}`, href: `/r/${runId}/evidence/${shot.artifactId}`, caption: shot.caption, ...(shot.sha256 === undefined ? {} : { image: { run: runId, artifact: shot.artifactId, sha256: shot.sha256 } }) })),
    };
  });
}

export function hardBlockerOf(assignment: AssignmentSnapshot | null | undefined): string | null {
  return assignment?.readiness?.blockers.find(one => one.key === "check-failed" || one.key === "high" || one.key === "review-final" || one.key === "review-standing")?.message ?? null;
}

export function needActionOf(assignment: AssignmentSnapshot | null, status: TaskStatus | null, csrf: string, returnTo: string,
  result?: { accepted: boolean; humanReview: boolean; run: number; action: string; rebuildable?: boolean; refuted?: boolean; exception?: boolean }): BrowserNeedAction | null {
  if (assignment === null || status === null || status.headline !== "Needs you" || status.need == null) return null;
  if (result !== undefined && hardBlockerOf(assignment) !== null) return null;
  const action = assignment.primaryAction;
  const task = taskLinkOf({ task: assignment.rootId });
  const rebuild = { href: null, confirm: null, rebuild: { action: `${task}/requeue` } };
  if (action?.code === "retry-task" && status.need.key === "rebuild" && csrf !== "") return { label: status.need.action.label, ...rebuild };
  if (result !== undefined) {
    const exception = result.refuted === true || (result.exception ?? !result.humanReview);
    if ((status.need.key === "review-result" || result.refuted === true) && !result.accepted && csrf !== "") return { label: exception ? "Accept with exception" : "Accept result", href: null, confirm: null,
      accept: { action: result.action, run: result.run, returnTo, note: exception ? "Why is this safe to accept?" : null } };
    const here = (action?.code === "open-result" || action?.code === "inspect-run") && action.target.runId === result.run;
    if (here && csrf !== "" && !result.accepted && result.humanReview) return { label: "Accept result", href: null, confirm: null, accept: { action: result.action, run: result.run, returnTo, note: null } };
    if (here && csrf !== "" && result.rebuildable === true) return { label: NEEDS.rebuild.action.label, ...rebuild };
    if (status.need.key === "review-result" || here) return null;
  }
  const confirm = action?.code === "recheck-stopped" && action.target.runId !== null && csrf !== ""
    ? { action: `${task}/recheck-stopped`, run: action.target.runId, returnTo } : null;
  return { label: status.need.action.label, href: assignmentActionHref(assignment) ?? task, confirm };
}

function conciseOutcomeOf(conclusion: string): string {
  const flat = oneLineOf(conclusion, 2_000);
  const sentence = /^[\s\S]*?[.!?](?=\s|$)/.exec(flat)?.[0] ?? flat;
  const bounded = sentence.length <= 140 ? sentence : `${sentence.slice(0, 140).replace(/\s+\S*$/, "")}…`;
  return bounded.trim();
}

export function runAgentWords(route: RouteStamp | null | undefined, run: DisplayRun): string | null {
  if (run.modelChange) return `${run.provider} · ${run.modelChange.line}`;
  if (route === null || route === undefined) return null;
  const role = route.phase === "plan" ? "planner" : route.phase === "build" ? "builder" : route.phase === "repair" ? "repair" : "reviewer";
  const how =
    route.chosen === "fallback"
      ? "the approved fallback"
      : route.chosen === "override"
        ? "chosen by an approver"
        : route.chosen === "pinned"
          ? "pinned"
          : route.chosen === "legacy"
            ? "from the approved profile"
            : "recommended";
  return `${route.provider}${route.model === null ? "" : ` · ${route.model}`} as the ${role} — ${how}`;
}

const EMPTY_AGENT_REPORT: AgentReport = Object.freeze({ decisions: [], assumptions: [], notDone: [], risks: [] }) as AgentReport;

function quotedNoteOf(note: string): string {
  const flat = note.replace(/\s+/g, " ").trim();
  return flat.length <= 280 ? flat : `${flat.slice(0, 279).trimEnd()}…`;
}

export function completionReceiptData(
  view: CompletionReceiptView,
  taskId: string,
  place: "task" | "chat",
  standing: DisplayStatus = receiptStatusOf(view),
  assignment: AssignmentSnapshot | null = null,
  headline = true,
): BrowserCompletionReceipt {
  const current = assignment?.receipt?.runId === view.runId ? assignment : null;
  const presentation = current === null ? null : assignmentPresentationOf(current);
  const status = presentation?.status ?? standing;
  const stored = receiptStatusOf(view, null);
  const inReview = REVIEW_TOKENS.has(status.token);
  const facts = view.facts;
  const shown = view.screenshots.filter(one => one.problem === null);
  const unavailable = view.screenshots.length - shown.length;
  const diffWords =
    view.diff === null || "problem" in view.diff
      ? "Change summary unavailable"
      : view.diff.fileCount === 0
        ? "No repository changes"
        : `${view.diff.fileCount} file${view.diff.fileCount === 1 ? "" : "s"} · +${view.diff.additions} −${view.diff.deletions}` +
          (view.diff.binaryCount > 0 ? ` · ${view.diff.binaryCount} binary` : "") +
          (view.diff.filesTruncated ? " · list shortened" : "");
  const criteriaWords =
    facts.checks === null
      ? "No requirements set"
      : `${facts.checks.passed}/${facts.checks.total} requirements met`;
  const attention = current === null ? [...facts.evidenceProblems, ...view.caveats] : [];
  const resultHref = status.token === "review-failed" ? reviewHref(taskId)
    : place === "chat" ? chatResultHref(taskId, view.runId, status.action?.kind === "open-review" ? "checks" : "summary")
    : statusActionHref(status, taskId, view.runId, view.publication?.prUrl ?? null) ?? `/r/${view.runId}`;
  const rawSummary = view.summary ?? (view.outcome === "no-change" ? "The agent found that no repository change was needed." : "The build finished without a concise handoff.");
  const shortSummary = conciseOutcomeOf(rawSummary);
  return {
    runId: view.runId,
    attributes: { "data-card-kind": "result-receipt", ...resultFactsAttributeMap(facts) },
    heading: receiptHeadingOf(view.outcome, view.publication, view.role),
    headline,
    statusToken: status.token,
    statusTone: status.tone,
    statusLabel: status.label,
    statusDetail: status.detail,
    report: view.report === null ? null
      : view.report.ok ? { state: "ok", title: view.report.title, summary: oneLineOf(view.report.summary, 240) }
      : { state: "problem", problem: view.report.problem },
    screenshots: view.report !== null ? [] : shown.slice(0, 4).map(shot => ({ artifactId: shot.artifactId, caption: shot.caption })),
    totalScreenshots: view.screenshots.length,
    unavailableScreenshots: unavailable,
    summary: shortSummary,
    fullSummary: view.summary !== null && view.summary !== conciseOutcomeOf(view.summary) ? view.summary : null,
    primaryHref: resultHref,
    primaryLabel: status.action?.label ?? "Open result",
    publicationFailedNote: view.publication?.state === "failed",
    caveats: attention.map(plainReasonWords),
    coverage: view.coverage.length === 0 ? null : { lines: [...view.coverage], secondary: current !== null || view.coverageSecondary },
    publicationState: facts.publicationState,
    publicationWords: facts.publicationWords,
    inReview,
    criteriaWords,
    criteriaSub: stored.tone === "problem" ? "agent-words" : stored.token === "agent-attested" ? "agent-unverified" : "approved-plan",
    diffWords,
    diffSub: facts.head === null ? "no commit recorded" : `head ${facts.head.slice(0, 7)} · ${facts.headSource ?? ""}`,
    secondaryLink: place === "task" ? { href: taskChatHref(taskId), label: "Discuss in chat →" } : { href: `/r/${view.runId}`, label: "Full build record →" },
    reviewHref: reviewHref(taskId),
  };
}

export type ResultDetail = {
  pullRequestTo?: string | null;
  publishing?: "pull-request" | "off" | "other";
  buildNowOnSendBack?: boolean;
  learningData?: BrowserResultLearning | null;
  skillTest?: boolean;
  rootId?: string;
  historyData?: BrowserFamilyHistory | null;
  taskId: string;
  run: DisplayRun;
  receipt: CompletionReceiptView;
  assignment?: AssignmentSnapshot | null;
  completeRefusal?: string | null;
  handoff: StructuredHandoffView | null;
  proof: ProofBundleView | null;
  terminal: TerminalDiffView | null;
  publication: Publication | null;
  ciFailing: boolean;
  files: (ReviewFileRow & { priority: ReviewPriority })[];
  outsideTouches: string[];
  fileAnchors: ReadonlyMap<string, string>;
  diffIndex: ReviewDiff | null;
  comments: DiffComment[];
  pastComments?: DiffComment[];
  unusableImageNotes?: readonly number[];
  reviewerFindings: DiffComment[];
  automaticReview?: BuildReviewView | null;
  revisions: { id: string; title: string; state: TaskState; approved: boolean; standing: string; tone: string }[];
  sourceDigest: string | null;
  route: RouteStamp | null;
  editor: { worktree: string } | null;
  signedCriteria: number;
  canAnnotate: boolean;
  landed?: boolean;
  followUps?: ResultFollowUps | null;
};

export type ResultPanelOptions = {
  place: "run" | "review" | "chat";
  tab: ResultTab;
  csrf: string;
  user: string;
  noted: boolean;
  requestToken: string;
  hrefFor: (tab: ResultTab) => string;
  returnTo: string;
  back: { href: string; label: string } | null;
  reviewRetry?: ReviewRetryState | null;
  headStatus?: boolean;
  action?: boolean;
  failed?: { reason?: string; line: string; evidence: string | null; link: { label: string; href: string } | null } | null;
  finishes?: boolean;
};

export function resultPanelData(detail: ResultDetail, o: ResultPanelOptions): BrowserResultPanel {
  const { run, receipt, proof, terminal, handoff } = detail;
  const facts = receipt.facts;
  const current = detail.assignment?.receipt?.runId === run.id ? detail.assignment : null;
  const followUps = detail.followUps ?? null;
  const resultLinks = {
    result: o.hrefFor("summary"),
    checks: o.hrefFor("checks"),
    pullRequest: `${taskHref(detail.rootId ?? detail.taskId)}#merge`,
    ...(followUps !== null && (followUps.quick || followUps.full) && o.csrf !== "" ? { runChecks: `${o.hrefFor("checks")}#follow-ups` } : {}),
  };
  const presentation = current == null
    ? null
    : assignmentPresentationOf(current, {
        additionalAttention: [...facts.evidenceProblems, ...receipt.caveats],
        ...(detail.publication === null ? {} : { pullRequest: pullRequestFactOf({ ...detail.publication, lastCheckState: detail.ciFailing ? "failing" : detail.publication.lastCheckState }) }),
        evidence: { damaged: facts.evidenceHealth.damaged, missing: facts.evidenceHealth.missing, shortened: facts.evidenceHealth.shortened },
        links: resultLinks,
      });
  const taskStatus = presentation?.taskStatus ?? null;
  const status = presentation?.status ?? resultHeadlineOf(receiptStatusOf(receipt));
  const stored = receiptStatusOf(receipt, null);
  const humanReview = manualReviewOnly(proof === null ? null : { ...proof, verdict: proof.verdict ?? "" });
  const need = needActionOf(current, taskStatus, o.csrf, o.returnTo, {
    accepted: proof?.accepted != null,
    humanReview,
    run: run.id,
    action: `${taskHref(detail.taskId)}/accept-proof`,
    refuted: proof?.verdict === "refuted",
    exception: current?.receipt == null ? !humanReview : owedAcceptance(current.receipt, current.readiness?.blockers ?? []) === "exception",
    rebuildable: proof?.accepted == null && proof?.verdict !== "verified" && proof?.verdict !== "attested" && !(detail.publication !== null && ["pushed", "opened"].includes(detail.publication.state)),
  });
  const directAssessment = proof?.matrix.some(row => row.assessment !== undefined) === true;
  const awaitingGoalReview = directAssessment && proof?.reasons.length === 1 && proof.reasons[0] === GOAL_ASSESSMENT_PENDING;
  const assessmentReasons = directAssessment
    ? new Set(proof!.matrix.flatMap(row => row.review ? [`${row.review.author} ${row.review.judgement === "contradicts" ? "contradicts" : "needs more evidence for"} criterion "${row.id}": ${row.review.note}`] : []))
    : new Set<string>();
  const physicalReasons = receipt.reasons.filter(reason => !assessmentReasons.has(reason));
  const runId = run.id;
  const shots = proof?.screenshots ?? [];
  const shown = shots.filter(one => one.problem === null);
  const unavailableShots = shots.filter(one => one.problem !== null);
  const stat = terminal?.stat ?? null;
  const statOk = stat !== null && !("problem" in stat);
  const patch = terminal?.patch ?? null;
  const patchOk = patch !== null && !("problem" in patch);
  const lead = resultLeadOf({ role: run.role, report: receipt.report !== null, screenshots: shown.length, diff: (patchOk && patch.text.trim() !== "") || (statOk && stat.fileCount > 0) });
  const tabHref = (tab: ResultTab): string => o.hrefFor(tab);

  const publication = detail.publication;
  const prUrl = publication === null ? null : safePrUrl(publication.prUrl);
  const attention: string[] = [];
  const missingVerdictNamed = o.headStatus !== false && status.token === "verification-needed" && receipt.verdict === null && receipt.reasons.length === 0;
  if (current == null && !humanReview && !awaitingGoalReview && (!directAssessment || physicalReasons.length > 0) && !missingVerdictNamed && stored.token !== "evidence-damaged" && (stored.tone === "problem" || stored.tone === "attention")) {
    attention.push(stored.token === "check-unreadable" || (receipt.verdict === "verified" && stored.token === "checks-failed") ? stored.detail : verificationExplanation(receipt.verdict, physicalReasons));
  }
  if (presentation !== null) attention.push(...presentation.attention.map(one => one.detail).filter(d => !assessmentReasons.has(d)));
  if (current == null) attention.push(...facts.evidenceProblems);
  if (detail.outsideTouches.length > 0) attention.push(`${detail.outsideTouches.length} changed file${detail.outsideTouches.length === 1 ? "" : "s"} outside the approved paths: ${detail.outsideTouches.join(", ")}.`);
  if (current == null) attention.push(...receipt.caveats.filter(caveat => !historicalAssessmentReason(caveat) && !attention.some(problem => problem.includes(caveat))));
  attention.push(...(handoff?.followUps ?? []).map(one => `Follow-up: ${one}`));
  const automatic = detail.automaticReview ?? null;
  if (automatic !== null && (automatic.state === "not-reviewed" || automatic.sentBackAs === null)) {
    const reviewed = [...(automatic.state === "not-reviewed" ? [notReviewedWords(automatic.reason)] : automatic.reason?.startsWith(UNCONFIRMED_PREFIX) === true ? [automatic.reason] : []), ...automatic.high.map(one => `Review: ${findingWords(one)}`)];
    for (const line of reviewed) if (!attention.includes(line)) attention.push(line);
  }
  if (publication !== null && publication.state === "failed" && taskStatus === null) {
    attention.push(`Publication failed after ${publication.attempts} attempt${publication.attempts === 1 ? "" : "s"}${publication.lastError === null ? "" : ` — ${oneLineOf(publication.lastError, 200)}`}. No pull request or merge is recorded.`);
  }
  if (detail.ciFailing && publication !== null && taskStatus === null) attention.push(`CI is failing on PR #${publication.prNumber} at the last check.`);

  const personChecks = proof === null || proof.accepted !== null || detail.landed === true || (detail.assignment?.state === "complete" && detail.assignment.completion?.person !== undefined)
    ? []
    : [
        ...proof.matrix.filter(row => row.state === "manual-review").map(row => personCheckWords(row.statement)),
        ...(proof.matrix.length > 0 ? [] : proof.reasons.filter(reason => manualReviewCriterionOf(reason) !== null).map(() => personCheckWords(null))),
      ];
  const acceptable = personChecks.length > 0 && humanReview && o.csrf !== "" && (current != null || detail.assignment == null);
  const youCheck: BrowserResultPanel["youCheck"] = personChecks.length === 0 ? null : {
    lines: [...new Set(personChecks)],
    items: personCheckItems(proof!, patchOk ? patch.text : null, shown, runId),
    accept: acceptable && need?.accept == null ? { action: `${taskHref(detail.taskId)}/accept-proof`, run: run.id, returnTo: o.returnTo } : null,
  };
  const conclusion = plainConclusionOf(receipt.summary ?? (run.outcome === "no-change" ? "The agent found that no repository change was needed." : "The build finished without a concise handoff."));
  const outcome = conciseOutcomeOf(conclusion);
  const report = receipt.report;
  const evidenceSources = [
    ...(report !== null ? [report.ok ? `verified report${report.truncated ? " (shortened)" : ""}` : "report (unverifiable)"] : []),
    ...(patch !== null ? [patchOk ? `saved diff${patch.truncated ? " (shortened)" : ""}` : "diff (can't be checked)"] : []),
    ...(proof === null ? [] : proof.proofProblem !== null ? ["agent report (unreadable)"] : proof.proof !== null ? ["agent report"] : []),
    ...(proof?.checkLog !== null && proof?.checkLog !== undefined ? [proof.checkLog.problem !== null ? "check log (unverifiable)" : `check log${proof.checkLog.truncated ? " (shortened)" : ""}`] : []),
    ...(shots.length > 0 ? [`${shown.length} validated screenshot${shown.length === 1 ? "" : "s"}${unavailableShots.length > 0 ? `, ${unavailableShots.length} unavailable` : ""}`] : []),
  ];
  const agent = runAgentWords(detail.route, run);
  const tabCounts: Record<ResultTab, string> = {
    summary: "",
    changes: statOk ? (stat.fileCount === 0 ? "none" : `${stat.fileCount} file${stat.fileCount === 1 ? "" : "s"}`) : terminal === null ? "none" : "",
    checks: "",
  };
  const heading = receiptHeadingOf(run.outcome, receipt.publication, run.role);
  const storedLinkText = (what: string, truncated: boolean) =>
    truncated ? `Download the stored part of the ${what} (shortened at storage — not the full ${what})` : `Download the ${what}`;
  const detailLinks: { label: string; href: string }[] = [];
  if (o.place !== "run") detailLinks.push({ label: "Full build record →", href: `/r/${runId}` });
  if (o.place !== "review") detailLinks.push({ label: "Open result →", href: reviewHref(detail.taskId) });
  if (o.place !== "chat") detailLinks.push({ label: "Discuss in chat →", href: taskChatHref(detail.rootId ?? detail.taskId) });
  detailLinks.push({ label: "Task overview →", href: taskHref(detail.rootId ?? detail.taskId) });
  const summaryData: BrowserResultSummaryView = {
    lead,
    report: lead !== "report" ? null
      : report === null ? { state: "missing" }
      : !report.ok ? { state: "problem", problem: report.problem }
      : {
          state: "ok",
          title: report.title,
          artifactId: report.artifactId,
          truncated: report.truncated,
          document: report.document,
          followUps: report.followUps,
          taskHref: taskHref(detail.rootId ?? detail.taskId),
          items: [...report.items],
          shots: report.shots.map(s => ({ file: s.file, artifactId: s.artifactId, caption: s.caption, problem: s.problem })),
        },
    screenshots: lead !== "screenshots" ? [] : shown.map(shot => ({
      artifactId: shot.artifactId,
      caption: shot.caption,
      ...(shot.sha256 === undefined ? {} : { sha256: shot.sha256 }),
      commentable: detail.canAnnotate && o.csrf !== "" && shot.sha256 !== undefined,
    })),
    unavailableShots: unavailableShots.map(one => ({ path: one.path, problem: one.problem ?? "" })),
    filesLead: lead !== "changes" ? null : {
      paths: detail.files.slice(0, 6).map(one => one.path),
      more: Math.max(0, detail.files.length - 6),
      changesHref: tabHref("changes"),
    },
    noChangeNote: lead === "summary" && run.outcome === "no-change"
      ? `The agent found that no repository change was needed${statOk && stat.fileCount === 0 ? "; the saved diff is empty" : ""}.`
      : null,
    agentAccount: conclusion === outcome && (handoff === null || (handoff.changes.length === 0 && handoff.verification.length === 0))
      && (proof?.proof == null || proof.proof.caveats.length === 0)
      ? null
      : {
          conclusion: conclusion !== outcome ? conclusion : null,
          changes: handoff === null ? [] : [...handoff.changes],
          verification: handoff === null ? [] : [...handoff.verification],
          reportNotes: proof?.proof == null ? [] : [...proof.proof.caveats],
        },
    followUps: automatic === null ? [] : automatic.followUps.map((one, index) => ({
      severity: one.severity === "MEDIUM" ? "Medium" : "Low",
      file: one.file,
      line: one.line,
      scenario: one.scenario,
      sendAction: o.csrf === "" ? null : `${taskHref(detail.taskId)}/follow-through`,
      pointer: `${automatic.run}:${automatic.high.length + index + 1}`,
    })),
    details: {
      runId,
      runner: run.runner ?? "",
      provider: run.provider,
      agent,
      finishedAt: run.finishedAt,
      base: facts.base,
      head: facts.head,
      headSource: facts.headSource,
      evidenceSources,
      publication: {
        state: facts.publicationState,
        words: facts.publicationWords,
        prNumber: publication?.prNumber ?? null,
        prUrl,
        ciState: detail.ciFailing ? "failing" : (publication?.lastCheckState ?? "none"),
        lastCheckAt: publication?.lastCheckAt ?? null,
        ciFailing: detail.ciFailing,
      },
      links: detailLinks,
    },
  };
  // The sealed file index already supplies the anchors, counts and truncation
  // warning. Only a direct Changes link needs lines in the document.
  const parsedDiff = o.tab === "changes" && patchOk ? parseReviewDiff(patch.text) : detail.diffIndex;
  const parsedStructuredDiff = parsedDiff !== null && parsedDiff.files.some(file => file.hunks.length > 0);
  const diffStats = statOk ? new Map(stat.files.map(one => [one.path, one] as const)) : new Map();
  const changesData: BrowserResultChangesView = {
    noTerminal: terminal === null,
    scout: run.role === "scout",
    stat: stat === null ? null : !statOk ? { problem: stat.problem } : {
      baseShort: stat.base.slice(0, 7),
      headShort: stat.head.slice(0, 7),
      fileCount: stat.fileCount,
      additions: stat.additions,
      deletions: stat.deletions,
      binaryCount: stat.binaryCount,
      filesTruncated: stat.filesTruncated,
    },
    outsideTouches: [...detail.outsideTouches],
    files: detail.files.map(file => ({
      path: file.path,
      additions: file.additions,
      deletions: file.deletions,
      renamedFrom: file.renamedFrom,
      anchor: file.anchor,
      editorHref: detail.editor === null ? null : editorFileHref(detail.editor.worktree, file.path),
      outsideTouches: file.outsideTouches,
      cited: file.cited,
      priorityBand: file.priority.band,
      priorityReasons: [...file.priority.reasons],
    })),
    canAnnotate: detail.canAnnotate,
    hasEditorLinks: detail.editor !== null,
    diff: terminal === null || patch === null ? { kind: "none" }
      : !patchOk ? { kind: "problem", problem: patch.problem }
      : patch.text.trim() === "" ? { kind: "empty" }
      : !parsedStructuredDiff || parsedDiff === null ? {
          kind: "raw",
          text: o.tab === "changes" ? patch.text : null,
          truncated: patch.truncated,
          downloadHref: `/r/${runId}/evidence/${patch.artifactId}`,
          downloadLabel: storedLinkText("diff", patch.truncated),
        }
      : {
          kind: "files",
          files: parsedDiff.files.map((one, fileIndex) => {
            const counts = diffStats.get(one.path);
            const isLazy = (o.tab !== "changes" || fileIndex > 0) && one.hunks.length > 0;
            return {
              path: one.path,
              oldPath: one.oldPath,
              anchor: detail.fileAnchors.get(one.path) ?? null,
              additions: counts?.additions ?? null,
              deletions: counts?.deletions ?? null,
              lazyHref: isLazy ? diffFileHref(runId, one.path) : null,
              hunks: isLazy ? [] : one.hunks,
            };
          }),
          commentable: detail.canAnnotate,
          patchTruncated: patch.truncated,
          linesTruncated: parsedDiff.linesTruncated,
          downloadHref: `/r/${runId}/evidence/${patch.artifactId}`,
          downloadLabel: storedLinkText("diff", patch.truncated),
        },
  };
  const reviewerFindingData = (one: DiffComment) => ({
    severity: one.severity ?? "note",
    isProblem: one.severity === "problem",
    path: one.path,
    line: one.line,
    note: one.note,
    author: one.author,
    canRequestChange: !isRevisionFeedback(one) && detail.canAnnotate && o.csrf !== "",
  });
  const checkKinds: Record<CriterionEvidenceRef["kind"], string> = {
    check: "Checks", "changed-path": "Changed files", screenshot: "Screenshots", "manual-review": "You check",
  };
  const releaseCheckBacking = current?.receipt == null ? undefined : checkBackingOf(current.receipt.checks);
  const verdictShown = proof === null ? undefined : current?.receipt != null ? receiptChecksOf(current.receipt) : receipt.checks === undefined ? undefined : approvedCheckOf(proof.verdict, proof.reasons, receipt.checks);
  const verdictUnreadNow = proof !== null && proof.verdict === "verified" && verdictShown !== undefined && verdictShown?.status !== "passed" && !humanReview;
  const covData = proof !== null && proof.matrix.some(row => row.review != null || row.assessment !== undefined) ? semanticCoverage(proof.matrix, proof.qualityMode) : null;
  const screenshotRequiredFlag = proof !== null && proof.matrix.some(one => one.requiredEvidence.includes("screenshot"));
  const checksData: BrowserResultChecksView = {
    previousAssessment: proof === null ? detail.reviewerFindings.map(reviewerFindingData) : [],
    noChangeNoDirect: run.outcome === "no-change" && !directAssessment,
    hasProof: proof !== null,
    verdictLine: proof === null ? null
      : proof.verdict !== null && !directAssessment
        ? {
            token: dispatchStatusToken(proof.verdict),
            words: humanReview ? "At completion: Human review required for the requirements below." : verdictUnreadNow ? completionWords(proof.verdict, proof.reasons, verdictShown) : `At completion: ${verificationExplanation(proof.verdict, proof.reasons)}`,
            checkNow: verdictUnreadNow ? (approvedCheckStateOf(verdictShown) ?? "unreadable") : null,
          }
        : proof.verdict === null && run.outcome !== "no-change"
          ? { token: "none", words: "No verification result is available for this build.", checkNow: null }
          : null,
    acceptedLine: proof?.accepted == null ? null : { humanReview, by: proof.accepted.by, at: proof.accepted.at, note: proof.accepted.note },
    signedCriteriaCount: detail.signedCriteria,
    matrix: proof === null ? [] : proof.matrix.map(row => {
      const state = row.state;
      const awaitingAssessment = row.assessment?.evidenceState === "pass" && row.review === null;
      const confirmed = row.assessment !== undefined && state === "pass";
      const label = requirementWordOf(row, proof.verdict, releaseCheckBacking);
      const badgeClass = label === "Met" ? "badge-done" : label === "You check" ? "badge-manual-review" : "badge-note";
      const detailLines = row.detail.filter(line => !(row.assessment && row.review && line === `${row.review.author} ${row.review.judgement === "contradicts" ? "contradicts" : "needs more evidence for"} criterion "${row.id}": ${row.review.note}`) && !(state === "manual-review" && /^criterion "[^"\n]+" requires manual-review evidence — an operator must accept it before this can verify$/.test(line)));
      const review = row.review;
      const coverage = row.coverage;
      const answered = row.answered ?? [];
      return {
        id: row.id,
        statement: row.statement,
        state,
        label,
        badgeClass,
        awaitingAssessment,
        confirmed,
        upheldOnly: review?.judgement === "upholds" && !confirmed,
        detail: detailLines,
        review: review === null ? null : { judgement: review.judgement, note: review.note, author: review.author },
        coverage: coverage === undefined ? null : { state: coverage.state, gaps: [...coverage.gaps], ...(coverage.priorSupport === undefined ? {} : { priorSupport: coverage.priorSupport }), words: coverageStateWords(coverage), ...(coverage.assets === undefined ? {} : { assets: coverage.assets }) },
        requiredLabels: row.requiredEvidence.map(kind => checkKinds[kind]).join(", ") || "Nothing named",
        answered: Object.entries(checkKinds).flatMap(([kind, kindLabel]) => {
          const refs = answered.filter(one => one.kind === kind);
          if (refs.length === 0) return [];
          return [{
            kindLabel,
            refs: refs.map(ref => {
              const anchor = ref.kind === "changed-path" ? (detail.fileAnchors.get(ref.ref) ?? null) : null;
              const artifactId = anchor !== null ? null : (proof.matrixLinks?.get(`${ref.kind}:${ref.ref}`) ?? (ref.kind === "changed-path" ? proof.matrixLinks?.get("changed-path:*") : undefined) ?? null);
              return { ref: ref.ref, anchor, artifactId };
            }),
          }];
        }),
      };
    }),
    semanticCoverage: covData === null ? null : {
      satisfied: covData.satisfied === true ? "satisfied" : covData.satisfied === null ? "unsettled" : "unsatisfied",
      policy: covData.policy,
      upheldCount: covData.upheld.length,
      total: covData.total,
    },
    reviewConflict: proof !== null && reviewConflict(proof.matrix, proof.machineVerdict, proof.verdict),
    repairChain: proof?.repairChain ?? null,
    reviewerFindings: proof === null ? [] : detail.reviewerFindings.map(reviewerFindingData),
    proofProblem: proof?.proofProblem ?? null,
    checkLog: proof === null ? null
      : proof.checkLog === null ? { state: "none", off: current?.receipt?.checks.level === "off" }
      : proof.checkLog.problem !== null ? { state: "damaged", problem: proof.checkLog.problem }
      : {
          state: "ok",
          truncated: proof.checkLog.truncated,
          bytesStored: proof.checkLog.bytesStored,
          bytesOriginal: proof.checkLog.bytesOriginal,
          lines: proof.checkLog.text.split("\n"),
          downloadHref: `/r/${runId}/evidence/${proof.checkLog.artifactId}`,
          downloadLabel: storedLinkText("check log", proof.checkLog.truncated),
        },
    agentChecks: proof === null ? null : {
      hideWhenEmpty: directAssessment,
      items: (proof.proof?.checks ?? []).map(one => ({ command: one.command, exitCode: one.exitCode, summary: one.summary })),
    },
    screenshots: proof === null ? null : {
      hideWhenEmpty: directAssessment && !screenshotRequiredFlag,
      required: screenshotRequiredFlag,
      leadIsScreenshots: lead === "screenshots",
      totalCount: shots.length,
      shownCount: shown.length,
      unavailableCount: unavailableShots.length,
      shown: shown.map(shot => ({
        artifactId: shot.artifactId,
        caption: shot.caption,
        ...(shot.sha256 === undefined ? {} : { sha256: shot.sha256 }),
        commentable: detail.canAnnotate && o.csrf !== "" && shot.sha256 !== undefined,
      })),
    },
    caveats: proof === null ? null : { hideWhenEmpty: directAssessment, items: [...receipt.caveats] },
    followUps: followUps !== null && run.role === "builder" ? (() => {
      const canCheck = followUps.quick || followUps.full;
      const batchHow = (one: FollowUpCheck): string => {
        const peers = one.batch?.members.filter(member => member.run !== runId).map(member => member.task) ?? [];
        return one.batch?.mode === "together" && peers.length > 0 ? ` together with ${peers.join(", ")}`
          : one.batch?.mode === "split" ? " on its own after its batch failed" : one.batch?.mode === "conflict" ? " on its own (it conflicted with another result)" : "";
      };
      return {
        checks: followUps.checks.map(one => ({
          state: one.state,
          text: `${CHECK_LEVEL_WORDS[one.level]} checks ${one.why === "batch" && one.state === "waiting" ? "waiting to check with other results" : FOLLOW_UP_WORDS[one.state]}${batchHow(one)}${one.exitCode === null || one.state === "passed" ? "" : ` (exit ${one.exitCode})`}`,
          batchMode: one.why === "batch" ? (one.batch?.mode ?? "waiting") : null,
          commitShort: (one.tested ?? one.head).slice(0, 7),
          meta: `${one.why === "pull-request" ? "for the pull request" : one.why === "batch" ? "batch check" : one.actor}${one.note === null ? "" : ` · ${one.note}`}`,
          logHref: one.logArtifactId === null ? null : `/r/${runId}/evidence/${one.logArtifactId}`,
        })),
        quick: followUps.quick,
        full: followUps.full,
        canAct: canCheck && o.csrf !== "",
        action: `/r/${runId}/checks`,
        returnTo: o.returnTo,
        testsTask: followUps.testsTask,
        addTestsAction: followUps.testsTask === null && o.csrf !== "" ? `/r/${runId}/add-tests` : null,
        setupHref: !canCheck && followUps.repo !== null ? `/settings/checks?repo=${encodeURIComponent(followUps.repo)}` : null,
      };
    })() : null,
    agentOwnAccount: !directAssessment && handoff !== null ? [...handoff.verification] : [],
    reviewRetry: o.reviewRetry == null || o.reviewRetry.state === "unrequested" ? null : {
      state: o.reviewRetry.state,
      attempts: o.reviewRetry.attempts.map(one => ({ attempt: one.attempt, outcome: one.outcome, runId: one.runId, reason: one.reason })),
    },
  };
  const commentData = (one: DiffComment): BrowserResultRequestComment => {
    const shot = one.image == null ? undefined : shots.find(s => s.artifactId === one.image!.artifact && s.sha256 === one.image!.sha256 && one.image!.run === runId && s.problem === null);
    const dropAction = one.image != null && o.csrf !== "" && (detail.unusableImageNotes ?? []).includes(one.id) ? `/r/${runId}/comment` : null;
    return {
      id: one.id,
      path: one.path,
      line: one.line,
      editorHref: one.path === null || detail.editor === null ? null : editorFileHref(detail.editor.worktree, one.path, one.line),
      note: one.note,
      author: one.author,
      createdAt: one.createdAt,
      image: one.image == null ? null : {
        run: runId,
        artifact: one.image.artifact,
        caption: shot === undefined ? null : shot.caption,
        dropAction,
        dropTab: o.tab,
        returnTo: o.returnTo,
      },
    };
  };
  const requestData: BrowserResultRequest | null = detail.skillTest || detail.landed === true ? null : {
    runId,
    comments: detail.comments.map(commentData),
    reviseFromComments: detail.comments.length > 0 && o.csrf !== "" && !detail.canAnnotate ? {
      action: `/r/${runId}/revise`,
      buildNow: detail.buildNowOnSendBack === true,
      batch: revisionBatchOf(detail.comments),
      source: revisionSourceOf(detail.sourceDigest),
      returnTo: o.returnTo,
    } : null,
    pastComments: (detail.pastComments ?? []).map(commentData),
    revisions: detail.revisions.map(one => ({ id: one.id, title: one.title, approved: one.approved, standing: one.standing, tone: one.tone })),
    availability: o.csrf === "" ? "signed-out" : !detail.canAnnotate ? (terminal === null ? "no-diff" : "unverified-diff") : "ok",
    chatHref: taskChatHref(detail.rootId ?? detail.taskId),
    form: o.csrf !== "" && detail.canAnnotate ? {
      action: `/r/${runId}/comment`,
      batch: revisionBatchOf(detail.comments),
      source: revisionSourceOf(detail.sourceDigest),
      recordedKeys: [...detail.comments, ...(detail.pastComments ?? [])].filter(one => one.sourceKey?.startsWith(`review:${o.user}:`)).map(one => one.sourceKey!.slice(`review:${o.user}:`.length)).join(","),
      noteMaxLength: LIMITS.note,
      noted: o.noted,
      buildNowOnSendBack: detail.buildNowOnSendBack === true,
      returnTo: o.returnTo,
      tab: o.tab,
      requestToken: o.requestToken,
    } : null,
  };
  return {
    attributes: { "data-result-panel": "", "data-result-place": o.place, "data-result-lead": lead, "data-result-task": detail.rootId ?? detail.taskId, "data-result-version": detail.taskId, "data-result-user": o.user, ...resultFactsAttributeMap(facts) },
    back: o.back,
    failed: o.failed ?? null,
    showHeadStatus: o.headStatus !== false,
    showPanelAction: o.action !== false,
    headVerdict: {
      hasCurrentOutcome: !(current == null || (o.place === "review" && (current.state === "ready-to-check" || current.state === "complete"))),
      statusToken: status.token,
      status: taskStatus,
    },
    heading,
    outcome,
    status: taskStatus,
    reviewHistory: REVIEW_TOKENS.has(status.token) ? status.detail : null,
    attention: attention.filter(one => !shortenedMaterialReason(one)).map(plainReasonWords),
    youCheck,
    requirements: proof === null || proof.verdict === "refuted" ? null : requirementsOf(proof.matrix),
    limits: attention.filter(one => shortenedMaterialReason(one)),
    tabs: RESULT_TABS.map(tab => ({ key: tab.key, label: tab.key === "checks" && proof?.matrix.some(row => row.assessment !== undefined) ? "Requirements" : tab.label, count: tabCounts[tab.key], href: o.hrefFor(tab.key), active: tab.key === o.tab })),
    summary: summaryData,
    changes: changesData,
    checks: checksData,
    history: detail.historyData ?? null,
    learning: detail.learningData ?? null,
    request: requestData,
    canRequest: detail.canAnnotate && o.csrf !== "" && detail.landed !== true,
    sendBack: detail.skillTest || !detail.canAnnotate || o.csrf === "" || detail.landed === true ? null
      : { action: `/r/${runId}/comment`, batch: revisionBatchOf(detail.comments), source: revisionSourceOf(detail.sourceDigest), request: o.requestToken, buildNow: detail.buildNowOnSendBack === true },
    need,
    requestQuiet: detail.canAnnotate && o.csrf !== "" && detail.comments.length === 0 && (detail.pastComments?.length ?? 0) === 0 && detail.revisions.length === 0,
  };
}

export type ReviewCockpitView = {
  efficiency?: RunEfficiency | null;
  network?: RunNetworkRecord | null;
  timing?: import("./latency-timeline.js").TimingView | null;
  checkAccess?: CheckAccess;
  checkRan?: string | null;
  taskId: string;
  title: string;
  repo: string | null;
  completedAt: string;
  historyProblem: string | null;
  priority: ReviewPriority;
  assignment: AssignmentSnapshot | null;
  intent: {
    goal: string;
    outOfScope: string | null;
    touches: string[];
    acceptance: AcceptanceCriterion[];
    approval: ReturnType<typeof approvalOf>;
    approvedBy: string | null;
  } | null;
  plan: { revision: number; sha256: string; approach: string | null } | null;
  run: {
    id: number;
    role: string;
    outcome: string | null;
    runner: string;
    provider: string;
    model: string | null;
    finishedAt: string | null;
    branch: string | null;
    headRevision: string | null;
    ranMinutes: number | null;
    cost: string;
    summary: string | null;
  } | null;
  detail: ResultDetail | null;
  reviewRetry: ReviewRetryState | null;
  retryBuildReview?: { passKind: "primary" | "final"; attempts: number; cap: number } | null;
  review: ReviewFacts | null;
  notes: { id: number; author: string; note: string; createdAt: string }[];
  youSaid?: TypedNote[];
  demo?: boolean;
  failure?: (FailureExplanation & { reason?: string; retry: { action: string; note: string; pins?: { run: number; digest: string } | null } | null; acceptAnyway?: { action: string; run: number } | null }) | null;
};

function cockpitStatusOf(view: ReviewCockpitView): DisplayStatus {
  if (view.run === null || view.detail === null) return view.assignment === null ? resultHeadlineOf(resultStatusOf(null, null)) : assignmentPresentationOf(view.assignment).status;
  const receiptStatus = receiptStatusOf(view.detail.receipt);
  if (view.assignment !== null) return assignmentStatusOf(assignmentWithEvidence(view.assignment, receiptStatus, view.run.id));
  return resultHeadlineOf(receiptStatus);
}

/** Where a result is shown: the review list, a task page's Result section (`base` its address, query begun; the view
 * is `section=`), or its build's own record page (`/r/N?record=1`, the view is `tab=`). */
export type ResultHost = { kind: "review" } | { kind: "task"; base: string; alone?: boolean } | { kind: "run" };

function reviewNextActionOf(view: ReviewCockpitView, csrf: string, back?: string): { kind: string; title: string; detail: string; control: BrowserResultNextControl } | null {
  const run = view.run;
  const detail = view.detail;
  if (run === null || detail === null) {
    return {
      kind: "inspect-task",
      title: "No build to review",
      detail: "This task was accepted without a build record.",
      control: { kind: "link", label: "Open the task", href: taskHref(view.taskId) },
    };
  }
  if (detail.ciFailing && csrf !== "") {
    return {
      kind: "draft-repair",
      title: "CI is failing on its pull request",
      detail: `Toolroll confirmed the failure. ${SEND_BACK_PUBLISHED}`,
      control: { kind: "post", action: `/r/${run.id}/draft-repair`, label: "Send back", fields: {} },
    };
  }
  if (detail.comments.length > 0 && csrf !== "") {
    return {
      kind: "revise",
      title: `${detail.comments.length} note${detail.comments.length === 1 ? "" : "s"} ready`,
      detail: SEND_BACK_UNPUBLISHED,
      control: {
        kind: "post",
        action: `/r/${run.id}/revise`,
        label: "Send back",
        fields: { batch: revisionBatchOf(detail.comments), source: revisionSourceOf(detail.sourceDigest) },
        returnTo: back ?? reviewHref(view.taskId),
      },
    };
  }
  return null;
}

export function reviewCockpitDetailData(
  view: ReviewCockpitView,
  csrf: string,
  noted: boolean,
  canRetryReview: boolean,
  tab: ResultTab,
  user: string,
  host: ResultHost = { kind: "review" },
): NonNullable<BrowserResultView["selected"]> {
  const run = view.run;
  const proof = view.detail?.proof ?? null;
  const accepted = proof?.accepted !== null && proof?.accepted !== undefined;
  const status = cockpitStatusOf(view);
  const intent = view.intent;
  const intentView: BrowserResultIntent | null = intent === null ? null : {
    approval: intent.approval.approved
      ? `Approved by ${intent.approvedBy ?? "an approver"}`
      : intent.approval.reason === "changed"
        ? "Edited after approval. The words below are the current plan, not the approved one."
        : "Never approved. The result was built without an approved plan.",
    approvedAt: intent.approval.approved ? intent.approval.at ?? null : null,
    goal: intent.goal,
    outOfScope: intent.outOfScope,
    touches: [...intent.touches],
    plan: view.plan === null ? null : { revision: view.plan.revision, shaShort: view.plan.sha256.slice(0, 7), approach: view.plan.approach },
  };
  const selected: NonNullable<BrowserResultView["selected"]> = {
    taskId: view.taskId,
    title: view.title,
    project: view.repo === null ? null : projectName(view.repo),
    build: run === null ? null : run.id,
    taskHref: taskHref(view.taskId),
    chatHref: taskChatHref(view.taskId),
    status: { label: status.label, tone: status.tone, token: status.token },
    problem: view.detail === null ? view.historyProblem : null,
    next: reviewNextActionOf(view, csrf, host.kind === "task" && run !== null ? `${host.base}&run=${run.id}` : host.kind === "run" && run !== null ? `/r/${run.id}?record=1` : undefined),
    complete: null,
    decision: null,
    checks: null,
    intent: intentView,
    noRun: null,
    panel: null,
    notes: view.notes.map(one => ({ author: one.author, at: one.createdAt, note: one.note })),
    agentReport: run === null || view.detail === null ? null : view.detail.handoff?.report ?? EMPTY_AGENT_REPORT,
    selfCheck: run === null || view.detail === null ? null : view.detail.handoff?.selfCheck ?? null,
    youSaid: (view.youSaid ?? []).map(one => ({
      kind: one.kind,
      author: one.author,
      you: one.author === user,
      at: one.at,
      note: quotedNoteOf(one.note),
      question: one.question === null ? null : quotedNoteOf(one.question),
    })),
    efficiency: view.efficiency && view.detail?.run.modelChange
      ? { ...view.efficiency, usage: { ...view.efficiency.usage, model: view.detail.run.modelChange.reportedModel ?? null } }
      : view.efficiency ?? null,
    network: view.network ?? null,
    timing: view.timing ?? null,
    acts: { primary: null, secondary: null, line: null },
    runChecks: null,
    mismatch: null,
    record: run === null ? null : {
      build: run.id,
      href: `/r/${run.id}?record=1`,
      facts: [
        { label: "Agent", value: [run.provider, view.detail?.run.modelChange?.line ?? run.model].filter(Boolean).join(" · ") },
        { label: "Builder", value: run.runner },
        ...(view.checkRan === undefined || view.checkRan === null ? [] : [{ label: "Checks", value: view.checkRan }]),
        ...(run.branch === null ? [] : [{ label: "Branch", value: run.branch }]),
        ...(run.finishedAt === null ? [] : [{ label: "Finished", value: when(run.finishedAt) }]),
        ...(run.ranMinutes === null ? [] : [{ label: "Ran", value: `${run.ranMinutes} min` }]),
      ],
    },
  };
  if (run === null || view.detail === null) {
    return { ...selected, noRun: "This task has no finished build record, so there are no captured changes or checks to review." };
  }
  const at = (section: ResultTab = "summary"): string =>
    host.kind === "task" ? `${host.base}&run=${run.id}${section === "summary" ? "" : `&section=${section}`}`
    : host.kind === "run" ? `/r/${run.id}?record=1${section === "summary" ? "" : `&tab=${section}`}`
    : taskLinkOf({ task: view.taskId, run: run.id, section });
  const assignment = view.assignment === null ? null : assignmentWithEvidence(view.assignment, receiptStatusOf(view.detail.receipt), run.id);
  const saved = assignment?.receipt?.checks;
  const checks = saved === undefined || assignment?.receipt == null ? undefined : { ...saved, ...receiptChecksOf(assignment.receipt), detail: saved.detail };
  const own = taskLinkOf({ task: view.taskId, run: run.id });
  const ownOr = (href: string): string | null => href === own || /^[&#]/.test(href.slice(own.length)) && href.startsWith(own) ? href.slice(own.length) : null;
  const failure = view.failure == null ? null : {
    ...(view.failure.reason === undefined ? {} : { reason: view.failure.reason }),
    line: view.failure.line,
    evidence: view.failure.evidence,
    suggestion: view.failure.suggestion,
    retry: view.failure.retry,
    link: view.failure.link === null || (ownOr(view.failure.link.href) !== null && !view.failure.link.href.includes("#"))
      ? null
      : host.kind === "task" && ownOr(view.failure.link.href)?.startsWith("&section=") === true
        ? { ...view.failure.link, href: `${host.base}&run=${run.id}${ownOr(view.failure.link.href)!}` }
        : host.kind === "run" && ownOr(view.failure.link.href)?.startsWith("&section=") === true
        ? { ...view.failure.link, href: `/r/${run.id}?record=1${ownOr(view.failure.link.href)!.replace(/^&section=/, "&tab=")}` }
        : view.failure.link,
    ...(view.failure.acceptAnyway == null ? {} : { acceptAnyway: { ...view.failure.acceptAnyway, returnTo: at() } }),
  };
  const panelData = resultPanelData(view.detail, {
    ...(host.kind === "task" && host.alone === true && failure !== null ? { failed: { ...(failure.reason === undefined ? {} : { reason: failure.reason }), line: failure.line, evidence: failure.evidence, link: failure.link } } : {}),
    place: host.kind === "run" ? "run" : "review",
    tab,
    csrf,
    user,
    noted,
    requestToken: createHash("sha256").update(`${view.taskId}:${run.id}:${user}`).digest("hex").slice(0, 32),
    hrefFor: one => at(one),
    returnTo: at(),
    back: null,
    reviewRetry: view.reviewRetry,
    headStatus: false,
    action: false,
  });
  if (host.kind === "task") panelData.attributes = { ...panelData.attributes, "data-result-param": "section" };

  const hardStop = hardBlockerOf(assignment) ?? view.detail.completeRefusal ?? null;
  const blocked = hardStop ?? cantAcceptYetOf(proof?.verdict ?? null, proof?.reasons ?? [], accepted);
  const youCheck = panelData.youCheck;
  const shared = accepted || assignment?.receipt == null ? null : owedAcceptance(assignment.receipt, assignment.readiness?.blockers ?? []);
  const owed = accepted ? null
    : youCheck?.accept != null || shared === "person-check" ? { note: null }
    : shared === "exception" || blocked === WORKSPACE_ACCEPT_NEEDS_REASON ? { note: "Why is this safe to accept?" }
    : null;
  const confirm = assignment?.state === "complete" && assignment.completion !== null && assignment.completion.person === undefined && assignment.completion.historical !== true
    && assignment.completion.landed === undefined && assignment.receipt !== null && assignment.completion.digest === assignment.receipt.digest && youCheck != null;
  const complete = hardStop === null && (assignment?.state === "ready-to-check" || confirm) && assignment?.receipt != null && canRetryReview && csrf !== ""
    ? { action: `${taskHref(view.taskId)}/complete`, receipt: assignment.receipt.digest, run: run.id, accept: owed, ...(host.kind !== "review" ? { returnTo: at() } : {}) }
    : null;
  const acceptsHere = complete !== null || panelData.need?.accept != null || youCheck?.accept != null;
  const matrix = proof === null || proof.proofProblem !== null ? [] : proof.matrix;
  const unanswered = accepted || youCheck == null ? [] : youCheck.items.length > 0 ? youCheck.items.map(one => one.statement === "" ? one.words : one.statement) : youCheck.lines;
  const base = !acceptsHere ? null : acceptWordsOf({
    checks: checks === undefined ? null : ({ passed: "passed", failed: "failed", running: "running", "not-run": "not-run", off: "off", stale: "unavailable", unreadable: "unavailable" } as const)[approvedCheckStateOf(checks)!],
    unmet: matrix.filter(row => !["Met", "You check", CHECKED_AT_RELEASE].includes(requirementWordOf(row, null, checks === undefined ? undefined : checkBackingOf(checks)))).length,
    action: complete !== null ? "complete" : "accept",
    publishing: view.detail?.publishing ?? "other",
    proof: proof !== null && proof.proofProblem === null && (proof.proof !== null || proof.matrix.length > 0),
  });
  const settled = base === null || blocked === null ? base : { ...base, label: "Accept" as const, ready: false };
  const decision = settled === null ? null : {
    sentence: RESULT_DECISION_SENTENCE,
    ...settled,
    ...acceptWithChecksOf(settled, { unanswered, notRight: [] }),
    base: { label: settled.label, ready: settled.ready, why: settled.why },
  };
  const followUps = view.detail.followUps ?? null;
  const checksRunning = checks?.running != null || (followUps?.checks.some(one => one.state === "waiting" || one.state === "running") ?? false);
  const runChecks = canRetryReview && csrf !== "" && followUps !== null && (followUps.full || followUps.quick) && !checksRunning &&
    (checks === undefined || ((checks.status === "not-run" || checks.status === "unavailable" || (checks.status === "failed" && assignment?.state === "complete")) && checks.release == null))
    ? { action: `/r/${run.id}/checks`, level: followUps.full ? ("full" as const) : ("quick" as const), returnTo: at("checks") }
    : null;
  const retryReview = failure === null && view.demo !== true && canRetryReview && csrf !== "" && view.retryBuildReview != null
    ? {
        action: `${taskHref(view.taskId)}/retry-review`,
        run: run.id,
        label: view.retryBuildReview.passKind === "final" ? "Retry final review" : "Retry review",
        ...(host.kind !== "review" ? { returnTo: at() } : {}),
      }
    : null;
  const need = panelData.need;
  const nextKind = selected.next?.kind;
  const actFacts: ResultActFacts = failure !== null
    ? { accept: null, runChecks: runChecks !== null, checksRunning, blocked: null, canRequest: false, need: null, next: null, failed: { retry: failure.retry !== null, acceptAnyway: failure.acceptAnyway !== undefined } }
    : {
        accept: settled === null ? null : { ready: settled.ready },
        runChecks: runChecks !== null,
        checksRunning,
        blocked,
        canRequest: panelData.canRequest && panelData.request !== null,
        need: need === null || need.accept != null ? null : need.rebuild != null ? "rebuild" : need.confirm !== null ? "recheck-stopped" : null,
        next: nextKind === "revise" || nextKind === "draft-repair" ? nextKind : null,
        unanswered: settled === null ? 0 : unanswered.length,
        notRight: 0,
        retryReview: retryReview !== null,
      };
  const acts = resultActsOf(actFacts);
  const mismatch = failure !== null || proof === null || accepted || proof.verdict !== "refuted" ? null : (() => {
    const patch = view.detail?.terminal?.patch ?? null;
    const files = patch === null || "problem" in patch ? [] : parseReviewDiff(patch.text).files;
    const hunkStart = new Map<string, number>();
    const changes = new Map(files.map(file => {
      const shown = file.hunks[0]?.lines.filter(line => line.newLine !== null && line.kind !== "meta") ?? [];
      if (shown[0]?.newLine != null) hunkStart.set(file.path, shown[0].newLine);
      const added = shown.filter(line => line.kind === "addition");
      const lines = (added.length > 0 ? added : shown).map(line => line.newLine as number);
      return [file.path, lines.length === 0 ? null : { from: Math.min(...lines), to: Math.max(...lines) }] as const;
    }));
    const changesHref = at("changes");
    const found = reportMismatchesOf(proof.reasons, proof.proofProblem === null ? proof.matrix : [], changes);
    if (proof.proofProblem !== null) found.push({ text: `The saved report can't be read: ${proof.proofProblem}`, path: null, lines: null, inChanges: null, note: null, reason: proof.proofProblem });
    if (found.length === 0) return null;
    return {
      headline: evidenceProblemOf(proof.verdict, proof.reasons) === "mismatched" ? MISMATCH_HEADLINE : null,
      rows: found.map(one => ({
        text: one.text,
        path: one.path,
        absent: one.inChanges === false,
        lines: one.lines === null ? null : one.lines.from === one.lines.to ? `line ${one.lines.from}` : `lines ${one.lines.from}–${one.lines.to}`,
        href: one.path !== null && one.inChanges === true ? `${changesHref}#${diffFileAnchor(one.path)}${hunkStart.has(one.path) ? `-L${hunkStart.get(one.path)}` : ""}`
          : one.note !== null && (proof.proof?.caveats.length ?? 0) >= one.note ? `${at()}#report-note-${one.note}` : null,
        noteLabel: one.path === null && one.note !== null ? `The report, note ${one.note}` : null,
      })),
      said: [...new Set([...proof.reasons, ...found.map(one => one.reason)].flatMap(reason => [reason, plainReasonWords(reason)]))],
    };
  })();

  return {
    ...selected,
    complete: failure === null ? complete : null,
    decision: failure === null ? decision : null,
    acts,
    actFacts,
    runChecks,
    retryReview,
    mismatch,
    failure,
    panel: (() => {
      const elsewhere = (href: string | null): boolean => href !== null && !href.endsWith("#follow-ups") && !new RegExp(`^/chat\\?task=[^&]+&result=${run.id}(?:&|$)`).test(href);
      const shown = panelData.status === null ? null : view.demo === true ? demoChecksOf(panelData.status) : panelData.status;
      const missed = proof === null || proof.proofProblem !== null ? 0 : requirementsOf(proof.matrix)?.missed ?? 0;
      const panelStatus = shown === null ? null : {
        ...shown,
        details: shown.details.map(one => ({
          ...one,
          href: elsewhere(one.href) ? one.href : null,
          action: one.action !== null && elsewhere(one.action.href) ? one.action : null,
        })),
      };
      return failure === null
        ? { ...panelData, status: panelStatus }
        : {
            ...panelData,
            outcome: failure.line,
            need: null,
            youCheck: null,
            status: panelStatus === null ? null : {
              ...panelStatus,
              headline: "Failed" as const,
              tone: "danger" as const,
              sentence: failure.line,
              need: null,
              details: panelStatus.details.map(one => one.key !== "requirements" || missed === 0 ? one : { ...one, text: `${missed} missed`, mark: "failed" as const, action: null }),
            },
            attention: panelData.attention.filter(one => !(proof?.reasons ?? []).includes(one) && !(proof?.matrix ?? []).some(row => row.detail.includes(one))),
          };
    })(),
    ...(failure === null ? {} : { status: { label: "Failed", tone: "problem" as const, token: "failed" } }),
    checks: checks === undefined ? null : { detail: checks.detail, problem: checks.status === "failed" || checks.status === "unavailable", logHref: checks.logArtifactId === null ? null : `/r/${run.id}/evidence/${checks.logArtifactId}` },
  };
}

export function reviewCockpitViewData(data: {
  queue: readonly RankedReviewRow[];
  queueCap: number;
  selected: ReviewCockpitView | null;
  beyondQueue: boolean;
  missing: string | null;
  csrf: string;
  canRetryReview: boolean;
  noted: boolean;
  refusal?: string | null;
  tab: ResultTab;
  user: string;
  now: Date;
}): BrowserResultView {
  const { queue, selected, csrf } = data;
  const elevated = queue.filter(one => one.priority.band < 2).length;
  const detailSelected = selected === null ? null : reviewCockpitDetailData(selected, csrf, data.noted, data.canRetryReview, data.tab, data.user);
  return {
    kind: "result",
    results: queue.map(row => {
      const status = row.assignment == null ? null : assignmentPresentationOf(row.assignment).status;
      const reasons = row.priority.reasons;
      return {
        title: row.title,
        href: reviewHref(row.taskId, row.runId),
        at: row.completedAt,
        status: status === null ? null : { label: status.label, tone: status.tone },
        notes: [
          ...(row.historyProblem ? ["History unavailable"] : status === null && reasons.length > 0 ? [reasons[0] as string] : []),
          ...(status !== null && row.ciFailing ? ["CI is failing"] : []),
        ],
        current: selected !== null && selected.taskId === row.taskId,
        needsYou: row.priority.band < 2,
      };
    }),
    attention: elevated,
    capped: queue.length >= data.queueCap ? data.queueCap : null,
    missing: data.missing === null ? null : `No completed task ${data.missing} is in view here — it may not be finished, or it is outside this console's projects.`,
    beyond: data.beyondQueue && selected !== null,
    selected: detailSelected === null ? null : data.refusal == null ? detailSelected : { ...detailSelected, problem: data.refusal },
  };
}
