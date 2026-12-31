/** One assignment follows the existing task family. It owns no execution,
 * approval or proof state. Lead ownership and exact receipt acknowledgments
 * are append-only actions; handoffs use the existing durable outbox. */
import { openAgentQuestions } from "./agent-board.js";
import { pageReadsOf, readerOf } from "./work-reads.js";
import { SaveChanged } from "./asked-first.js";
import { fastCompletionProblem } from "./fast-start.js";
import { autoFinishApplies } from "./auto-finish-setting.js";
import { createHash } from "node:crypto";
import { currentActor, withActor } from "./actor.js";
import { HIDDEN_TASK, replacedWords } from "./task-status.js";
import { AUTO_FINISH_ACTOR, COMPLETER_ACTOR, COMPLETION_ACTION, COMPLETION_AUTOMATIC, COMPLETION_BY_MACHINE, COMPLETION_BY_PERSON, familyChangedFiles, finishedAutomatically, landedReasonOf, personCompletionOwed } from "./result-completion.js";
import { homedir } from "node:os";
import { readSchemaVersion, refArchived, stopFactOf, type Store, type ProofVerdictRow, type ProofAcceptanceRow, type Artifact } from "./store.js";
import { belongsToRelease } from "./release-authority.js";
import { approvalOf, releaseCheckScope, liveReleaseOf, localWorkEligible, machineActing } from "./scope.js";
import { LOCAL_OWNER_LAPSED, currentLocalOwner, localActNow, localOwnerInFlight, localOwnerRefusal, localOwnerStandsNow } from "./local-owner.js";
import { openWorkDecisionOf, taskWorkSummaryOf, workDecisionAction, type WorkAction, type WorkSummaryAccess } from "./work-summary.js";
import { evidenceRoot, readDisplayArtifact, readVerifiedReport, verifyArtifact } from "./evidence.js";
import { commitObserved, moveSweepCursor, sweepIfMoved } from "./sweep-gate.js";
import { verificationEvidence } from "./verification-evidence.js";
import { reproveApprover, verifyApproverStanding, type VerifiedApprover } from "./principal.js";
import { noteAssignmentStatus } from "./assignment-status.js";
import { historicalAssessmentReason } from "./assignment-presentation.js";
import { manualReviewOnly, shownVerdictOf, type ProofVerdict } from "./proof.js";
import { ACCEPT_NEEDS_REASON, cantAcceptYetOf } from "./result-acts.js";
import { requiredCheckCommandFor, runCheckLevel, type CheckLevel } from "./check-levels.js";
import { FOLLOW_UP_LOG, FOLLOW_UP_RECEIPT, followUpChecksOf, withFollowUps } from "./result-follow-ups.js";
import { notReviewedWords } from "./review-words.js";
import { reviewerOffline } from "./runner.js";
import { buildReviewOf, findingWords, type BuildReviewView } from "./review-switch.js";
import { candidateReviewStanding, UNCONFIRMED_PREFIX } from "./findings.js";
import { reviewAgentName } from "./agentconfig.js";
import { REVIEW_OFFLINE, NEEDS, WAITS, reviewSentence, processNeedOf, questionWhileReviewingWords, resultHoldUpSentence, type NeedKey, type WaitKey } from "./needs-you.js";
import { assignmentStageOf, checkBackingOf, completionBlockersOf, receiptChecksOf, requirementWordOf, reviewStandingBlockers, type ChecksBatch, type CompletionBlocker } from "./task-status.js";
import { releaseCoverageOf, type ReleaseCoverage, type ReleaseMemo } from "./release-coverage.js";
import { leadClaimOf, type LeadClaim } from "./lead-voice.js";
import { deviceApprovalWindowMinutes, usesPasskeyLease, verifyBoundPhoneAction, verifyPasskeyLease, type PasskeyActionProof } from "./companion/passkey-gate.js";
import { acceptBindingOf, passkeyProofDetail, publishDestinationForRun } from "./companion/webauthn.js";
import { isProtectedWork, protectedChanges } from "./approval-policy.js";
import { currentStallNotification } from "./dispatch-skip.js";
import { redactParentWaitHold } from "./follow-up-parent.js";

export type AssignmentAccess = WorkSummaryAccess;
export type AssignmentOwner = { kind: "coordinator" | "lead"; id: string; label: string };
export type AssignmentChecks = {
  status: "passed" | "failed" | "not-run" | "unavailable";
  exitCode: number | null; command: string | null; logArtifactId: number | null; detail: string;
  /** Which check this is (check-levels.ts): quick, full, or off; null before levels. */
  level?: CheckLevel | null;
  /** A release check's coverage from its sealed receipt (full, composed, deploy…); absent when it names none. */
  coverage?: string;
  /** A follow-up check waiting or running on this commit. */
  running?: "quick" | "full" | null;
  /** A batch check (batch-checks.ts): waiting for its batch, or how it was checked. */
  batch?: ChecksBatch | null;
  /** Checks Off: the passing full release check that contains this commit (release-coverage.ts), read now, never sealed. */
  release?: ReleaseCoverage | null;
  /** Why a saved check can't be read, when it is the project's check command approved again since it ran (its files
   * are intact; running checks again settles it). Presentation only, never sealed. */
  cause?: "command-changed" | null;
};
export type AssignmentReceipt = {
  digest: string; rootId: string; taskId: string; runId: number;
  base: string | null; head: string | null; scopeDigest: string | null;
  proof: ProofVerdictRow | null;
  completionKind: "verified-build" | "checked-build" | "finished-build" | "research-report" | "accepted-exception" | null;
  proofAcceptance: ProofAcceptanceRow | null;
  checks: AssignmentChecks;
  artifacts: { id: number; kind: string; sha256: string; bytes: number; complete: boolean }[];
  caveats: string[]; agentReport: string | null; evidence: "recorded";
};
export type AssignmentSnapshot = {
  checking?: true;
  version: 1; rootId: string; activeTaskId: string; repo: string | null; title: string;
  state: "working" | "checking" | "needs-decision" | "stalled" | "ready-to-check" | "complete" | "cancelled";
  detail: string; primaryAction: WorkAction | null; attention: string[];
  attempts: { taskId: string; runId: number | null; label: string; detail: string }[];
  owner: (AssignmentOwner & { active: boolean }) | null;
  receipt: AssignmentReceipt | null;
  savedContext?: {
    goal: string | null; outOfScope: string | null;
    excerpts: { artifactId: number; runId: number; kind: string; sha256: string; text: string | null; shortened: boolean; problem: string | null }[];
  };
  /** `lead`: marked complete by the person's lead (`toolroll lead token`), shown as "by the lead". */
  /** `landed`: Toolroll marked it complete because its work is already in main, and why ("its pull request merged"). */
  /** `historical`: completed under checks that read differently now (a check command changed since); `digest` is the
   * receipt it sealed then, not today's, so nothing that needs the exact current receipt counts it. */
  /** `person`: who, when a person's own completion of this result is on record ("proof person": an operator acting as
   * themselves, never a lead's token, a coordinator or a machine credential): what may answer the requirements only a
   * person checks, and the name "Accepted by" says. */
  /** `automatic`: Toolroll finished this green result on its own in Fast mode (auto-finish.ts), shown as "Finished automatically". */
  completion: { actor: string; at: string; digest: string; lead?: true; landed?: string; historical?: true; person?: string; automatic?: true } | null;
  handoff: { kind: "result" | "decision" | "attention"; digest: string; acknowledged: boolean } | null;
  publication: { state: string; prUrl: string | null; remoteState: string | null } | null;
  /** The result's one automatic review, when its project had review on:
   * pending, HIGH findings, suggested follow-ups (MEDIUM/LOW), or not reviewed. */
  review: BuildReviewView | null;
  deployment: { status: "not-recorded" };
  /** What this assignment asks of a person, or waits for when no person can act (needs-you.ts). */
  need?: { key: NeedKey; build: number | null } | { wait: WaitKey; build: number | null } | null;
  /** The person's lead took it on (lead-voice.ts): "<name> is on it" until done, handed on, or two quiet hours. */
  lead?: LeadClaim | null;
  /** How many earlier versions of this task are still queued or running; absent when none. */
  earlierActive?: number;
  /** Of those, how many are running rather than only queued; present with earlierActive. */
  earlierRunning?: number;
  /** The result as it reads today (task-status.ts): the verdict it shows, whether its checks were deliberately Off, and
   * what refuses Complete. Derived at read time; never part of the sealed receipt. Null without a result. */
  readiness?: { verdict: ProofVerdict | null; checksOff: boolean; blockers: CompletionBlocker[] } | null;
};

/** Status-first handoff for routine reads. Fetch get_assignment only when
 * inspecting its exact evidence; do not repeat a full proof in every poll. */
export function assignmentBrief(assignment: AssignmentSnapshot | null) {
  if (assignment === null) return null;
  const receipt = assignment.receipt;
  return { version: assignment.version, rootId: assignment.rootId, activeTaskId: assignment.activeTaskId,
    state: assignment.state, detail: assignment.detail, owner: assignment.owner, primaryAction: assignment.primaryAction,
    attention: assignment.attention, attempts: assignment.attempts.length, handoff: assignment.handoff, completion: assignment.completion,
    result: receipt === null ? null : { digest: receipt.digest, taskId: receipt.taskId, runId: receipt.runId,
      base: receipt.base, head: receipt.head, completionKind: receipt.completionKind,
      checks: receipt.checks, proofAcceptance: receipt.proofAcceptance, verdict: receipt.proof?.verdict ?? null,
      criteria: { passed: receipt.proof?.matrix.filter(row => row.state === "pass").length ?? 0, total: receipt.proof?.matrix.length ?? 0 }, evidence: receipt.evidence },
    publication: assignment.publication, review: assignment.review, deployment: assignment.deployment, readiness: assignment.readiness ?? null };
}
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** A lookup added with lead-quiet, read safely: a deploy proves completion with this code over the INSTALLED runtime's
 * store, before this version's migration, so the method (or its table) may not exist yet. Absent reads as none. */
function olderStoreSafe<T>(read: () => T, absent: T): T {
  try { return read(); } catch (error) { if (error instanceof TypeError || /no such (table|column)/.test(String(error))) return absent; throw error; }
}
/** A check as the receipt digest seals it: presentation-only fields (check-levels.ts) left out. */
const sealedChecks = ({ level: _level, running: _running, batch: _batch, release: _release, cause: _cause, ...proof }: AssignmentChecks): Omit<AssignmentChecks, "level" | "running" | "batch" | "release" | "cause"> => proof;
const OWNER_ACTION = "assignment claimed";
const CHECK_ACTION = COMPLETION_ACTION;
const actorOf = (owner: AssignmentOwner) => `${owner.kind}:${owner.id}`;

