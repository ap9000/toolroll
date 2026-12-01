/**
 * Pure non-HTML task, board, queue, and approval projections shared by the console,
 * engine API, and SSR views. Zero HTML/kit/chrome/when-html dependencies.
 */
import { createHash } from "node:crypto";
import { isAcpProfile } from "./acp-agents.js";
import type { AgentChoice } from "./agentconfig.js";
import { gateWords } from "./approval-policy.js";
import { EVIDENCE_WORDS, revisionWords } from "./approval-summary.js";
import type { FormView } from "./contracts/console-api.js";
import { chipOfHeadline, type ChipTone } from "./design/kit.js";
import type { DispatchDiagnosis } from "./dispatch.js";
import { readAuthModeStrict } from "./keys.js";
import { agentModelName } from "./model-names.js";
import { ASK_LABEL, startBuilderHref } from "./needs-you.js";
import type { parseBaseTreeSnapshot } from "./peek.js";
import type { RouteOverride, RouteProjection } from "./phase-routing.js";
import { oneLineOf } from "./plain-words.js";
import type { MilestoneState } from "./plan.js";
import type { ContractChange } from "./planner-source.js";
import type { Phase } from "./provider.js";
import type { FeedbackImage } from "./result-review.js";
import type { Runner } from "./runner.js";
import { scopeAuthorityOf, type AcceptanceCriterion, type Scope, type UnattendedPermissionMode } from "./scope.js";
import type { Decision, PlanRevisionKind, PlanRevisionStatus, Publication, RevisionLineage, Run, Store, TaskState } from "./store.js";
import { safePrUrl, taskLinkOf } from "./task-link.js";
import { HEADLINES, stageOfDispatch, taskStatusOf, type Headline } from "./task-status.js";
import type { WorkIndexGroup, WorkIndexItem, WorkIndexPage } from "./work-index.js";
import type { DisplayStatus, PublicationFacts, WorkFacts } from "./workspace-projection.js";

/** What the task and approval views show about a drafted plan's contract
 * (contract handoff, task 1). A problem is a named problem, never a blank. */
export type PlanContractView =
  | { run: number; problem: string }
  | {
      run: number;
      sourceDigest: string;
      /** Whether a scope was filed before planning (false: legacy road). */
      filed: boolean;
      amendment: string | null;
      changes: ContractChange[];
      changeWords: string[];
      /** The proposed terms are still exactly the scope row. */
      current: boolean;
      /** A revision: the terms before planning were copied from the previous version, not filed by a person. */
      revision?: boolean;
    };

/** "claude" + "opus" → "Claude Opus"; "claude-opus-5-5" → "Claude Opus 5.5"; anything else keeps its exact id. */
export function agentNameWords(provider: string, model: string | null): string {
  return agentModelName(provider, model);
}

/** One plain sentence for a revision (approval critique, Oct 2):
 * "Fixes what build #9 missed: <criterion>." The notes, paths and lineage
 * stay in the Details fold. */
export function revisionSentence(revision: Extract<RevisionView, { sourceRun: number }>, acceptance: readonly AcceptanceCriterion[]): string {
  const build = `build #${revision.sourceRun}`;
  if (revision.kind === "ci-repair") return `Fixes the checks that failed in ${build}.`;
  const clean = (text: string): string => oneLineOf(text, 280).replace(/[.\s]+$/, "");
  if (revision.kind === "criterion-repair") {
    const ids = revision.comments.flatMap(one => (/Unmet: ([^.]+)\./.exec(one.note)?.[1] ?? "").split(",").map(id => id.trim()).filter(id => id !== ""));
    const missed = ids.map(id => acceptance.find(one => one.id === id)?.statement ?? null).filter((one): one is string => one !== null);
    if (missed.length > 0) return `Fixes what ${build} missed: ${missed.map(clean).join("; ")}.`;
  }
  const notes = revision.comments.map(one => clean(one.note)).filter(one => one !== "");
  return notes.length === 0 ? `Sends back ${build}.` : `Fixes what ${build} missed: ${notes.join("; ")}.`;
}

export type LocalApprovalView = { eligible: true } | { eligible: false; message: string; href: string; action: string };

/** Evidence kinds on the plan sheet: how each requirement is proven, in plain words. */
export const EVIDENCE_SHEET: Record<string, string> = Object.fromEntries(Object.entries(EVIDENCE_WORDS).map(([kind, words]) => [kind, `${words.charAt(0).toUpperCase()}${words.slice(1)}`]));