function ownerOf(store: Store, rootId: string, repo: string | null): AssignmentSnapshot["owner"] {
  // The release verifier reads the new projection against the still-running
  // v70 Store before migrating a backup. That read cannot invent team tables.
  const hasTeam = store.handle.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='team_task_owner'").get() !== undefined;
  if (!hasTeam) {
    const version = readSchemaVersion(store.handle);
    if (!version.ok || version.version !== 70) throw new Error("Team ownership history is missing; refusing to recreate it.");
  }
  const team = hasTeam ? store.handle.prepare("SELECT l.id,l.name,l.status FROM team_task_owner o JOIN team_lead l ON l.id=o.lead JOIN task_ref r ON r.id=o.task_ref WHERE r.backend='built-in' AND r.external_id=? AND r.repo IS ?").get(rootId,repo) : undefined;
  if (team) return { kind: "lead", id: String(team["id"]), label: String(team["name"]), active: team["status"] === "active" };
  const claim = store.handle.prepare("SELECT actor FROM action_ledger WHERE task_id = ? AND action = ? AND source = 'work' ORDER BY id DESC LIMIT 1").get(rootId, OWNER_ACTION);
  const origin = store.lookupRef(rootId)?.coordinatorCid;
  const id = claim === undefined ? origin : String(claim["actor"]).replace(/^coordinator:/, "");
  if (!id) return null;
  // A ledger actor names a coordinator by the id it had when it acted (v118 keeps that as public_id).
  const credential = store.handle.prepare("SELECT name,projects_json AS repos,revoked_at FROM credential WHERE kind = 'coordinator' AND (id = ? OR public_id = ?) ORDER BY id = ? DESC LIMIT 1").get(id, id, id);
  let repos: unknown = [];
  try { repos = JSON.parse(String(credential?.["repos"] ?? "[]")); } catch { /* unavailable owner stays inactive */ }
  return { kind: "coordinator", id, label: String(credential?.["name"] ?? "Former lead"),
    active: credential !== undefined && credential["revoked_at"] === null && repo !== null && Array.isArray(repos) && repos.includes(repo) };
}

// Report the recorded check outcome, never turn a model verdict into a check.
// Follow-up checks on the same commit (Run checks) upgrade a pass and show a failure.
// `asOf`: the checks as they read at that moment, under the commands approved then (a historical completion).
export function assignmentChecksForRun(given: Store, root: string | undefined, runId: number, now: Date, asOf?: Date): AssignmentChecks {
  // A page read reads each result's saved checks once (work-reads.ts): these reads never write.
  const store = readerOf(given);
  const reads = pageReadsOf(store);
  const load = () => readAssignmentChecks(store, root, runId, now, asOf);
  return reads === null ? load() : structuredClone(reads.value(JSON.stringify(["checks", root, runId, now, asOf]), load));
}

function readAssignmentChecks(store: Store, root: string | undefined, runId: number, now: Date, asOf?: Date): AssignmentChecks {
  const own = recordedFailureStands(store, runId, buildChecks(store, root, runId, asOf));
  const run = store.getRun(runId);
  const followUps = followUpChecksOf(store, runId, now, root, asOf);
  if (followUps.length === 0) return own;
  const read = withFollowUps({ status: own.status, level: own.level ?? null, exitCode: own.exitCode, head: run?.headRevision ?? null }, followUps);
  const latest = [...followUps].reverse().find(one => one.state === "passed" || one.state === "failed");
  const changed = read.status !== own.status || read.level !== (own.level ?? null) || read.exitCode !== own.exitCode;
  const words = read.level === "quick" ? "Quick checks" : "Checks";
  // A batch check: waiting for its batch, or how the latest finished one was checked and on which commit.
  const waitingBatch = followUps.some(one => one.why === "batch" && one.state === "waiting");
  const sealedBatch = latest?.batch ?? null;
  const batch: ChecksBatch | null = waitingBatch ? { state: "waiting", tested: null, peers: [] }
    : sealedBatch !== null && latest !== undefined ? { state: sealedBatch.mode, tested: latest.tested ?? sealedBatch.tested,
      peers: sealedBatch.members.filter(one => one.run !== runId).map(one => one.task) } : null;
  // The newest check that ran failed under a command approved again since (stranger 17): out of date wins over that
  // failure, as it does over a pass — the result's checks say "the check command changed since they ran", never a pass.
  if (latest?.state === "failed" && latest.outdated === true && read.status === "failed") {
    return { ...own, running: read.running, ...(batch === null ? {} : { batch }), status: "unavailable", cause: "command-changed", level: read.level, exitCode: null,
      logArtifactId: latest.logArtifactId ?? own.logArtifactId, detail: "The check command changed since this check." };
  }
  return { ...own, running: read.running, ...(batch === null ? {} : { batch }),
    ...(changed ? { status: read.status, level: read.level, exitCode: read.exitCode, logArtifactId: latest?.logArtifactId ?? own.logArtifactId,
      detail: read.status === "passed" ? `${words} passed.` : `${words} failed (exit ${read.exitCode}).` } : {}) };
}

/** A failure the builder recorded (run_check) stands when its saved receipt can't be read now or says nothing ran:
 * fail closed, every surface reads the same known failure and its exit code (task-status.ts approvedCheckOf). */
function recordedFailureStands(store: Store, runId: number, own: AssignmentChecks): AssignmentChecks {
  if (own.status !== "unavailable" && own.status !== "not-run") return own;
  const recorded = olderStoreSafe(() => store.runCheckFor(runId), null);
  if (recorded?.status !== "failed") return own;
  return { ...own, status: "failed", exitCode: recorded.exitCode,
    detail: `${own.level === "quick" ? "Quick checks" : "Checks"} failed${recorded.exitCode === null ? "" : ` (exit ${recorded.exitCode})`}. ${own.detail}` };
}

const COMMAND_MISSING_OR_CHANGED = "The original approved verification command is missing or changed.";

function buildChecks(store: Store, root: string | undefined, runId: number, asOf?: Date): AssignmentChecks {
  const level = runCheckLevel(store, runId);
  const unavailable = (detail: string): AssignmentChecks => ({ status: "unavailable", exitCode: null, command: null, logArtifactId: null, detail, level });
  if (root === undefined) return unavailable("Saved checks are unavailable.");
  try {
    const gate = verificationEvidence(store, root, runId, asOf);
    if (!gate.ok) {
      // The approved command changed since this check ran: nothing is missing, the check just no longer binds to it.
      const run = store.getRun(runId), repo = run === null ? null : store.refById(run.taskRef)?.repo ?? null;
      const live = repo === null ? null : store.liveVerifyCommand(repo);
      const changed = gate.problem === COMMAND_MISSING_OR_CHANGED && live !== null && run !== null && live.approvedAt > run.startedAt;
      return changed ? { ...unavailable(gate.problem), cause: "command-changed" } : unavailable(gate.problem);
    }
    const receipt = gate.bytes === null ? null : JSON.parse(gate.bytes);
    if (receipt === null) return { ...unavailable(level === "off" ? "Checks were off for this build." : "No machine check is recorded."), status: "not-run" };
    const ran = receipt.result.ran === true, exitCode = ran ? receipt.result.exitCode : null;
    // A release check whose coverage fell short (release-once.md) failed, whatever its command exited with.
    if (receipt.result.failure === "coverage-incomplete") return { status: "failed", exitCode: null, command: receipt.command.command, logArtifactId: receipt.log.artifactId, level,
      detail: "Checks didn't cover everything this release owed, or a required test went missing." };
    if (receipt.result.failure === "no-result") return { status: "failed", exitCode: null, command: receipt.command.command, logArtifactId: receipt.log.artifactId, level,
      detail: "Checks gave no complete result, so they can't count as a pass." };
    // The sealed receipt names the grant that ran: the quick one, or the full one.
    const sealedLevel: CheckLevel = typeof receipt.command?.repo === "string" && receipt.command.repo.startsWith("quick:") ? "quick" : "full";
    const words = sealedLevel === "quick" ? "Quick checks" : "Checks";
    // A release from main's deploy check says so: it isn't the full check (release-from-main.md, part C).
    const deploy = receipt.coverage === "deploy";
    return { status: ran ? exitCode === 0 ? "passed" : "failed" : "not-run", exitCode,
      command: receipt.command.command, logArtifactId: receipt.log.artifactId, level: level === null ? null : sealedLevel,
      ...(typeof receipt.coverage === "string" ? { coverage: receipt.coverage } : {}),
      detail: ran ? exitCode === 0 ? deploy ? "The deploy check passed." : `${words} passed.` : `${deploy ? "The deploy check" : words} failed (exit ${exitCode}).` : `${deploy ? "The deploy check" : words} did not finish.` };
  } catch { return unavailable("Saved checks could not be read."); }
}

export function assignmentOf(given: Store, taskId: string, now: Date, access: AssignmentAccess, root?: string, memo?: ReleaseMemo): AssignmentSnapshot | null {
  // A page read reads each task's saved facts once (work-reads.ts): this snapshot never writes.
  const store = readerOf(given);
  const reads = pageReadsOf(store);
  const load = () => readAssignment(store, taskId, now, access, root, memo);
  return reads === null || memo !== undefined ? load() : structuredClone(reads.value(JSON.stringify(["assignment", taskId, now, access, root]), load));
}

function readAssignment(store: Store, taskId: string, now: Date, access: AssignmentAccess, root?: string, memo?: ReleaseMemo): AssignmentSnapshot | null {
  const family = store.taskFamilyOf(taskId, access.repos, access.principal === "operator" && access.includeUnplaced === true);
  if (family === null) return null;
  const current = family.current;
  const work = taskWorkSummaryOf(store, current.id, now, access);
  if (work === null) return null;
  const result = work.resultRunId === null ? null : store.getRun(work.resultRunId);
  const proof = result === null ? null : store.proofVerdictFor(result.id);
  const acceptance = result === null ? null : store.proofAcceptance(result.id);
  const scope = store.getScope(current.id);
  const owner = ownerOf(store, family.root.id, current.repo);
  const attention: string[] = family.problem === null ? [] : [family.problem];
  // Family admission above precedes question bodies. The newest result
  // does not settle an unanswered question on any earlier version.
  // A put-away earlier version (v145) is history: its question and its queue place never hold the current one up.
  const questions = [current, ...family.versions.filter(version => version.id !== current.id && !refArchived(store, version.refId))].flatMap(version => {
    const decision = openWorkDecisionOf(store, version.refId, now);
    return decision === null ? [] : [{ taskId: version.id, decision }];
  });
  // A finished task label cannot hide a lease or an unfinished process record.
  const busy = (version: typeof current): boolean => version.state === "running" || store.currentLiveLease(version.refId, now) !== null ||
    store.runsFor(version.refId).some(run => run.outcome === null || store.stopQuiescenceProblem(run.id) !== null);
  const earlierActive = family.versions.filter(version => version.id !== current.id && ((version.state === "queued" && !refArchived(store, version.refId)) || busy(version)));
  // Of those, how many have work under way (the rest only wait in the queue).
  const earlierRunning = earlierActive.filter(busy).length;
  const unfinished = store.runsFor(current.refId).find(run => run.outcome === null) ?? null;
  const attempts = family.versions.map(version => {
    const summary = version.id === current.id ? work : taskWorkSummaryOf(store, version.id, now, access);
    return { taskId: version.id, runId: summary?.liveRunId ?? summary?.resultRunId ?? null,
      label: summary?.status.label ?? version.state, detail: summary?.status.detail ?? "Status is unavailable." };
  });
  const artifacts = result === null ? [] : store.artifactsFor(result.id);
  const reports = artifacts.filter(a => a.kind === "report");
  const unavailable = family.versions.flatMap(version => store.runsFor(version.refId).flatMap(run =>
    store.artifactsFor(run.id).filter(artifact => root === undefined || !verifyArtifact(root, artifact).ok)
      .map(artifact => `Saved ${artifact.kind} #${artifact.id} (run ${run.id}) is unavailable or changed.`)));
  const finishedBuild = result?.role === "builder" && (result.outcome === "built" || result.outcome === "no-change") &&
    result.finishedAt !== null && /^[a-f0-9]{40}$/.test(result.headRevision ?? "");
  // The receipt for one reading of the checks: now's (the live one), or as they read when a completion was recorded
  // (historical completion below). Everything else in it — result, scope, evidence, family — is always read now.
  // `asOf` (historical completion below): the receipt as it read then, so a follow-up check's own log and receipt saved
  // after that moment (Run checks on a completed task, everyday-9 A2) stay out of it, as its outcome stays out of the
  // checks read then. Every other artifact, and anything else of the result, is read now.
  const sealFor = (ownChecks: AssignmentChecks | null, asOf?: Date) => {
  const sealed = asOf === undefined ? artifacts : artifacts.filter(a => !(a.kind === "structured-output" && (a.capture === FOLLOW_UP_LOG || a.capture === FOLLOW_UP_RECEIPT)
    && Date.parse(a.createdAt) > asOf.getTime()));
  // Checks Off: a passing full release check that contains this commit covers it, read now from the existing receipts.
  const checks = ownChecks === null || ownChecks.level !== "off" || ownChecks.status === "passed" || ownChecks.status === "failed" ? ownChecks
    : { ...ownChecks, release: releaseCoverageOf(store, root, current.repo, result!.headRevision, memo === undefined ? {} : { memo }) };
  // Finished work returns to its lead or user. Strict terms and previous model
  // judgments stay recorded; neither is a second execution stage for handoff.
  const completionKind: AssignmentReceipt["completionKind"] = result?.role === "scout" && result.outcome === "built" && result.finishedAt !== null ? "research-report"
    : finishedBuild && acceptance !== null ? "accepted-exception"
    : finishedBuild ? checks?.status === "passed" ? "checked-build" : "finished-build" : null;
  const receiptBody = result === null ? null : {
    rootId: family.root.id, taskId: current.id, runId: result.id, base: result.baseRevision,
    head: result.headRevision, scopeDigest: result.scopeDigest ?? null, proof, completionKind, proofAcceptance: acceptance, checks: checks!,
    artifacts: sealed.map(a => ({ id: a.id, kind: a.kind, sha256: a.sha256, bytes: a.bytesStored,
      complete: !a.truncated && a.captureStatus !== "failed" })),
    // Stored verdict limitations are separate from the agent's outcome.
    // Full agent caveats remain in the referenced proof artifact.
    caveats: [...(proof?.reasons ?? []), ...unavailable,
      ...(completionKind === "research-report" && reports.length !== 1 ? ["The report artifact is missing or ambiguous."] : []), ...(completionKind === "accepted-exception" && !sealed.some(a => a.kind === "proof") ? ["No builder proof artifact is recorded."] : []),
      ...(sealed.some(a => a.kind === "check-log" && a.truncated) ? ["The check log was shortened when stored; only the retained output is available."] : []),
      ...sealed.filter(a => a.kind !== "check-log" && (a.truncated || a.captureStatus === "failed")).map(a => `Saved ${a.kind} #${a.id} is ${a.captureStatus === "failed" ? "a failed capture" : "incomplete"}.`)],
    agentReport: result.handoff, evidence: "recorded" as const,
  };
  // The digest seals the proof, not how it is shown: the check's `level` (read from its sealed command) and `running`
  // (a follow-up in flight) stay out of it, so a result completed before check levels keeps its completion, and a
  // follow-up check that is still running never unseals one.
  const sealedBody = receiptBody === null ? null : { ...receiptBody, checks: sealedChecks(receiptBody.checks) };
  const receipt = receiptBody === null ? null : { ...receiptBody, digest: digest({ receipt: sealedBody,
    scope: scope === null ? null : { digest: scope.digest, approved: approvalOf(scope).approved, termsProblem: scope.termsProblem ?? null },
    versions: family.versions.map(v => ({ id: v.id, state: v.state })) }) };
  return { checks, completionKind, receipt };
  };
  const { completionKind, receipt } = sealFor(result === null ? null : assignmentChecksForRun(store, root, result.id, now));
  let completion: AssignmentSnapshot["completion"] = null;
  let state: AssignmentSnapshot["state"] = "working";
  let detail = work.status.detail;
  let primaryAction = work.primaryAction;
  const live = work.liveRunId !== null || work.status.token === "running";
  const processFact = result === null ? null : stopFactOf(store, result.id);
  const processProblem = processFact?.problem ?? null;
  let need: AssignmentSnapshot["need"] = null;
  // The exact completed result, scope, family and custody fences apply to
  // every deliverable. Human acceptance remains its own recorded authority;
  // it never changes a machine verdict or supplies a missing report.
  // Kept out of the sealed receipt (sealedChecks): the review never changes the result's digest.
  const rawReview = result === null ? null : olderStoreSafe(() => buildReviewOf(store, result.id), null);
  // A result under its one automatic review has not reached the person yet.
  const reviewing = rawReview?.state === "pending" && current.state === "done";
  const reviewer = reviewing ? reviewAgentName(store, current.id, current.repo, rawReview?.reviewerRun) : null;
  if (reviewing && rawReview.reviewerRun != null && reviewerOffline(store, store.getRun(rawReview.reviewerRun), now)) rawReview.offline = true;
  const review = rawReview !== null && reviewer !== null ? { ...rawReview, reviewer } : rawReview;
  const ready = !reviewing && current.state === "done" && result !== null && completionKind !== null &&
    scope !== null && scope.termsProblem == null && approvalOf(scope).approved && scope.digest === result.scopeDigest &&
    store.activeHolds(current.refId, now).length === 0 && store.applicableStopFor(result.id) === null &&
    processProblem === null &&
    family.problem === null && earlierActive.length === 0 && unfinished === null && store.currentLiveLease(current.refId, now) === null && questions.length === 0;
  const stalled = !live && current.state === "queued" && store.currentLiveLease(current.refId, now) === null
    // A NULL-repo mirror is judged against the reader's sole admitted repo, as the stall sweep does; otherwise no guess.
    ? olderStoreSafe(() => currentStallNotification(store, current.refId, now,
      current.repo ?? (access.repos !== null && access.repos.length === 1 ? access.repos[0]! : null)), null)
    : null;
  if (family.problem !== null && current.state !== "cancelled") state = "needs-decision";
  else if (current.state === "cancelled") {
    state = "cancelled";
    const successor = olderStoreSafe(() => store.replacementOf(current.id) ?? store.replacementOf(family.root.id), null);
    const repos = access.dependencyRepos !== undefined ? access.dependencyRepos : access.repos;
    const repo = successor === null || repos === null ? null : store.lookupRef(successor)?.repo ?? null;
    const hidden = successor !== null && repos !== null && (repo === null || !repos.includes(repo));
    detail = successor === null ? "This assignment was cancelled." : `${replacedWords(hidden ? HIDDEN_TASK : successor)}.`;
    primaryAction = successor === null || hidden ? { code: "inspect-task", label: "View assignment", target: { taskId: current.id, runId: null, decisionId: null }, access: "read", retry: "read-again" }
      : { code: "inspect-task", label: `Open ${successor}`, target: { taskId: successor, runId: null, decisionId: null }, access: "read", retry: "read-again" };
  }
  else if (!live && processFact !== null && result !== null) {
    // Toolroll hasn't yet proven the build stopped. It proves that itself
    // (stop-proof.ts), so the work waits, needing no one; only when this
    // computer can't look is it held, offering Check again — never a vouch.
    const process = processNeedOf(processFact)!;
    if ("need" in process) {
      state = "needs-decision";
      detail = NEEDS[process.need].sentence({ build: process.build });
      primaryAction = { code: "recheck-stopped", label: NEEDS[process.need].action.label, target: { taskId: current.id, runId: process.build, decisionId: null },
        access: access.principal === "operator" ? "operator-control" : "operator-handoff", retry: "refresh-before-acting" };
      need = { key: process.need, build: process.build };
    } else {
      state = "working";
      detail = WAITS[process.wait]({ build: process.build });
      primaryAction = { code: "inspect-run", label: "View the build", target: { taskId: current.id, runId: process.build, decisionId: null }, access: "read", retry: "read-again" };
      need = { wait: process.wait, build: process.build };
    }
  }
  else if (current.state === "done" && questions.length > 0 && work.status.tone !== "problem" &&
    !["stopping", "stopped", "review-failed", "review-exhausted"].includes(work.status.token) &&
    store.activeHolds(current.refId, now).length === 0 && (result === null || store.applicableStopFor(result.id) === null)) {
    const question = questions[0]!;
    state = "needs-decision";
    // While its automatic review is pending, the same words as the Work list and the summary (needs-you.ts);
    // the question itself stays on the decision and in attention below.
    detail = reviewing ? questionWhileReviewingWords() : question.decision.question;
    primaryAction = workDecisionAction(question.taskId, question.decision, access.principal);
  }
  else if (reviewing && result !== null) {
    state = "checking";
    detail = review?.offline ? REVIEW_OFFLINE : reviewSentence(reviewer, review?.reviewPart);
    primaryAction = { code: "inspect-run", label: "Open result", target: { taskId: current.id, runId: result.id, decisionId: null }, access: "read", retry: "read-again" };
  }
  else if (ready && receipt !== null) {
    state = "ready-to-check";
    detail = completionKind === "research-report" ? "The research report is ready for the lead to read."
      : completionKind === "accepted-exception" ? "An operator accepted this result with its recorded limitations. The lead can inspect that decision; the recorded checks are unchanged."
      : receipt.checks.detail;
    primaryAction = { code: "open-result", label: completionKind === "research-report" ? "Read report" : "Open result", target: { taskId: current.id, runId: result!.id, decisionId: null }, access: "read", retry: "read-again" };
    const exactRows = store.handle.prepare("SELECT actor,at,detail FROM action_ledger WHERE task_id = ? AND run_id = ? AND action = ? AND outcome = ? AND source = 'work' ORDER BY id DESC")
      .all(family.root.id, result!.id, CHECK_ACTION, receipt.digest);
    const exact = exactRows.find(row => COMPLETER_ACTOR.test(String(row["actor"])));
    // A completion is history (everyday-8 #7): a check command set, changed or cleared later, or a check run later, never
    // reopens it. It stands only while the receipt re-read with the checks as they read at that moment is exactly the
    // one it sealed — the same result, scope, evidence and family, read now — so changed work never inherits it. Its
    // digest stays the historical one: publishing, release and deployment, which need this exact receipt, still refuse.
    const historical = exact !== undefined ? undefined : store.handle.prepare("SELECT actor,at,detail,outcome FROM action_ledger WHERE task_id = ? AND run_id = ? AND action = ? AND source = 'work' ORDER BY id DESC LIMIT 3")
      .all(family.root.id, result!.id, CHECK_ACTION).filter(row => COMPLETER_ACTOR.test(String(row["actor"])) && !Number.isNaN(Date.parse(String(row["at"]))))
      .find(row => sealFor(assignmentChecksForRun(store, root, result!.id, now, new Date(String(row["at"]))), new Date(String(row["at"]))).receipt?.digest === String(row["outcome"]));
    const checked = exact ?? historical;
    // This ledger fact was authorized when written. Credential rotation,
    // membership changes and ownership transfer cannot revoke past completion.
    // The exact result digest still fences changes to work, scope and history.
    if (checked !== undefined) {
      const rootRef = store.lookupRef(family.root.id);
      const byLead = rootRef !== null && olderStoreSafe(() => store.taskActs(rootRef.id), []).filter(one => one.act === "completed").at(-1)?.lead === true;
      const landed = landedReasonOf(String(checked["actor"]), checked["detail"] == null ? null : String(checked["detail"]));
      // A person's completion of this receipt: the one road that may answer a person's own checks (any such row for it,
      // a later person's completion of work a machine completed first included).
      const byPerson = (row: Record<string, unknown>) => String(row["actor"]).startsWith("operator:") && row["detail"] === COMPLETION_BY_PERSON;
      // The person: the completion's own when a person made it, else the newest person's yes to this exact receipt.
      const personRow = exact === undefined ? (byPerson(checked) ? checked : undefined) : byPerson(exact) ? exact : exactRows.find(byPerson);
      const person = personRow === undefined ? null : String(personRow["actor"]).slice("operator:".length);
      completion = { actor: String(checked["actor"]), at: String(checked["at"]), digest: exact === undefined ? String(checked["outcome"]) : receipt.digest,
        ...(byLead && landed === null ? { lead: true as const } : {}), ...(landed === null ? {} : { landed }), ...(exact === undefined ? { historical: true as const } : {}),
        ...(person === null ? {} : { person }), ...(finishedAutomatically(String(checked["actor"])) ? { automatic: true as const } : {}) };
      state = "complete";
      primaryAction = { ...primaryAction, label: completionKind === "research-report" ? "Read report" : "Open result" };
      const label = byLead ? "the lead" : completion.actor.startsWith("operator:") ? completion.actor.slice(9) : owner && completion.actor === actorOf(owner) ? owner.label : "the previous lead";
      detail = landed !== null ? `Marked complete automatically: ${landed}. ${receipt.checks.detail}`
        : completion.automatic === true && person === null ? `Finished automatically. ${receipt.checks.detail} Publication and deployment are separate.`
        : completionKind === "research-report" ? `Research report checked by ${label}. No deployment is implied.`
        : exact === undefined ? `Handled by ${label}. Its checks read differently now: ${receipt.checks.detail} Publication and deployment need them to pass again.`
        : `Handled by ${label}. ${receipt.checks.detail} Publication and deployment are separate.`;
    }
  } else if (stalled !== null) {
    state = "stalled";
    detail = stalled.body;
    primaryAction = primaryAction ?? { code: "inspect-task", label: "View assignment", target: { taskId: current.id, runId: null, decisionId: null }, access: "read", retry: "read-again" };
  } else if (work.status.rank === 0 || (!live && (current.state === "done" || current.state === "failed" || work.status.views.includes("needs-you")))) {
    state = "needs-decision";
    if (current.state === "done" && work.status.tone !== "attention" && work.status.tone !== "problem") detail = result?.role === "scout"
      ? completionKind === null ? "The research report is missing or incomplete. Inspect the saved report before checking this handoff."
        : "The saved report is awaiting resolution of its current scope or hold."
      : resultHoldUpSentence({ hold: (() => {
            const first = store.activeHolds(current.refId, now)[0];
            if (first === undefined) return null;
            return redactParentWaitHold(store, first, repo => access.repos === null ? true : repo === null ? (access.principal === "operator" && access.includeUnplaced === true) : access.repos.includes(repo)).reason;
          })(),
          planChanged: result !== null && scope !== null && !!result.scopeDigest && scope.digest !== result.scopeDigest,
          unapproved: scope === null || scope.termsProblem != null || !approvalOf(scope).approved, question: questions.length > 0,
          running: store.currentLiveLease(current.refId, now) !== null, unfinished: unfinished !== null,
          noCommit: result === null || completionKind === null });
    // Built to an earlier plan: the result page can't resolve it (accepting would leave it stuck), building again can.
    if (current.state === "done" && result !== null && scope !== null && scope.termsProblem == null && approvalOf(scope).approved && !!result.scopeDigest && scope.digest !== result.scopeDigest &&
      store.activeHolds(current.refId, now).length === 0 && unfinished === null && store.currentLiveLease(current.refId, now) === null && store.finalResultReason(result.id) === null) {
      detail = NEEDS.rebuild.sentence({ build: result.id });
      primaryAction = { code: "retry-task", label: NEEDS.rebuild.action.label, target: { taskId: current.id, runId: result.id, decisionId: null },
        access: access.principal === "operator" ? "operator-control" : "operator-handoff", retry: "refresh-before-acting" };
      need = { key: "rebuild", build: result.id };
    }
    // Rewritten after the build and not approved yet: Build again can't start an unapproved plan, so the yes is the
    // one action (approve-scope opens the approval on the task page); Build again follows it.
    // Builds only (a scout's report is not built again), and never ahead of an open question: approving answers neither.
    else if (current.state === "done" && result !== null && result.role === "builder" && questions.length === 0 &&
      scope !== null && scope.termsProblem == null && !approvalOf(scope).approved && !!result.scopeDigest && scope.digest !== result.scopeDigest &&
      store.activeHolds(current.refId, now).length === 0 && unfinished === null && store.currentLiveLease(current.refId, now) === null && store.finalResultReason(result.id) === null) {
      detail = NEEDS.replan.sentence({ build: result.id });
      primaryAction = { code: "approve-scope", label: NEEDS.replan.action.label, target: { taskId: current.id, runId: null, decisionId: null },
        access: access.principal === "operator" ? "operator-control" : "operator-handoff", retry: "refresh-before-acting" };
      need = { key: "replan", build: result.id };
    }
  }
  if (earlierActive.length > 0) {
    attention.push(`${earlierActive.length} earlier task version${earlierActive.length === 1 ? " is" : "s are"} still active.`);
    if (state === "ready-to-check" || state === "complete" || current.state === "done") {
      state = "needs-decision";
      detail = "Earlier work is still active. Resolve it before completing this assignment.";
      const earlier = earlierActive[0]!;
      // The earlier version's act replaces this one's, and with it this version's need (its rebuild or replan).
      need = null;
      const source = taskWorkSummaryOf(store, earlier.id, now, access);
      if (earlierActive.length === 1 && source && !source.status.views.includes("needs-you") && questions.length === 0 &&
        (earlier.state === "running" || store.lookupRef(earlier.id)?.plan === "requested") &&
        openAgentQuestions(store, earlier.refId).length === 0) {
        state = "working";
        need = { wait: "other-task", build: null };
        detail = "Waiting for the earlier version.";
        primaryAction = null;
      } else primaryAction = source?.primaryAction ?? {
        code: "inspect-task", label: "Review active work", target: { taskId: earlier.id, runId: null, decisionId: null }, access: "read", retry: "read-again",
      };
    }
  }
  if (state === "needs-decision" || state === "stalled") attention.push(detail);
  // Every Needs you action wears its need's own words (needs-you.ts), on every surface.
  if (state === "needs-decision" && primaryAction !== null && need === null) {
    const read = assignmentStageOf({ state, primaryAction, review }, { token: work.status.token, views: work.status.views });
    // A result review keeps its own, more specific words (See what is missing, Open the failed check).
    if (read.stage === "needs-you" && read.need !== undefined && read.need !== "other" && read.need !== "review-result") primaryAction = { ...primaryAction, label: NEEDS[read.need].action.label };
  }
  if (receipt !== null) {
    if (finishedBuild && receipt.checks.status !== "passed") attention.push(receipt.checks.detail);
    if (proof?.verdict !== "verified") attention.push(...(proof?.reasons ?? []).filter(reason => !historicalAssessmentReason(reason)));
    attention.push(...receipt.caveats.filter(reason => !proof?.reasons.includes(reason)));
  }
  if (review !== null && (review.state === "not-reviewed" || review.sentBackAs === null)) {
    if (review.state === "not-reviewed") attention.push(notReviewedWords(review.reason));
    else if (review.reason?.startsWith(UNCONFIRMED_PREFIX) === true) attention.push(review.reason);
    attention.push(...review.high.map(one => `Review: ${findingWords(one)}`));
  }
  if (state !== "complete") completion = null;
  if (current.state !== "cancelled") attention.push(...questions.map(question => question.decision.question));
  if (owner !== null && !owner.active) attention.push(owner.kind === "lead" ? "This lead is paused. A manager can resume it or transfer responsibility." : "The previous lead no longer has access. Another lead can claim this assignment.");
  const handoff = state === "ready-to-check" || state === "complete" ? { kind: "result" as const, digest: receipt!.digest, acknowledged: state === "complete" }
    : state === "cancelled" ? { kind: "attention" as const, digest: digest({ root: family.root.id, current: current.id, state }), acknowledged: false }
    : state === "needs-decision" ? { kind: primaryAction?.target.decisionId != null ? "decision" as const : "attention" as const,
      digest: digest({ root: family.root.id, current: current.id, detail,
        action: primaryAction === null ? null : { code: primaryAction.code, target: primaryAction.target },
        attention, receipt: receipt?.digest ?? null }), acknowledged: false } : null;
  const publication = result === null ? null : store.publicationForRun(result.id);
  const lead = state === "complete" || state === "cancelled" || access.principal !== "operator" ? null : leadClaimOf(store, family.root.id, now, access.viewer);
  const readiness = receipt === null ? null : readinessOf(store, receipt, current.repo, review);
  // Existing saved inputs and output, read only after family admission. Keep
  // polling briefs small; full reads disclose exactly which excerpts are shortened.
  const planId = result?.planRevision == null ? null : store.getPlanRevision(result.planRevision)?.artifact;
  const plan = planId == null ? store.latestPlanArtifact(current.refId) : store.getArtifact(planId);
  const selected = [plan, ...["terminal-diff", "check-log", "report", "handoff"].map(kind =>
    artifacts.filter(artifact => artifact.kind === kind).at(-1) ?? null)].filter((one): one is Artifact => one !== null);
  const savedContext = { goal: scope?.goal ?? null, outOfScope: scope?.outOfScope ?? null,
    excerpts: selected.map(artifact => {
      const read = root === undefined ? null : readDisplayArtifact(root, artifact);
      const text = read?.ok ? read.content.toString("utf8") : null;
      return { artifactId: artifact.id, runId: artifact.run, kind: artifact.kind, sha256: artifact.sha256,
        text: text?.slice(0, 8000) ?? null, shortened: artifact.truncated || (text?.length ?? 0) > 8000,
        problem: read?.ok ? artifact.captureStatus === "failed" ? "The original capture failed." : null : "Saved bytes are unavailable or changed." };
    }) };
  return { version: 1, rootId: family.root.id, activeTaskId: current.id, repo: current.repo, title: family.root.title,
    ...(state === "working" && unfinished?.id === work.liveRunId && unfinished?.phase === "verifying-proof" ? { checking: true as const } : {}),
    state, detail, primaryAction, attention: [...new Set(attention)], attempts, owner, receipt, savedContext, completion, handoff,
    publication: publication === null ? null : { state: publication.state, prUrl: publication.prUrl, remoteState: publication.remoteState },
    review, deployment: { status: "not-recorded" }, readiness, ...(need === null ? {} : { need }), ...(lead === null ? {} : { lead }), ...(earlierActive.length === 0 ? {} : { earlierActive: earlierActive.length, earlierRunning }) };
}