/** Earlier versions of a task still in flight, in plain words: queued
 * while they only wait, running once one has started; null when none. */
export function earlierVersionsWords(active: number, running: number): string | null {
  if (active <= 0) return null;
  const still = running >= active ? "running" : running <= 0 ? "queued" : "queued or running";
  return active === 1 ? `an earlier version is still ${still}` : `${active} earlier versions are still ${still}`;
}

/** An in-place plan edit that would change the agent's permissions: thrown to roll the save back. */
export class PermissionsWouldChange extends Error {}

/** Evidence kinds in plain words, for the signed criteria in Details. */
export const EVIDENCE_PLAIN: Record<string, string> = { check: "the project check", screenshot: "screenshots", "changed-path": "changed files", "manual-review": "your own check" };
/** The kinds a requirement's "How we'll know" picker offers, in the order it lists them (#19). */
export const HOW_WE_KNOW = ["check", "screenshot", "changed-path", "manual-review"] as const;
export const HOW_WE_KNOW_WORDS: Record<(typeof HOW_WE_KNOW)[number], string> = { check: "The project check passes", screenshot: "A screenshot shows it", "changed-path": "The changed files show it", "manual-review": "You check it yourself" };

/** The permission choice a sealed profile carries, as the scope form names it. */
export function permissionModeOfProfile(profile: Scope["profile"] | null | undefined): UnattendedPermissionMode | null {
  if (profile === null || profile === undefined) return null;
  return profile.provider === "claude"
    ? profile.permissionArgv === "bypassPermissions" ? "bypassPermissions" : "auto"
    : profile.provider === "gemini"
      ? profile.approvalArgv === "yolo" ? "bypassPermissions" : "auto"
      : isAcpProfile(profile) ? "bypassPermissions"
      : profile.sandboxMode === "danger-full-access" ? "bypassPermissions" : "auto";
}

/** Done when, from the in-place editor: each line keeps its requirement's
 * id by position, and its evidence and guidance while its words stand; a
 * rewritten one is yours to check, like an added one; an emptied one is
 * dropped. A "How we'll know" choice beside a line (#19) names its one kind
 * instead; "keep", or no choice at all (an older form), changes nothing. The
 * saved plan is a new version either way: it needs approving like any edit. */
export function requirementsFromEditor(body: FormView<"requirement" | "requirement-new" | "requirement-how" | "requirement-new-how">, current: readonly AcceptanceCriterion[]): unknown[] {
  const used = new Set(current.map(one => one.id));
  let next = 1;
  while (used.has(`c${next}`)) next++;
  const plain = (raw: string): string => raw.replace(/\s+/g, " ").trim();
  const hows = body.getAll("requirement-how");
  const howOf = (raw: string | undefined): AcceptanceCriterion["evidence"][number] | null =>
    raw !== undefined && (HOW_WE_KNOW as readonly string[]).includes(raw) ? raw as AcceptanceCriterion["evidence"][number] : null;
  const kept = body.getAll("requirement").slice(0, current.length).flatMap((raw, index) => {
    const statement = plain(raw);
    const criterion = current[index]!;
    const how = howOf(hows[index]);
    if (statement === "") return [];
    const evidence = how === null ? null : [how];
    return statement === plain(criterion.statement)
      ? [{ id: criterion.id, statement: criterion.statement, evidence: evidence ?? [...criterion.evidence], how: criterion.how }]
      : [{ id: criterion.id, statement, evidence: evidence ?? ["manual-review" as const], how: null }];
  });
  const added = plain(body.get("requirement-new") ?? "");
  return added === "" ? kept : [...kept, { id: `c${next}`, statement: added, evidence: [howOf(body.get("requirement-new-how") ?? undefined) ?? "manual-review"], how: null }];
}

/**
 * THE CONSENT DOOR (v48): whether a yes can be given on this scope right
 * now — one answer for the task page, the focused chat, and /next, so no
 * surface mints a nonce or shows a password the others would refuse.
 * Closed when the scope cannot say exactly what would run: an unresolved
 * profile, a routed row whose route cannot be read, a route with a stated
 * problem, or a pre-routing row whose old approval no longer stands (its
 * profile alone can no longer be agreed to — re-filing routes it). An
 * approved legacy row never reaches here: its old yes is grandfathered.
 * Every closed answer carries the words and the one road that opens it.
 */