/** The result's shown verdict and completion blockers (task-status.ts), fed from `candidateReviewStanding(store, runId, head, scopeDigest)`
 * (plan-v2 §2.2), the receipt, and the project's approved check. */
function readinessOf(store: Store, receipt: AssignmentReceipt, repo: string | null, review: BuildReviewView | null): NonNullable<AssignmentSnapshot["readiness"]> {
  const report = receipt.completionKind === "research-report";
  const standing = olderStoreSafe(() => candidateReviewStanding(store, receipt.runId, receipt.head, receipt.scopeDigest), null);
  const high = standing === null
    ? (review === null || review.sentBackAs !== null || review.state !== "reviewed" ? 0 : review.high.length)
    : standing.unresolvedBlockers.length;
  const checkRequired = olderStoreSafe(() => requiredCheckCommandFor(store, repo, receipt.taskId, receipt.checks.level), null) !== null;
  const matrix = receipt.proof?.matrix ?? [];
  // The approved check as every surface reads it: a recorded pass the saved receipt can't show doesn't count.
  const checks = receiptChecksOf(receipt);
  const backing = checkBackingOf(checks);
  const verdict = shownVerdictOf(receipt.proof?.verdict ?? null, { checkFailed: !report && checks?.status === "failed", highFindings: high,
    reviewPending: standing?.reviewState === "pending" || review?.state === "pending", criteriaPassed: matrix.every(row => requirementWordOf(row, null, backing) === "Met") });
  const blockers = completionBlockersOf({ report, checks, checkRequired, matrix, verdict: receipt.proof?.verdict ?? null,
    accepted: receipt.proofAcceptance !== null, high, finalPassBlocker: standing?.finalPassBlocker ?? null, standing });
  return { verdict, checksOff: !report && receipt.checks.level === "off", blockers };
}

type MutationResult = { ok: true; assignment: AssignmentSnapshot } | { ok: false; reason: string; message: string };
function admittedOwner(store: Store, taskId: string, owner: AssignmentOwner, now: Date, root?: string): AssignmentSnapshot | null {
  if (owner.kind !== "coordinator") return null; // A stable lead is identity, not a bearer credential.
  const row = store.handle.prepare("SELECT projects_json AS repos, revoked_at FROM credential WHERE id = ? AND kind = 'coordinator'").get(owner.id);
  if (row === undefined || row["revoked_at"] !== null) return null;
  let repos: unknown;
  try { repos = JSON.parse(String(row["repos"])); } catch { return null; }
  if (!Array.isArray(repos) || repos.some(r => typeof r !== "string")) return null;
  return assignmentOf(store, taskId, now, { principal: "coordinator", repos }, root);
}
export function claimAssignment(store: Store, taskId: string, owner: AssignmentOwner, now: Date, root?: string): MutationResult {
  return store.deciding<MutationResult>(() => admittedOwner(store, taskId, owner, now, root), () => {
    const current = admittedOwner(store, taskId, owner, now, root);
    if (current === null) return { ok: false, reason: "not-found", message: "No assignment is available in your projects." };
    if (current.owner?.kind === "lead" || current.owner?.active && current.owner.id !== owner.id) return { ok: false, reason: "owned", message: "Another lead already owns this assignment." };
    if (current.owner?.id !== owner.id) {
      store.recordAction({ at: now.toISOString(), actor: actorOf(owner), repo: current.repo,
        taskId: current.rootId, runId: null, action: OWNER_ACTION, outcome: "owner", source: "work" });
      store.bumpWake();
    }
    const assignment = admittedOwner(store, current.rootId, owner, now, root)!;
    noteAssignmentHandoff(store, assignment, now);
    noteAssignmentStatus(store, assignment, now);
    return { ok: true, assignment };
  }, changedResult);
}

/** Diagnostic only: artifact availability does not authorize or block a human
 * handoff. Deployment independently validates its actual native check. */
export function assignmentEvidenceIntact(store: Store, root: string, receipt: AssignmentReceipt): boolean {
  try {
    const family = store.taskFamilyOf(receipt.taskId, null, true);
    if (family === null || family.problem !== null || family.root.id !== receipt.rootId ||
      !family.versions.every(version => store.runsFor(version.refId).every(run =>
        store.artifactsFor(run.id).every(artifact => verifyArtifact(root, artifact).ok)))) return false;
    if (receipt.completionKind === "research-report") {
      const report = readVerifiedReport(store, root, store.lookupRef(receipt.taskId)!.id);
      return report?.ok === true && report.run === receipt.runId;
    }
    return receipt.completionKind !== null;
  } catch { return false; }
}