export type ConsentDoor = { open: true } | { open: false; title: string; why: string; road: "scope" | "agents" };

export function consentDoorOf(scope: Scope | null, route: RouteView | null | undefined): ConsentDoor {
  if (scope === null) return { open: false, title: "There is no plan to approve yet", why: "write the plan first", road: "scope" };
  if (scope.profileState === "unresolved") {
    return { open: false, title: "The agent setup isn’t ready yet", why: scope.unresolvedReason ?? "the plan can't say exactly what would run", road: "scope" };
  }
  const authority = scopeAuthorityOf(scope, { authMode: provider => readAuthModeStrict(provider) });
  if (!authority.ok) {
    if (authority.reason === "auth-mode") {
      return { open: false, title: "The provider’s auth mode can’t be read", why: `${authority.problem} — restate it, then approve`, road: "agents" };
    }
    if (authority.reason === "unrouted") {
      return { open: false, title: "This plan was made before agents were chosen per task", why: "Toolroll is choosing its agents, then you'll approve them. An approval now names exactly which agent plans, builds and fixes it: edit and save the plan to choose today’s agents, then approve it", road: "scope" };
    }
    return { open: false, title: "The agents on file can’t be read", why: `${authority.problem}. Edit and save the plan to choose today’s agents again`, road: "scope" };
  }
  if (route === null || route === undefined) return { open: true };
  if (route.kind === "unreadable") {
    return { open: false, title: "The agents on file can’t be read", why: `${route.problem}. Edit and save the plan to choose today’s agents again`, road: "scope" };
  }
  if (route.kind === "legacy") {
    return { open: false, title: "This plan was made before agents were chosen per task", why: "Toolroll is choosing its agents, then you'll approve them. An approval now names exactly which agent plans, builds and fixes it: edit and save the plan to choose today’s agents, then approve it", road: "scope" };
  }
  if (route.projection !== null && route.projection.problems.length > 0) {
    return { open: false, title: "The agents on file can’t run", why: `${route.projection.problems.join("; ")} — change the agents, then approve`, road: "agents" };
  }
  return { open: true };
}

/** The Agents view every console surface renders (v47): the SAME
 * projection the CLI prints — who plans, builds, and revises,
 * whether each was recommended, overridden, or pinned, its reasons, and
 * the readiness the task's runners have reported (ready / unavailable /
 * unknown — an unknown is said, never upgraded). Readiness is volatile and
 * never part of what an approval signs, so the ceremony shows the agents
 * and their reasons only. */
export type RouteView = {
  kind: "route" | "legacy" | "unreadable";
  source: "approved" | "proposed" | "live" | null;
  projection: RouteProjection | null;
  /** A proven pre-routing row: its approved agent profile, nothing more. */
  legacy: { provider: string; model: string; repairModel: string; approved: boolean } | null;
  /** A routed row whose agents cannot be read — fail closed, in words. */
  problem: string | null;
  overrides: RouteOverride[];
  /** An approver may edit: a live claim or a viewer session refuses. */
  editable: boolean;
  editableWhy: string | null;
  /** A planner change after a draft landed asks for a real re-plan. */
  replanOnPlanChange: boolean;
  /** The scope digest the change forms CAS against; null = no scope yet. */
  digest: string | null;
  /** v48: the configured, role-valid agents an approver may choose from —
   * every option an exact pair the operator named once in configuration.
   * The form offers these and nothing else. */
  choices: Record<Phase, AgentChoice[]>;
  /** Results routing (slice 2): "Why this model: …" when an earned rule selected the build leg (route-rules.ts
   * selectionEvidenceWords), else absent. The selection is sealed; the counts read "so far". */
  evidence?: string | null;
};

export const ROLE_NOUN: Record<RouteProjection["legs"][number]["phase"], string> = { plan: "Planner", build: "Builder", repair: "Repair", review: "Reviewer" };

export function agentsStandingWords(view: RouteView): string {
  return view.kind === "legacy"
    ? view.legacy?.approved === true ? "approved earlier" : "not approved"
    : view.kind === "unreadable"
      ? "cannot be read"
      : view.source === "approved"
        ? "approved"
        : view.source === "proposed"
          ? "awaiting approval"
          : "recommended";
}

/** What a size does, for a proposal card. */
export function sizeConsequence(size: string, risky: boolean): string {
  if (size === "small" && !risky) return "Small change: fast model, no plan";
  if (size === "large" || risky) return `${size === "large" ? "Large" : "Risky"} change: strongest agents plan and build`;
  return "Medium change: everyday agents";
}