function acknowledgeCurrent(store: Store, current: AssignmentSnapshot, receiptDigest: string, actor: string, now: Date, root: string, access: AssignmentAccess): MutationResult {
  if (!/^[a-f0-9]{64}$/.test(receiptDigest) || current.receipt?.digest !== receiptDigest) return { ok: false, reason: "stale", message: "The result changed. Read the current assignment before checking it." };
  const receipt = current.receipt;
  // The nightly check of main is a check only (release-once.md, part 3): nobody completes it.
  if (store.handle.prepare("SELECT 1 AS hit FROM nightly_check WHERE task = ?").get(current.receipt!.taskId) !== undefined) return { ok: false, reason: "check-only", message: "The nightly check of main is only a check; it isn't completed." };
  // Toolroll is still proving its build stopped (stop-proof.ts): a wait that clears on its own, said as one, so a
  // release waits for it instead of stopping.
  if (current.state !== "ready-to-check" && current.state !== "complete" && current.need != null && "wait" in current.need && STOP_WAITS.has(current.need.wait)) {
    return { ok: false, reason: "stopping", message: `Toolroll is still making sure ${current.need.build === null ? "the build" : `build #${current.need.build}`} stopped. This clears on its own.` };
  }
  if (current.state !== "ready-to-check" && current.state !== "complete") return { ok: false, reason: "not-ready", message: "This assignment still has unresolved execution, scope or decisions." };
  // A release task completes only while its release approval stands for it (release-once.md, liveReleaseOf).
  const release = liveReleaseOf(store, current.receipt!.taskId, "complete", now);
  if (release.applies && !release.ok) return { ok: false, reason: "release", message: `This release can't be completed: ${release.why}.` };
  // A laptop's local owner (no password) completes ordinary work only: its exact act, still standing, and the one work
  // rule (scope.ts localWorkEligible), read here in the completion's own transaction, on every road that completes.
  const local = localCompletionRefusal(store, actor, [receipt.taskId, current.rootId], receipt.runId, root);
  if (local !== null) return local;
  // Who is completing, from trusted context (approval policy §1.7a): a person, or a machine credential (the lead's
  // token, a remote API run) that may complete ordinary work but is never the second person on protected work.
  const person = actor.startsWith("operator:") && !machineActing() ? actor.slice("operator:".length) : null;
  const marked = actor.startsWith("operator:") ? (person === null ? COMPLETION_BY_MACHINE : COMPLETION_BY_PERSON) : actor === AUTO_FINISH_ACTOR ? COMPLETION_AUTOMATIC : null;
  // A fast start's Accept backstop (fast-start.ts): a person only, and only a change that stayed small.
  const grown = fastCompletionProblem(store, receipt.taskId, receipt.runId, person);
  if (grown !== null) return { ok: false, reason: "not-ready", message: grown };
  if (current.state !== "complete") {
    // The one readiness guard: a failed or missing required check, an unresolved requirement or any standing failure refuses.
    const blockers = current.readiness?.blockers ?? [];
    if (blockers.length > 0) return { ok: false, reason: "not-ready", message: blockers.map(one => one.message).join(" ") };
    const standing = olderStoreSafe(() => candidateReviewStanding(store, receipt.runId, receipt.head, receipt.scopeDigest), null);
    if (standing !== null) {
      // A requirement the review left to a person is answered by a person: never by the lead, a coordinator or an API run.
      if (person === null && standing.unconfirmed !== null) return { ok: false, reason: "person-required", message: `${standing.unconfirmed} A person checks that and accepts it.` };
      const standingBlockers = reviewStandingBlockers(standing, { report: receipt.completionKind === "research-report" });
      if (standingBlockers.length > 0) return { ok: false, reason: "not-ready", message: standingBlockers.map(one => one.message).join(" ") };
    }
    // v102: declared paths are only a promise. A result whose actual diff reaches protected files, on a
    // scope one person approved, completes only by someone else — two people have then seen the work.
    const problem = store.protectedResultProblem(receipt.taskId, familyChangedFiles(store, receipt.taskId, receipt.runId, root), person);
    if (problem !== null) return { ok: false, reason: "approval-rules", message: problem };
    store.recordAction({ at: now.toISOString(), actor, repo: current.repo,
      taskId: current.rootId, runId: receipt.runId, action: CHECK_ACTION, outcome: receiptDigest, source: "work", detail: marked });
    const ref = store.lookupRef(current.rootId);
    // Whose act this is, even outside a command that named its person: the operator who marked it.
    const by = currentActor() ?? (actor.startsWith("operator:") ? { account: actor.slice("operator:".length), lead: false } : null);
    if (ref !== null) store.noteTaskAct(ref.id, "completed", now, undefined, by);
    store.bumpWake();
  } else if (person !== null && (personCompletionOwed(store, receipt.taskId, receipt.runId, receiptDigest, person, root)
    // Completed exactly this receipt, by a machine or the lead only (stranger 17, review round 2): a person's own yes to it
    // is recorded, so it answers the requirements only a person checks. Never for a completion that is history (its
    // receipt has changed since): that would complete today's receipt past its blockers.
    || (current.completion !== null && current.completion.digest === receiptDigest && current.completion.historical !== true && current.completion.person === undefined))) {
    // Already complete, but no person's completion is on record that lets protected work publish (a machine's, or one
    // from before completions said who made them), or that answers a person's checks: this person's completion is
    // recorded now (approval policy §1.7a). It grants nothing a person completing it in the first place wouldn't have.
    store.recordAction({ at: now.toISOString(), actor, repo: current.repo,
      taskId: current.rootId, runId: receipt.runId, action: CHECK_ACTION, outcome: receiptDigest, source: "work", detail: COMPLETION_BY_PERSON });
    store.bumpWake();
  }
  const assignment = assignmentOf(store, current.rootId, now, access, root)!;
  noteAssignmentStatus(store, assignment, now);
  return { ok: true, assignment };
}

export function checkAssignment(store: Store, taskId: string, receiptDigest: string, owner: AssignmentOwner, now: Date, root = evidenceRoot(homedir())): MutationResult {
  return store.deciding<MutationResult>(() => admittedOwner(store, taskId, owner, now, root), () => {
    const current = admittedOwner(store, taskId, owner, now, root);
    if (current === null) return { ok: false, reason: "not-found", message: "No assignment is available in your projects." };
    if (current.owner?.kind !== owner.kind || current.owner.id !== owner.id || !current.owner.active) return { ok: false, reason: "not-owner", message: "Claim this assignment before checking its handoff." };
    return acknowledgeCurrent(store, current, receiptDigest, actorOf(owner), now, root, { principal: "coordinator", repos: [current.repo!] });
  }, changedResult);
}

export function askAboutResult(store: Store, taskId: string, digest: string, who: VerifiedApprover, now: Date, root?: string): void {
  if (!reproveApprover(store, who).ok) return;
  const current = store.taskFamilyOf(taskId, who.repos, false)?.current;
  if (!current || !store.accountCanAccess(who.name, current.repo)) return;
  const receipt = assignmentOf(store, taskId, now, { principal: "operator", repos: who.repos }, root)?.receipt;
  if (receipt?.digest === digest && !machineActing()) fastCompletionProblem(store, receipt.taskId, receipt.runId, who.name);
}

const changedResult = () => ({ ok: false as const, reason: "retry", message: new SaveChanged().message });

function checkingResult<T extends Finished>(store: Store, taskId: string, digest: string, who: VerifiedApprover, now: Date, root: string, save: () => T): T | ReturnType<typeof changedResult> {
  return store.deciding<T | ReturnType<typeof changedResult>>(() => askAboutResult(store, taskId, digest, who, now, root), save, changedResult);
}

/** The signed-in user can mark the same exact receipt handled without taking
 * lead ownership. This records review, never check success or new authority. */
export function checkAssignmentAsOperator(store: Store, taskId: string, receiptDigest: string, who: VerifiedApprover, now: Date, root = evidenceRoot(homedir())): MutationResult {
  // Completing is this person's act (or their lead's): it never pings them.
  return withActor(currentActor() ?? { account: who.name, lead: false }, () => checkingResult(store, taskId, receiptDigest, who, now, root, (): MutationResult => {
    if (!reproveApprover(store, who).ok) return { ok: false, reason: "unauthenticated", message: "Sign in again before marking this result complete." };
    const access: AssignmentAccess = { principal: "operator", repos: who.repos };
    const current = assignmentOf(store, taskId, now, access, root);
    if (current === null || !store.accountCanAccess(who.name, current.repo)) return { ok: false, reason: "not-found", message: "No assignment is available in your projects." };
    return acknowledgeCurrent(store, current, receiptDigest, `operator:${who.name}`, now, root, access);
  }));
}

/**
 * Finish a green result on Toolroll's own (auto-finish.ts): the completion `task accept --finish` makes when nothing is
 * owed, on the exact receipt read, by the machine actor AUTO_FINISH_ACTOR and marked COMPLETION_AUTOMATIC. Everything is
 * read again in this one transaction, and every completion guard still applies (acknowledgeCurrent): a failed or
 * missing check, an unresolved requirement or HIGH finding, protected work (a machine is never the second person), a
 * fast start (a person accepts it), a release task or the nightly check refuses. So does anything a person still owes
 * (owedAcceptance: their own check of manual-only criteria, or an exception), and any result whose project check didn't
 * pass. A refusal changes nothing: the result stays Ready for a person.
 */
export function finishAutomatically(store: Store, taskId: string, receiptDigest: string, now: Date, root = evidenceRoot(homedir())): MutationResult {
  return withActor({ account: AUTO_FINISH_ACTOR, lead: false }, () => store.deciding<MutationResult>(
    () => assignmentOf(store, taskId, now, { principal: "operator", repos: null }, root), () => {
    const access: AssignmentAccess = { principal: "operator", repos: null };
    const current = assignmentOf(store, taskId, now, access, root);
    if (current === null || current.repo === null) return { ok: false, reason: "not-found", message: "No assignment is available." };
    // Fast mode and the project setting, read again here: a switch to Secure mode or the setting turned off after the
    // worker chose this project is seen (transact is BEGIN IMMEDIATE, so a change in flight lands first or waits).
    if (!autoFinishApplies(store, current.repo, now)) return { ok: false, reason: "off", message: "Green results don't finish automatically for this project now." };
    if (current.state !== "ready-to-check") return { ok: false, reason: "not-ready", message: "Only a Ready result finishes automatically." };
    const receipt = current.receipt;
    if (receipt === null || receipt.digest !== receiptDigest) return { ok: false, reason: "stale", message: "The result changed. Read the current assignment before finishing it." };
    const notGreen = notGreenReason(store, receipt, current);
    if (notGreen !== null) return { ok: false, ...notGreen };
    // A release task completes only on its own release approval, by a person or its sealed automatic approval: never here.
    const chain = store.revisionAncestryStatus(receipt.taskId);
    if (chain.problem !== null || (chain.chain.length === 0 ? [receipt.taskId] : chain.chain).some(id => store.getScope(id)?.releaseTerms != null)) {
      return { ok: false, reason: "release", message: "A release finishes through its own release approval." };
    }
    return acknowledgeCurrent(store, current, receiptDigest, AUTO_FINISH_ACTOR, now, root, access);
  }, changedResult));
}

/**
 * The one rule for a green result (auto-finish.ts), read from a receipt, its automatic review and its readiness
 * blockers: a build whose automatic review finished with no HIGH finding (none, pending or not reviewed waits for a
 * person; a project with review off has no review, so nothing there finishes on its own), whose checks passed, with no
 * readiness blocker (a failed or missing required check, an unresolved requirement or HIGH finding) and nothing a person
 * still owes (owedAcceptance). The sweep can rule out a result before taking the writer lock. A pass never
 * authorizes a finish. finishAutomatically applies this rule again inside the transaction on a fresh read.
 */
export function notGreenReason(store: Store, receipt: AssignmentReceipt, current: AssignmentSnapshot): { reason: string; message: string } | null {
  const standing = candidateReviewStanding(store, receipt.runId, receipt.head, receipt.scopeDigest);
  if ((receipt.completionKind !== "verified-build" && receipt.completionKind !== "checked-build") || receipt.checks.status !== "passed") {
    return { reason: "not-ready", message: "Only a result whose checks passed finishes automatically." };
  }
  const review = current.review;
  const blockers = current.readiness?.blockers ?? [];
  if (standing !== undefined) {
    const standingBlockers = reviewStandingBlockers(standing, { requireReview: true, report: false });
    if (standingBlockers.length > 0) {
      return { reason: "not-ready", message: standingBlockers.map(one => one.message).join(" ") };
    }
  } else if (review === null || review.run !== receipt.runId || review.state !== "reviewed" || review.sentBackAs !== null || review.high.length > 0) {
    return { reason: "not-ready", message: "Only a result whose automatic review finished with no HIGH finding finishes automatically." };
  }
  if (blockers.length > 0) return { reason: "not-ready", message: blockers.map(one => one.message).join(" ") };
  // Read from the requirements themselves: the stored reasons can say only that the review is still owed, which hides that
  // a requirement is a person's to check. Nothing but their acceptance answers one.
  if (receipt.proofAcceptance === null && (receipt.proof?.matrix ?? []).some(row => row.state === "manual-review")) {
    return { reason: "person-required", message: "A person still needs to check this result." };
  }
  if (owedAcceptance(receipt, blockers) !== null) return { reason: "person-required", message: "A person still needs to check this result." };
  return null;
}

/** The acceptance's own ledger act, as a separate Accept request records it. */
export const ACCEPT_ACTION = "task accept-proof";

/** Only a person's check stands between this result and done: its proof is short for that alone, and nobody accepted it. */
export function personCheckPending(receipt: AssignmentReceipt | null): boolean {
  return receipt !== null && receipt.proofAcceptance === null && manualReviewOnly(receipt.proof === null ? null : { verdict: receipt.proof.verdict, reasons: receipt.proof.reasons, matrix: receipt.proof.matrix });
}

type Finished = { ok: true } | { ok: false; reason: string; message: string };
class Undone extends Error { constructor(readonly result: { ok: false; reason: string; message: string }) { super(result.message); } }

/** An acceptance this receipt owes before it finishes, by the result page's own rule: the person's own check
 * (no reason needed), or an exception a report that doesn't match its changes needs a reason for. Null when
 * Accept and finish is a plain completion: nothing is owed (no proof, a failed check, or a verified result),
 * or it was already accepted. */
export function owedAcceptance(receipt: AssignmentReceipt | null, blockers: readonly CompletionBlocker[] = []): "person-check" | "exception" | null {
  if (receipt === null || receipt.proofAcceptance !== null) return null;
  if (personCheckPending(receipt)) return "person-check";
  // An unresolved requirement is resolved only by an acceptance that says why.
  if (blockers.some(one => one.key === "criteria")) return "exception";
  return cantAcceptYetOf(receipt.proof?.verdict ?? null, receipt.proof?.reasons ?? [], false) === ACCEPT_NEEDS_REASON ? "exception" : null;
}

/** Accept and finish: the person's acceptance of the exact result they read and its completion, in one
 * transaction. Whether an acceptance is owed is decided here, against the receipt as it stands: only a
 * person's own check or a reasoned exception records one (with its ledger act); an exception without its
 * reason is refused; anything else is the plain completion Mark complete always was. The completion names the receipt the acceptance produced, under the
 * same digest a separate Accept then Mark complete leave. `receiptDigest` is the receipt as read, before
 * accepting (`runId`, when named, must be its run); any other change refuses both, and a refused completion
 * keeps no acceptance. `finish` completes the receipt (Mark complete by default; Complete and open a pull
 * request passes its own). */
export const ACCEPT_PROVED_ACTION = "accept proved";

/** ADR 0005: whether a phone's approvals window (or an Accept that opens one) may carry accepting this result as read:
 * not publishing, not an exception, no release terms, and no protected work — protection read from the project's rules,
 * the result's changed files (unreadable counts as protected) and the declared paths of the receipt's own task and every
 * task it revises (a missing scope or a broken ancestry counts as protected), never from whether separation of duties is
 * already met, and never from the task id a caller named (a root resolves to its current revision). One rule for the
 * challenge's hint and the domain gate. */
export function acceptWindowCovers(store: Store, before: AssignmentSnapshot, publish: boolean, root: string): boolean {
  const receipt = before.receipt;
  const owed = before.state === "ready-to-check" ? owedAcceptance(receipt, before.readiness?.blockers ?? []) : null;
  if (publish || owed === "exception" || receipt === null || before.repo === null) return false;
  return resultSessionAllowed(store, receipt.taskId, receipt.runId, root);
}

export function resultSessionAllowed(store: Store, taskId: string, runId: number, root: string): boolean {
  const run = store.getRun(runId);
  const ref = run && store.refById(run.taskRef);
  if (!ref?.repo || ref.externalId !== taskId || store.proofAcceptance(runId)?.note != null) return false;
  const ancestry = store.revisionAncestryStatus(taskId);
  if (ancestry.problem !== null || ancestry.chain.length === 0) return false;
  const scopes = ancestry.chain.map(id => store.getScope(id));
  if (scopes.some(scope => !scope || releaseCheckScope(scope)) || ancestry.chain.some(id => belongsToRelease(store, id))) return false;
  const rules = store.approvalRules(ref.repo);
  if (rules.protectProject) return false;
  if (rules.protectedPaths.length === 0) return true;
  if (scopes.some(scope => scope === null || isProtectedWork(rules, [...scope.touches]))) return false;
  const changed = familyChangedFiles(store, taskId, runId, root);
  return changed !== null && protectedChanges(rules, changed).length === 0;
}

export function acceptAndCompleteAsOperator(store: Store, taskId: string, input: { runId: number | null; receiptDigest: string; note: string | null; publish?: boolean; passkey?: PasskeyActionProof },
  who: VerifiedApprover, now: Date, root = evidenceRoot(homedir()),
  finish: (digest: string) => Finished = digest => checkAssignmentAsOperator(store, taskId, digest, who, now, root)): Finished {
  try {
    // A savepoint inside the transaction: a refused completion takes its acceptance back with it even when a caller's
    // own transaction holds this one (the terminal's local accept, a chat tap), not only when this one is outermost.
    return withActor(currentActor() ?? { account: who.name, lead: false }, () => checkingResult(store, taskId, input.receiptDigest, who, now, root, () => store.savepoint((): Finished => {
      if (!reproveApprover(store, who).ok) return { ok: false, reason: "unauthenticated", message: "Sign in again before accepting this result." };
      const access: AssignmentAccess = { principal: "operator", repos: who.repos };
      const before = assignmentOf(store, taskId, now, access, root);
      if (before === null || !store.accountCanAccess(who.name, before.repo)) return { ok: false, reason: "not-found", message: "No assignment is available in your projects." };
      const receipt = before.receipt;
      if (receipt === null || (input.runId !== null && receipt.runId !== input.runId) || !/^[a-f0-9]{64}$/.test(input.receiptDigest) || receipt.digest !== input.receiptDigest) {
        return { ok: false, reason: "stale", message: "This result changed. Open the current result before accepting it." };
      }
      const owed = before.state === "ready-to-check" ? owedAcceptance(receipt, before.readiness?.blockers ?? []) : null;
      // Every refusal that doesn't need the proof comes before a passkey assertion is consumed.
      // A local owner's acceptance: the same rule as its completion, before any acceptance is written.
      const local = localCompletionRefusal(store, `operator:${who.name}`, [receipt.taskId, taskId, before.rootId], receipt.runId, root);
      if (local !== null) return local;
      // An exception is accepted only with its reason: never a completion that skips it.
      if (owed === "exception" && input.note === null) return { ok: false, reason: "needs-reason", message: `${ACCEPT_NEEDS_REASON}.` };
      // A person's own check is a person's, whoever holds the approver: never the lead's token or a remote API token in
      // this chain (local-owner plan v2, item 4), whatever the caller decided before calling.
      if ((owed === "person-check" || input.passkey !== undefined) && machineActing()) return { ok: false, reason: "person-required", message: MACHINE_CANT_CHECK };
      // ADR 0005: a paired phone's passkey, verified and consumed (or its approvals window re-checked) inside this
      // savepoint, so proof, acceptance and completion commit or roll back together; every refusal after it is Undone.
      let passkeyProof: { outcome: "passkey" | "passkey-fresh"; detail: string } | null = null;
      if (input.passkey !== undefined) {
        const routine = acceptWindowCovers(store, before, false, root);
        const lease = usesPasskeyLease(input.passkey);
        if (lease && !routine) return { ok: false, reason: "step-up-required", message: "Confirm with your passkey to accept this result." };
        const verified = usesPasskeyLease(input.passkey) && !input.publish && !input.passkey.challenge
          ? verifyPasskeyLease(store, { verb: "accept", accountName: who.name, repo: before.repo, proof: input.passkey, now })
          : verifyBoundPhoneAction(store, {
            accountName: who.name,
            repo: before.repo,
            verb: "accept",
            // Publishing binds where the pull request opens, read from the live grant here, in this transaction.
            expectedBinding: acceptBindingOf({ taskId, runId: input.runId, receiptDigest: input.receiptDigest, note: input.note, publish: input.publish === true,
              destination: input.publish === true ? publishDestinationForRun(store, receipt.runId) : undefined }, receipt.runId),
            proof: input.passkey,
            now,
            ...(routine && !input.publish ? { startsLease: { minutes: deviceApprovalWindowMinutes(store, input.passkey.deviceId) } } : {}),
          });
        // A binding that no longer matches (where it publishes changed since the challenge) is a change, not a failed proof.
        if (!verified.ok) return { ok: false, reason: verified.code === "step_up_required" ? "step-up-required" : verified.code === "binding_mismatch" ? "changed" : "unauthenticated", message: verified.message };
        passkeyProof = {
          outcome: lease ? "passkey-fresh" : "passkey",
          detail: passkeyProofDetail({ at: now, ...(lease ? { provedAtMs: verified.provedAtMs } : {}), generation: verified.accountGeneration, digest: receipt.digest, verb: "accept",
            credentialId: verified.credentialId, pairedDeviceId: verified.deviceId, be: verified.be, bs: verified.bs }),
        };
      }
      let digest = receipt.digest;
      if (owed !== null) {
        store.acceptProof(receipt.runId, who.name, input.note, now);
        store.recordAction({ at: now.toISOString(), actor: who.name, repo: before.repo, taskId, runId: null, action: ACCEPT_ACTION, outcome: "accepted", source: "request" });
        const accepted = assignmentOf(store, taskId, now, access, root)?.receipt ?? null;
        if (accepted === null || accepted.runId !== receipt.runId) throw new Undone({ ok: false, reason: "stale", message: "This result changed. Open the current result before accepting it." });
        digest = accepted.digest;
      }
      if (passkeyProof !== null) {
        store.recordAction({ at: now.toISOString(), actor: who.name, repo: before.repo, taskId, runId: receipt.runId, action: ACCEPT_PROVED_ACTION, outcome: passkeyProof.outcome, source: "request", detail: passkeyProof.detail });
      }
      const done = finish(digest);
      if (!done.ok) throw new Undone(done);
      return done;
    })));
  } catch (error) {
    if (error instanceof Undone) return error.result;
    throw error;
  }
}

function noteAssignmentHandoff(store: Store, assignment: AssignmentSnapshot, now: Date): void {
  if (!assignment.owner?.active || assignment.handoff === null || assignment.handoff.acknowledged) return;
  const ref = store.lookupRef(assignment.rootId);
  if (!ref || !ref.repo) return;
  store.enqueueNotification({ dedupeKey: `assignment:${ref.id}:${assignment.owner.id}:${assignment.handoff.digest}`,
    kind: "assignment-handoff", source: { taskRef: ref.id }, subject: assignment.state === "cancelled" ? "Assignment cancelled" : assignment.state === "ready-to-check" ? "Ready" : "Assignment needs a decision",
    body: assignment.detail, link: `/t/${encodeURIComponent(assignment.rootId)}` }, now);
}

/** The ordinary worker reconciles at most 50 owned roots per pass, and skips a
 * pass when nothing moved (sweep-gate.ts). A lost wakeup is recovered after
 * restart; immutable notification keys dedupe it. */
export function syncAssignmentHandoffs(store: Store, now: Date, repos: readonly string[], root?: string): void {
  if (repos.length === 0) return;
  const key = `assignment-handoff:${digest([...new Set(repos)].sort())}`;
  sweepIfMoved(store, key, now, () => {
    const rows = store.handle.prepare(`SELECT t.id,t.external_id FROM task_ref t WHERE t.backend = 'built-in' AND t.revision_of IS NULL
      AND t.repo IN (SELECT value FROM json_each(?)) AND t.id > ?
      AND (t.coordinator_cid IS NOT NULL OR EXISTS(SELECT 1 FROM team_task_owner o WHERE o.task_ref=t.id) OR EXISTS (SELECT 1 FROM action_ledger a WHERE a.task_id = t.external_id AND a.action = ?))
      ORDER BY t.id LIMIT 50`).all(JSON.stringify(repos), store.serviceCursor(key), OWNER_ACTION);
    // Each root projected before any write lock, then written in a short transaction of its own (sweep-gate.ts
    // commitObserved): the whole page in one transaction held the write lock for 0.4 s on an owner-size copy, and
    // every other process's writes waited behind it. An unowned root writes nothing and takes no lock.
    let left = false;
    for (const row of rows) {
      if (!commitObserved(store, () => assignmentOf(store, String(row["external_id"]), now, { principal: "operator", repos }, root),
        assignment => { noteAssignmentHandoff(store, assignment, now); noteAssignmentStatus(store, assignment, now); },
        assignment => !assignment.owner?.active)) left = true;
    }
    // A root that kept moving is left for the next pass: the page stays where it is until every root on it is recorded.
    if (!left) moveSweepCursor(store, key, rows.length < 50 ? 0 : Number(rows.at(-1)!["id"]), now);
  });
}

/** The history of assignment handoffs sent to people (the `assignment-handoff` notifications), read by cursor. It is
 * not a delivery path: nothing is saved, replayed or acknowledged here. Leads receive their updates through the
 * assignment inbox (assignment-delivery.ts), the one road results take to a lead. */
export function assignmentUpdates(store: Store, now: Date, access: AssignmentAccess, query: { after: number; limit: number }, root?: string) {
  const after = Number.isSafeInteger(query.after) && query.after >= 0 ? query.after : 0;
  const limit = Math.max(1, Math.min(100, Math.floor(query.limit) || 50));
  const rows = store.handle.prepare(`SELECT n.id,n.task_id,n.dedupe_key,n.created_at FROM notification n
    JOIN task_ref t ON t.id = n.task_ref AND t.backend = 'built-in' AND t.external_id = n.task_id AND t.repo = n.project
    WHERE n.id > ? AND n.kind = 'assignment-handoff' AND n.provenance_scope = 'task'
      AND (? = 1 OR n.project IN (SELECT value FROM json_each(?))) ORDER BY n.id LIMIT ?`)
    .all(after, access.repos === null ? 1 : 0, JSON.stringify(access.repos ?? []), limit + 1);
  const page = rows.slice(0, limit);
  const events = page.flatMap(row => {
    const assignment = assignmentOf(store, String(row["task_id"]), now, access, root);
    if (assignment === null) return [];
    const parts = String(row["dedupe_key"]).split(":");
    const receiptDigest = parts.at(-1)!;
    return [{ id: Number(row["id"]), createdAt: String(row["created_at"]), rootId: assignment.rootId, digest: receiptDigest,
      superseded: assignment.handoff?.digest !== receiptDigest || assignment.owner?.id !== parts.at(-2), assignment: assignmentBrief(assignment)! }];
  });
  return { events, nextCursor: page.length === 0 ? after : Number(page.at(-1)!["id"]), hasMore: rows.length > limit };
}

/** The waits of a build Toolroll is still proving stopped by itself (needs-you.ts processNeedOf). */
const STOP_WAITS: ReadonlySet<string> = new Set(["build-finishing", "build-checking", "build-stopping"]);

/**
 * Local-owner slice 0 (docs/plans/local-owner-acts.md): when a laptop's local owner (no password) is the one completing
 * or accepting, the refusal it hears, or null (anyone else, or an ordinary result it may complete). The owner must be
 * in flight, still standing, acting as exactly `complete-task`, completing as itself; and every task named (the result's
 * own and its family's root) must pass the shared work rule — no release, no protected work (declared or actually
 * changed), nothing a coordinator filed. Read inside the completion's transaction.
 */
/** What refuses this person's completion of this exact result for who they are, read as acknowledgeCurrent reads it:
 * a local owner's work rule (their own password-free session), a fast start that grew (or no person acting), or
 * protected work this person may not complete. The result page reads
 * it before it offers Accept or Mark complete, so it never offers a completion the server refuses. Words only here:
 * acknowledgeCurrent still checks both at the write. */
export function personCompletionRefusal(store: Store, taskId: string, runId: number, person: string | null, root: string,
  local: { rootId: string } | null = null): string | null {
  // A password-free local owner's own session first, as the completion checks it first (localCompletionRefusal).
  const own = local === null || person === null ? null : localOwnerCompletionProblem(store, person, [taskId, local.rootId], runId, root);
  return own ?? fastCompletionProblem(store, taskId, runId, person) ?? store.protectedResultProblem(taskId, familyChangedFiles(store, taskId, runId, root), person);
}

export function localCompletionRefusal(store: Store, actor: string, taskIds: readonly string[], runId: number, root: string): { ok: false; reason: string; message: string } | null {
  const local = currentLocalOwner();
  if (local === null) return null;
  if (!localOwnerInFlight(local) || !localOwnerStandsNow(store, local)) return { ok: false, reason: "local-owner", message: LOCAL_OWNER_LAPSED };
  if (local.act !== "complete-task" || actor !== `operator:${local.account}`) return { ok: false, reason: "local-owner", message: `This needs your password. ${localOwnerThen(store, local.account)}` };
  const problem = localOwnerCompletionProblem(store, local.account, taskIds, runId, root);
  return problem === null ? null : { ok: false, reason: "local-owner", message: problem };
}

/** What the local owner is told to do instead: set a password first, or the refusal's own words. */
function localOwnerThen(store: Store, account: string): string {
  const instead = localOwnerRefusal(store.accountOf(account)?.passwordSet === true, "/");
  return instead.action === "Set a password" ? "Set a password first: run `toolroll password set`." : instead.message;
}

/** The one work rule a local owner's completion meets (scope.ts localWorkEligible), with what to do instead: the
 * completion reads it in its own transaction (localCompletionRefusal), the result page before it offers Accept. */
export function localOwnerCompletionProblem(store: Store, account: string, taskIds: readonly string[], runId: number, root: string): string | null {
  // An earlier build in the family whose inventory is missing, and that its record doesn't prove committed nothing, is
  // unknown here, and unknown counts as protected (localWorkEligible).
  const changed = familyChangedFiles(store, taskIds[0]!, runId, root, { missing: "unknown" });
  for (const taskId of new Set(taskIds)) {
    const eligible = localWorkEligible(store, account, taskId, { act: "complete", changed });
    if (!eligible.ok) return `${eligible.message} ${localOwnerThen(store, account)}`;
  }
  return null;
}

// ---- Local owner, slice 1 (docs/plans/local-owner-acts.md §3): accept a result in the terminal. Kept last.

/** What a machine caller hears when the result owes a person's own check. */
export const MACHINE_CANT_CHECK = "Only a person can say they checked this result. Open it in Toolroll and accept it there.";
/** The terminal's accept, as the ledger keeps it: the exact request (run and receipt as read) and the receipt it made. */
export const LOCAL_ACCEPT_ACTION = "task complete (local owner)";

/** What the terminal's accept answers: done (or done already, by this same request), or why not. */
export type LocalAcceptance =
  | { ok: true; replayed: boolean; accepted: "person-check" | "exception" | null; assignment: AssignmentSnapshot }
  | { ok: false; reason: string; message: string };

const LOCAL_STALE = { ok: false as const, reason: "stale", message: "This result changed. Look at the new one before accepting it." };

/** This owner's earlier terminal accept of exactly this run and receipt, from its ledger binding; null when none. */
function localAcceptanceOf(store: Store, rootId: string, account: string, runId: number, digest: string, request: { checked: boolean; reason: string | null }):
  { completed: string; accepted: "person-check" | "exception" | null; same: boolean } | null {
  const rows = store.handle.prepare("SELECT outcome, detail FROM action_ledger WHERE action = ? AND task_id = ? AND actor = ? AND run_id = ? ORDER BY id DESC")
    .all(LOCAL_ACCEPT_ACTION, rootId, `operator:${account}`, runId);
  for (const row of rows) {
    let detail: unknown;
    try { detail = JSON.parse(String(row["detail"] ?? "")); } catch { continue; }
    const bound = detail as { v?: unknown; digest?: unknown; completed?: unknown; checked?: unknown; reason?: unknown };
    if (bound.v !== 1 || bound.digest !== digest || typeof bound.completed !== "string") continue;
    const outcome = String(row["outcome"]);
    // A replay is the whole request again (Codex review 3, finding 2): the same pins, the same "I checked it", the same
    // reason. Anything else about an accepted result is a different request, never reported as saved.
    const same = bound.checked === request.checked && (bound.reason ?? null) === request.reason;
    return { completed: bound.completed, accepted: outcome === "person-check" || outcome === "exception" ? outcome : null, same };
  }
  return null;
}

/**
 * The terminal's Accept (local-owner plan §3, slice 1): the laptop's local owner, with no password, accepts the exact
 * result its screen read (`runId` and `receiptDigest`, pinned when the screen opened) and completes it, in one
 * transaction. Never a password check: the owner is the one in flight now, acting as exactly `complete-task`, still
 * standing (local mode on at its generation, the account at its generation), and the approver is minted from that,
 * then re-proved by `acceptAndCompleteAsOperator`, which keeps every rule a completion has (exact receipt and run,
 * project access, slice 0's work rule, failed-check and protected-work blockers, rollback of the acceptance if the
 * completion is refused). What is owed decides what the request must carry: a person's own check needs `checked`, an
 * exception needs `reason` (already trimmed and validated by the command). The request and the receipt it produced are
 * recorded; the same request again answers "already" after re-proving the owner, and writes nothing.
 */
export function completeAsLocalOwner(store: Store, taskId: string, input: { runId: number; receiptDigest: string; checked: boolean; reason: string | null },
  now: Date, root = evidenceRoot(homedir())): LocalAcceptance {
  try {
    return store.deciding<LocalAcceptance>(() => {
      const local = localActNow(store, "complete-task");
      if (!local) return;
      const standing = verifyApproverStanding(store, local.account, local.accountGeneration, store.knownRepos().filter(repo => store.accountCanAccess(local.account, repo)));
      if (standing.ok) askAboutResult(store, taskId, input.receiptDigest, standing.who, now, root);
    }, () => {
      const local = localActNow(store, "complete-task");
      if (local === null) return { ok: false, reason: "local-owner", message: LOCAL_OWNER_LAPSED };
      const standing = verifyApproverStanding(store, local.account, local.accountGeneration, store.knownRepos().filter(repo => store.accountCanAccess(local.account, repo)));
      if (!standing.ok) return { ok: false, reason: "local-owner", message: LOCAL_OWNER_LAPSED };
      const who = standing.who;
      const access: AssignmentAccess = { principal: "operator", repos: who.repos };
      const before = assignmentOf(store, taskId, now, access, root);
      if (before === null || !store.accountCanAccess(who.name, before.repo)) return { ok: false, reason: "not-found", message: "That task is unavailable in your projects." };
      // The same request again: recognised from its binding and the receipt it produced, with the owner proved above.
      const bound = localAcceptanceOf(store, before.rootId, who.name, input.runId, input.receiptDigest, { checked: input.checked, reason: input.reason });
      if (bound !== null && !bound.same) return { ok: false, reason: "already-complete", message: "This result is already accepted." };
      if (bound !== null) {
        return before.state === "complete" && before.receipt?.runId === input.runId && before.receipt.digest === bound.completed
          ? { ok: true, replayed: true, accepted: bound.accepted, assignment: before } : LOCAL_STALE;
      }
      const receipt = before.receipt;
      if (receipt === null || receipt.runId !== input.runId || receipt.digest !== input.receiptDigest) return LOCAL_STALE;
      if (before.state === "complete") return { ok: false, reason: "already-complete", message: "This result is already accepted." };
      const owed = before.state === "ready-to-check" ? owedAcceptance(receipt, before.readiness?.blockers ?? []) : null;
      if (owed === "person-check" && !input.checked) return { ok: false, reason: "needs-check", message: "This result needs your own check. Look at it, then say you checked it." };
      if (owed === "exception" && input.reason === null) return { ok: false, reason: "needs-reason", message: `${ACCEPT_NEEDS_REASON}.` };
      const done = acceptAndCompleteAsOperator(store, taskId, { runId: input.runId, receiptDigest: input.receiptDigest, note: owed === null ? null : input.reason }, who, now, root);
      if (!done.ok) throw new Undone(done);
      const after = assignmentOf(store, taskId, now, access, root);
      if (after === null || after.state !== "complete" || after.receipt?.runId !== input.runId) throw new Undone(LOCAL_STALE);
      store.recordAction({ at: now.toISOString(), actor: `operator:${who.name}`, repo: after.repo, taskId: after.rootId, runId: input.runId, action: LOCAL_ACCEPT_ACTION,
        outcome: owed ?? "completed", source: "request",
        detail: JSON.stringify({ v: 1, digest: input.receiptDigest, completed: after.receipt.digest, checked: input.checked, reason: input.reason, via: local.transport }) });
      return { ok: true, replayed: false, accepted: owed, assignment: after };
    }, changedResult);
  } catch (error) {
    if (error instanceof Undone) return error.result;
    // Store.transact's own re-check found the bound owner no longer standing: the same refusal, said, never a crash.
    if (error instanceof Error && error.message === LOCAL_OWNER_LAPSED) return { ok: false, reason: "local-owner", message: LOCAL_OWNER_LAPSED };
    throw error;
  }
}