/** The one plain-English line: who does what. */
export function agentsSummaryWords(view: RouteView): string {
  if (view.projection !== null) return view.projection.summary;
  if (view.legacy !== null) return `${view.legacy.provider} · ${view.legacy.model} builds and repairs (repair model ${view.legacy.repairModel}); the planner and reviewer come from configuration at run time`;
  return view.problem ?? "the agents cannot be read";
}

/** A ceremony nonce as stored: the sha256 hex of the value the form carried. */
export function nonceHashOf(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** A release task's automatic approval, in words (docs/plans/auto-approve-green.md). */
export function autoReleaseWords(auto: { kind: "checking" | "approved"; candidate: string }): string {
  return auto.kind === "approved" ? `Approved automatically: CI and release check passed on ${auto.candidate.slice(0, 7)}`
    : `Checking automatically: approves itself once CI and the release check pass on ${auto.candidate.slice(0, 7)}`;
}

export const whenText = (iso: string): string => new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" }).format(new Date(iso));

/** " (password remembered from 10:42)" when the approval stood on a remembered password or sign-in; nothing otherwise. */
export function approvalProofWords(proof: { method: string; at: string } | null | undefined): string {
  if (proof == null) return "";
  if (proof.method === "fresh-password") return ` (password remembered from ${whenText(proof.at)})`;
  if (proof.method === "fresh-sso") return ` (sign-in remembered from ${whenText(proof.at)})`;
  if (proof.method === "session") return " (passwordless: your signed-in session)";
  if (proof.method === "cli-login") return " (passwordless: this computer's remembered login)";
  if (proof.method === "chat") return " (from your paired chat)";
  if (proof.method === "carried") return " (from the release approval)";
  // Easy-start C5: this computer's owner approving attended work in local mode, with no password.
  if (proof.method === "local-owner") return " (on this computer, no password)";
  return "";
}

export function approveRefusalWords(reason: string): string {
  if (reason === "requester" || reason === "person-required") return gateWords({ verdict: "refuse", reason });
  if (reason === "machine-proof") return "not approved: only a person can approve this. Approve it on the task page or from your paired chat";
  if (reason === "archived") return "not approved: this task is archived. Restore it first";
  if (reason === "cancelled") return "not approved: this task was cancelled";
  if (reason === "unrouted") return "not approved: this plan was made before agents were chosen per task, so its old approval no longer stands. Edit and save the plan to choose today’s agents, then approve it";
  if (reason === "profile-unresolved") return "not approved: the plan can't name an exact agent for every role. Fix the agent setup, then save the plan again";
  if (reason === "password-now") return "not approved: this needs your password typed now — protected work, raised permissions, or a plan an agent wrote can't use a remembered one";
  // A wrong password, someone who isn't an approver (or not for this project), a revoked login: one answer for all, so
  // the refusal never tells a guesser which it was.
  if (reason === "not-an-approver") return "That password didn't match.";
  return `not approved: ${reason}`;
}

/** The browser's one-click approval binds not only the signed scope but the
 * exact advisory plan revision shown beside it, and the approval summary as it
 * was shown (approval-summary.ts `key`: the project's usual settings it names,
 * a revision's sentence, the rules it says). The scope digest remains the
 * durable authority; this composite makes a stale open tab fail when somebody
 * edits the plan, or changes what the summary says, before approval. The middle
 * slot once held other terms and now holds the summary's key. */
export function approvalFormDigest(scopeDigest: string, planSha: string | null, termsKey: string | null = null): string {
  if (planSha === null && termsKey === null) return scopeDigest;
  return createHash("sha256")
    .update("standing-orders/browser-approval/v1\0", "utf8")
    .update(scopeDigest, "utf8")
    .update("\0", "utf8")
    .update(termsKey ?? "", "utf8")
    .update("\0", "utf8")
    .update(planSha ?? "", "utf8")
    .digest("hex");
}

/** The one task-level road from a truthful dispatch diagnosis to its nearest
 * existing repair. This is navigation, never authority: every destination
 * still owns its original confirmation, password, CSRF, and transactional
 * checks. Keeping the map here also means the focused chat and task overview
 * cannot send a person to different fixes for the same gate. */
export function taskRecoveryHref(taskId: string, diagnosis: DispatchDiagnosis | null): string | null {
  if (diagnosis?.action === null || diagnosis?.action === undefined) return null;
  const task = taskLinkOf({ task: taskId });
  switch (diagnosis.action) {
    // The task page only repeats that no builder is connected: lead to the command that connects one.
    case "start-worker":
      return startBuilderHref(taskId);
    case "repair-dependency":
      return `${task}#run-status`;
    case "retry-task":
    case "unhold":
    case "write-scope":
      return `${task}#task-actions`;
    case "select-agent":
      return `${task}#scope`;
    case "approve-scope":
      return `${task}#approve`;
    case "answer-decision":
      return `${task}#decisions`;
    case "inspect-hold":
      return `${task}#holds`;
    case "repair-capability":
      return "/caps";
    case "place-task":
      return "/projects";
    case "open-result":
      return task;
    case "retry-review":
      return `${task}#run-status`;
    case "resume-run":
      return `${task}#task-control`;
  }
}

/** The resume ceremony's digest (v52): the exact run, its settlement, and
 * the scope approval as it stands — a nonce minted over one set of facts
 * cannot confirm a resume under another. */
export function resumeDigestOf(taskId: string, runId: number, settledAt: string, scope: Scope | null): string {
  return createHash("sha256")
    .update(JSON.stringify([taskId, runId, settledAt, scope?.digest ?? null, scope?.approvedDigest ?? null, scope?.approvedAt ?? null, scope?.approvedBy ?? null]))
    .digest("hex");
}

export const stopWhen = (iso: string): string => iso.replace("T", " ").replace(/\.\d{3}Z$/, "Z");

/** Live steering: the Claude build that takes Pause right now, its latest pause (null: none, or it continued), and
 * until when a paused build can wait before it ends (null: no idle limit). */
export type LivePauseFact = { run: number; state: "pausing" | "paused" | null; until?: string | null; limitMs?: number | null };

export function publicationFactsOf(publication: Publication | null): PublicationFacts {
  return publication === null
    ? null
    : { state: publication.state, prNumber: publication.prNumber, prUrl: publication.prUrl, remoteState: publication.remoteState, lastCheckState: publication.lastCheckState };
}

/** Where a status's next act lives, for a row that links out. */
export function statusActionHref(status: DisplayStatus, taskId: string, runId: number | null, prUrl: string | null, repo?: string | null): string | null {
  if (status.action === null) return null;
  const task = taskLinkOf({ task: taskId });
  const review = (run: number | null = null) => taskLinkOf({ task: taskId, run, result: true });
  switch (status.action.kind) {
    case "open-result": return runId === null ? task : `/r/${runId}`;
    case "open-review": return repo === undefined ? review() : review(runId);
    case "open-run": return runId === null ? task : `/r/${runId}`;
    case "open-pr": return safePrUrl(prUrl) ?? (repo === undefined ? review() : review(runId));
    case "open-findings": return `${task}#findings`;
    case "open-task":
    default: return task;
  }
}

/** A not-yet-finished task's shared headline from its dispatch diagnosis (task-status.ts). */
export function dispatchHeadline(d: DispatchDiagnosis): string {
  const read = stageOfDispatch(d);
  return taskStatusOf({ stage: read.stage, ...(read.need === undefined ? {} : { need: read.need }), ...(read.wait === undefined ? {} : { wait: read.wait }) }).headline;
}

/** A plan is stored as inert Markdown for portability into the builder
 * brief, but the console renders its known structure as a useful control
 * surface. Historical free-form plans keep their safe plain-text fallback. */
export const MILESTONE_STATE_WORDS: Record<MilestoneState, string> = {
  pending: "Pending",
  current: "In progress",
  completed: "Completed",
  blocked: "Blocked",
};

export function milestoneStateWord(state: MilestoneState): string {
  return MILESTONE_STATE_WORDS[state] ?? "Pending";
}

/** One plan revision, its document verified before a byte renders — the
 * same verify-then-read discipline as `planViewOf`, just carrying the
 * ledger row's own facts alongside the text. `id: null` marks the
 * read-only revision-1 projection for a task with no `plan_revision` rows
 * yet (c1). */
export type RevisionDocView = {
  id: number | null;
  revision: number;
  status: PlanRevisionStatus;
  reason: string;
  evidenceLink: string | null;
  author: string;
  kind: PlanRevisionKind;
  authorityKind: "plan-only" | "authority-change";
  changedFields: string[];
  document: string;
  sha256: string;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
};

export type PlanRevisionLedgerView = { current: RevisionDocView | null; pending: RevisionDocView | null; history: RevisionDocView[] };

export type MilestoneProgressView = { id: string; description: string; state: MilestoneState; note: string | null };

/** The revision batch a task's approval screen restates, or the named reason it cannot. */
export type RevisionView =
  | {
      sourceTask: string;
      sourceRun: number;
      /** What kind of brief this is — annotations, a CI repair, a criterion repair. */
      kind: "annotations" | "ci-repair" | "criterion-repair";
      /** `id`: the saved note's own id (diff_comment), as the sealed brief names it; null when the brief doesn't. */
      comments: { id?: number | null; path: string | null; line: number | null; note: string; author: string; image?: FeedbackImage | null }[];
      /** The lineage and ACTUAL terms (contract handoff task 2), read from
       * the child's own rows — the same projection chat and the approval
       * card restate. */
      lineage: RevisionLineage | null;
    }
  | { problem: string };

/**
 * A revision's lineage in plain words (the terms diet): which build it revises and what an extra attempt needs, the
 * sentence the approval summary says (approval-summary.ts revisionWords). The terms it carries are the summary's own
 * rows, read from the child's scope, never restated here.
 */
export function revisionLineageWords(lineage: RevisionLineage): string[] {
  const facts = { sourceTask: lineage.sourceTask, sourceRun: lineage.sourceRun, hadPlan: lineage.sourceHadScope, changed: null,
    problem: lineage.problem ?? null, repair: lineage.repair === null ? null : { cap: lineage.repair.cap, remaining: lineage.repair.remaining } };
  return [
    ...(facts.problem === null ? [] : [`Toolroll can’t check what this revises (${facts.problem}), so no fix runs on its own.`]),
    revisionWords(facts),
  ];
}

export function taskOf(store: Store, decision: Decision): string {
  const run = store.getRun(decision.run);
  return run === null ? "?" : store.externalIdFor(run.taskRef) ?? "?";
}

/** How an approved plan was approved, for the status box's terms line: by whom and how, or the rule that approved it. */
export function approvedKitOf(scope: Scope, approval: { approved: true; at: string; by: string } | { approved: false }, proof: { method: string; at: string } | null): { by: string; at: string; automatic: boolean; rule: string | null; how: string; version: string } | null {
  if (!approval.approved) return null;
  const basis = scope.approvalBasis ?? null;
  const rule = basis === "mode" ? "your operating mode for this project" : basis === "grant" ? "its flow, which runs on its own" : basis === "schedule" ? "the schedule you approved"
    : basis === "auto-green" || basis === "auto-check" ? "this project’s release approval (CI and the release check passed)" : basis === "carried" ? "the release approval it came with" : null;
  const how = approvalProofWords(proof).replace(/^ \(|\)$/g, "");
  return { by: approval.by, at: approval.at, automatic: rule !== null, rule, how: how === "" ? (rule === null ? "password typed" : "") : how, version: scope.digest.slice(0, 12) };
}

/** What a cancel confirmation was drawn against: the task's state and its latest run ("none" before any), proved again
 * in the cancel's own transaction (store.ts cancelTask), so an old page never cancels a task that moved on. */
export function cancelPinsOf(state: string, runs: readonly { id: number }[]): { state: string; run: string } {
  return { state, run: runs.length === 0 ? "none" : String(Math.max(...runs.map(one => one.id))) };
}

/** Land on main (everyday-8 #1): where a task's accepted work stands on the project's branch, as the task page shows it. */
export type TaskLanding = { taskId: string; landed: string | null; canLand: boolean; canUndo: boolean;
  /** Its work is on the branch now (local-landing.ts landingHistoryOf): the page leads with `landed` and offers no
   * "Can I merge?" or review controls. */
  onBranch?: boolean;
  /** A landing commit Toolroll kept for the person to bring in (their folder had the branch checked out): the exact
   * command, from its record, so the page still shows it after a reload. */
  kept?: { commit: string; branch: string; command: string | null; words: string } | null };

// ---- extracted from render-pages.ts & render-new-task.ts -------------------------------------------------------

export const TASK_STATES: readonly TaskState[] = ["queued", "running", "done", "failed", "cancelled"];

export const BUILD_STEPS = ["setting up", "writing", "checking and committing"] as const;
export function buildStepOf(claim: { role: string | null; model: string | null; phase: string | null }): number | null {
  if (claim.role === "planner" || claim.role === "reviewer" || claim.role === "scout") return null;
  if (claim.model === null) return 0;
  if (claim.phase === null || claim.phase === "agent-running") return 1;
  return 2;
}

/**
 * The workers a board's strip may show: not retired, bound to at least one
 * project the server's ceiling admits (never a runner serving only projects
 * this server must not speak about), and — on a one-project board — bound to
 * that project.
 */
export function boardWorkers(runners: readonly Runner[], scope: { all: boolean; project: string | null; visible: (repo: string) => boolean }): Runner[] {
  return runners.filter(runner =>
    runner.retiredAt === null &&
    runner.repos.some(repo => scope.visible(repo)) &&
    (scope.all || scope.project === null || runner.repos.includes(scope.project)));
}

export type WorkRow = WorkFacts & { assignment?: import("./assignment.js").AssignmentSnapshot | null; assignmentProblem?: boolean; executionId?: string; familyNotice?: string | null; status: import("./workspace-projection.js").WorkStatus; resultRunId: number | null };

export const TASK_GROUP_LABEL: Readonly<Record<WorkIndexGroup, string>> = { ...ASK_LABEL, building: "Building", rest: "Recent" };

/** A list row's chip (src/design/KIT.md): a waiting row names its ask ("Plan", "Result", "On hold") in the ask tone,
 * or, with no word of its own, says Needs you in that same soft tone (the solid chip is never on every row of a list);
 * every other row wears its headline in the tone of the status it belongs to. */
export function workRowChip(row: Pick<WorkIndexItem, "ask" | "chip" | "status" | "archived">): { word: string; tone: ChipTone } {
  if (row.archived !== undefined) return { word: "Archived", tone: "" };
  if (row.ask !== null) return { word: row.chip ?? "Needs you", tone: "ask" };
  const label = row.status.label;
  if ((HEADLINES as readonly string[]).includes(label)) { const chip = chipOfHeadline(label as Headline); return { word: chip.word, tone: chip.tone }; }
  const tone = row.status.tone;
  return { word: label, tone: tone === "live" ? "live" : tone === "done" ? "done" : tone === "problem" ? "failed" : "" };
}

/** The board's four columns: what needs you, what will start on its own, what runs, what finished. */
export type WorkBoard = { needs: WorkIndexPage; queued: WorkIndexPage; running: WorkIndexPage; finished: WorkIndexPage };

/** The compact completed row shared by both halves of the control room. */
export type WorkbenchDone = { taskId: string; title: string; outcome: string | null; repo: string | null };

export type OnboardCardState =
  | { enabled: false; why: string }
  | { enabled: true; roots: readonly string[]; /** Easy-start: the local owner's own session (no password to type; the prover's local-owner branch proves the clone). */ localOwner?: boolean; record: [string, { nameWithOwner: string; rootIndex: number; target: string; diskUsageKib: number | null; large: boolean; mintedAt: number }] | null };

export type ProjectPeek = { waiting: number; queued: number; running: number; doneRecently: number };

/**
 * owner/name from a git remote URL — FULLY ANCHORED https/ssh github.com
 * forms only (ghlist review, finding 2): a foreign host carrying
 * "github.com" in its path, or a non-github host, must never read as a
 * GitHub identity. Everything else is null.
 */
export function githubIdentityOf(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  const https = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(trimmed);
  if (https !== null) return `${https[1]}/${https[2]}`;
  const ssh = /^(?:ssh:\/\/)?git@github\.com[:/]([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(trimmed);
  if (ssh !== null) return `${ssh[1]}/${ssh[2]}`;
  return null;
}

/** The no-script "move to the front" sentinel: the form cannot name the
 * front of a partition, so the handler resolves it (slice 1b, fix 1). */
export const QUEUE_FRONT = "__TOP__";

export type QueueCardTask = ReturnType<Store["queueScoped"]>[number] & { dispatch?: DispatchDiagnosis | null };

export type PeekAdmission = {
  run: Run;
  /** The run's checkout, PROVEN non-null by the guards: a reviewer run
   * (v29, artifact-only) is refused before admission ever forms. */
  worktree: string;
  epoch: string;
  entries: ReturnType<typeof parseBaseTreeSnapshot>;
};

export type TaskComposerPrefill = { title: string; goal: string; not: string; touches: string; acceptance: string; values?: URLSearchParams };
