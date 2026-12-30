/**
 * The approval summary (the "terms diet"): one short, plain reading of an approval's sealed terms, used by every
 * surface that asks for a yes — the web Work panel and task page, the chat sheet, the chat apps' cards, the CLI and the
 * terminal workbench.
 *
 * It shows the decisions (what will change and when it is done, which agent and model, what it may touch, what it may
 * cost), every setting that differs from the project's usual settings, and every risk, always in the open. The rest of
 * what the yes binds is listed whole under "Your usual project settings" (a disclosure on the web, a line in text).
 *
 * Consent stays exact. The summary is derived only from the scope the digest binds plus the project's usual settings,
 * deterministically; every bound field is in a row (`fields`), and `key` is a hash of everything shown. The browser's
 * approval form folds `key` into the digest it posts (render-tasks.ts approvalFormDigest), chat cards and the CLI
 * use that same fingerprint: when the usual settings (or anything else shown) change between
 * display and press, the existing stale-terms refusal fires.
 */
import { createHash } from "node:crypto";
import { resolveScopeProfile } from "./agentconfig.js";
import { isProtectedWork, type ApprovalRules } from "./approval-policy.js";
import { permissionPlainWords, scopeFullAccess } from "./chat-terms.js";
import { COMPUTER_ACCESS, checkLaunchWords } from "./launch-access.js";
import { checkAccessWords } from "./check-access.js";
import { codexCommandsOffline, networkWords, unaccountedHosts } from "./egress.js";
import { agentModelName } from "./model-names.js";
import { makesNoPlan, NO_READINESS, PLANNED_FIRST_REASON, projectRoute, routeFromJson, sizeWords, type PhaseRoute, type ReadinessLookup } from "./phase-routing.js";
import { sandboxTermsWords } from "./legacy-access.js";
import { qualityModeTitle, type QualityMode } from "./quality.js";
import { termWords } from "./computer-use/term.js";
import { approvalOf, chainTermsLines, checksOnlyRelease, describeApproval, liveChainFromJson, releaseAsksAgainWords, releaseCheckSentence, releaseTermsSentence, type ExecutionProfile, type Scope } from "./scope.js";
import { writesWords } from "./writes-mode.js";
import { quotaRoutingReasonForRoute } from "./model-routing.js";
import type { RevisionLineage, Store } from "./store.js";
import { parseExecutionPlanDocument, type ExecutionPlanDocument } from "./plan.js";

/** What a yes binds, field by field: the digest's own inputs, and each key of the sealed profile. */
export type BoundField =
  | "computerUse" | "goal" | "outOfScope" | "touches" | "acceptance" | "budget" | "qualityMode" | "candidate" | "releaseTerms" | "releaseCheck"
  | "route" | `route.${string}` | "chain" | `profile.${string}`
  /** A Flexible thread start's terms card (flexible-start.ts): its own rows, bound by its own key. */
  | `flexible.${string}`
  /** A Flexible Ship's own terms (flexible-ship.ts): not a scope's, so named apart. */
  | `ship.${string}`;

/** One row of the summary: a label, its words, any further lines, and the bound fields it states. */
/** `risky`: access a person must see before the yes whatever the project usually allows (writes anywhere, any host, full
 * access, no cost cap): never folded, and the web sheet says it under "Before you approve". */
export type SummaryRow = { label: string; words: string; lines?: string[]; fields: BoundField[]; risky?: boolean };
export type SummaryNote = { words: string; fields: BoundField[] };

export type ApprovalSummary = {
  toolsDiffer?: boolean;
  /** One plain sentence for a revision ("This revises build #9. It keeps the same limits. …"), or null. */
  revision: string | null;
  /** A revision's sentences apart (its lead, then notes), and each limit it changes from that build as a row. */
  revisionNotes: string[];
  revisionChanges: SummaryRow[];
  /** The decisions, always shown. */
  decisions: SummaryRow[];
  /** Why an earned rule chose this model ("so far" counts: explanation, not a term, and so outside `key`), or null. */
  why: string | null;
  /** Plain-English 4-bucket quota-aware routing explanation (outside `key`, shown inside folded Details on PlanSheet). */
  routingReason?: string | null;
  /** Settings that differ from the project's usual ones, always shown. */
  differs: SummaryRow[];
  /** Risks and rules a person must see before saying yes: never folded. */
  warnings: SummaryNote[];
  /** Everything else the yes binds, in plain words: folded under `usualLabel`. */
  usual: SummaryRow[];
  usualLabel: string;
  /** The fold's one plain line, read from the usual rows' own values ("sandboxed, writes only its checkout, Default
   * checks, 20 min without progress"); "" when there is nothing to fold. Bound by `key` like every other word. */
  usualSummary: string;
  /** A hash of everything above and the scope's digest: what an approval form pins. */
  key: string;
};

/** The project's usual settings for this scope's agent, as a plain task filed now would be sealed with them. */
type UsualSettings = { profile: ExecutionProfile | null; qualityMode: QualityMode };

/** What a revision's sentence says, read from the store (store.revisionLineageOf and the source's own scope). */
export type RevisionFacts = {
  sourceTask: string;
  sourceRun: number | null;
  hadPlan: boolean;
  /** What changed from the source's limits, each with what it was and is ("writes: was …, now …"); [] when nothing did;
   * null when the source's terms can't be read. Every effective limit is compared on its raw value: checks level,
   * budget, exclusions, paths, network, tools, writes, reads, project checks, macOS services, time and fix limits, and
   * each fallback entry's own. */
  changed: LimitChange[] | null;
  problem: string | null;
  repair: { cap: number | null; remaining: number | null } | null;
};

export type SummaryContext = {
  usual: UsualSettings | null;
  revision: RevisionFacts | null;
  rules: ApprovalRules | null;
  /** Results routing: "Why this model: …" when an earned rule chose the builder. */
  evidence?: string | null;
  /** Plain-English 4-bucket quota-aware routing reason when headroom floor stepped down a non-Lead worker. */
  routingReason?: string | null;
};

/** Advisory card data. The existing complete terms and approval gates remain authoritative. */
export type ApprovalDecision = {
  question: string;
  from: string | null;
  summary: string[];
  planSteps: number | null;
  planFiles: number | null;
  agents: { plan: string | null; build: string | null; review: string | null };
  estimateMinutes: number | null;
  risk: Record<"reach" | "undo" | "proof" | "secrets", "low" | "medium" | "high">;
  unusual: string[];
  recommended: "approve" | "replan";
  waiting: { index: number; total: number };
};

export type DecisionContext = {
  title: string;
  planDocument: string | null;
  planner: { provider: string; model: string | null } | null;
  reviewOn: boolean;
  replan: boolean;
  planFailedChecks: boolean;
  /** Only completed, similar tasks from this project, in minutes (build plus review). */
  finishedSimilarMinutes: number[];
  waiting: ApprovalDecision["waiting"];
  /** Reserved for an approval whose execution itself changes the default branch. Ordinary builds use a branch. */
  changesDefaultBranch?: boolean;
};

const sentences = new Intl.Segmenter("en", { granularity: "sentence" });

/** Skip the title already on screen, retaining the outcome in “<title> so …”.
 * The goal, approach and every milestone stay whole on the plan sheet. */
function decisionLines(title: string, goal: string, plan: ExecutionPlanDocument | null): string[] {
  const prefix = `${title} so `;
  const first = (text: string): string => {
    for (const { segment } of sentences.segment(text.trim().replace(/\s+/g, " "))) {
      const line = segment.trim();
      if (line.startsWith(prefix)) {
        const rest = line.slice(prefix.length);
        return rest.charAt(0).toUpperCase() + rest.slice(1);
      }
      if (line.replace(/[.!?]$/, "") !== title.replace(/[.!?]$/, "")) return line;
    }
    return "";
  };
  const outcome = (plan && first(plan.approach)) || first(goal);
  const lines = outcome ? [outcome] : [];
  for (const milestone of plan?.milestones ?? []) {
    const step = first(milestone);
    if (step && !lines.includes(step)) lines.push(step);
    if (lines.length === 3) break;
  }
  return lines;
}

/** The middle of at least three finished times, in whole minutes; null when that is too little history to say. */
export function typicalMinutes(finished: readonly number[]): number | null {
  const durations = finished.filter(one => Number.isFinite(one) && one > 0).sort((a, b) => a - b);
  const middle = Math.floor(durations.length / 2);
  return durations.length < 3 ? null : Math.round(durations.length % 2 === 1 ? durations[middle]! : (durations[middle - 1]! + durations[middle]!) / 2);
}

/** Whether a scope names single files, so their count is the change's size. A folder, a glob or an unrestricted scope
 * does not establish a small file count. */
export const namesExactFiles = (touches: readonly string[]): boolean =>
  touches.length > 0 && touches.every(path => !/[*?[{]/.test(path) && /\.[^/]+$/.test(path));

/** One deterministic reading of the scope and verified plan, shared by phone and web. */
export function approvalDecisionOf(scope: Scope, context: DecisionContext, terms: SummaryContext = NO_CONTEXT): ApprovalDecision {
  const parsed = context.planDocument === null ? null : parseExecutionPlanDocument(context.planDocument);
  const plan = parsed?.ok === true ? parsed.document : null;
  const route = routeFromJson(scope.proposedRouteJson ?? null);
  const name = (phase: "plan" | "build" | "review"): string | null => {
    const leg = route?.legs.find(one => one.phase === phase);
    return leg === undefined ? null : agentModelName(leg.provider, leg.model);
  };
  const protectedWork = terms.rules !== null && isProtectedWork(terms.rules, [...scope.touches]);
  const reach = protectedWork || scope.touches.length > 25 ? "high" : namesExactFiles(scope.touches) && scope.touches.length <= 5 ? "low" : "medium";
  const migration = scope.touches.some(path => /(?:^|[/_.-])migrations?(?:[/_.-]|$)/i.test(path));
  const noEvidence = scope.acceptance.length === 0 || scope.acceptance.some(one => one.evidence.length === 0);
  const automatic = scope.acceptance.every(one => one.evidence.includes("check") || one.evidence.includes("changed-path"));
  const profiles = [scope.profile, ...(liveChainFromJson(scope.proposedChainJson ?? null) ?? []).map(one => one.profile)].filter(one => one != null);
  const escalated = profiles.some(one => scopeFullAccess(one) || one.writes === "anywhere");
  const extraAccess = profiles.some(one => one.network?.mode === "open" || one.network?.loopback === "any" ||
    one.checkAccess !== undefined || (one.machLookup ?? []).length > 0);
  // Build unusual items from task facts, never by copying the standing-setting warnings.
  const unusual: string[] = [];
  if (protectedWork) unusual.push("This project protects this work: two people must approve it.");
  if (terms.rules?.notRequester === true) unusual.push("The person who asked for this can’t approve it.");
  const usualProfile = terms.usual?.profile;
  if (escalated && usualProfile != null && !scopeFullAccess(usualProfile) && usualProfile.writes !== "anywhere") {
    unusual.push("This task asks for escalated permissions. Review its access before approving.");
  }
  if (terms.revision?.problem != null) unusual.push(`Toolroll can’t check what this revises (${terms.revision.problem}), so no fix runs on its own.`);
  if (context.planFailedChecks || parsed?.ok === false) unusual.push("The plan failed checks. Ask for a new plan.");
  // Every other task-specific warning the full terms say is carried too: extra macOS services this task reaches, and a
  // fallback chain's own access. Only the project's standing choices (check access, planned-first) stay out.
  const mach = scope.profile == null ? null : sandboxTermsWords(scope.profile).mach;
  if (mach !== null) unusual.push(`It ${mach}.`);
  const chain = chainTermsLines(scope);
  if (chain.length > 0) unusual.push([...chain, ...fallbackDifferences(scope)].join(" "));
  return {
    question: context.replan ? `Approve the new plan for “${context.title}”?` : `Build “${context.title}”?`,
    from: context.planner === null ? null : agentModelName(context.planner.provider, context.planner.model),
    summary: decisionLines(context.title, scope.goal, plan),
    planSteps: plan?.milestones.length ?? null,
    planFiles: plan === null ? null : scope.touches.length,
    agents: { plan: name("plan"), build: name("build") ?? (scope.profile == null ? null : agentModelName(scope.profile.provider, scope.profile.model)), review: context.reviewOn ? name("review") : null },
    estimateMinutes: typicalMinutes(context.finishedSimilarMinutes),
    risk: { reach, undo: migration || scope.releaseTerms != null || scope.releaseCheck != null ? "high" : context.changesDefaultBranch === true ? "medium" : "low",
      proof: noEvidence ? "high" : automatic ? "low" : "medium", secrets: escalated ? "high" : extraAccess ? "medium" : "low" },
    unusual,
    recommended: noEvidence || context.planFailedChecks || parsed?.ok === false ? "replan" : "approve",
    waiting: { ...context.waiting },
  };
}

const NO_CONTEXT: SummaryContext = { usual: null, revision: null, rules: null };

const USUAL_LABEL = "Your usual project settings";
const OTHER_LABEL = "Other settings";

/** How each requirement is shown to be met, in plain words. */
export const EVIDENCE_WORDS: Readonly<Record<string, string>> = { check: "runs automatically", screenshot: "shown in a screenshot", "changed-path": "seen in the changed files", "manual-review": "you review it" };

/** A machine-drafted repair appends its brief to the goal. Surfaces read it only to write a plain lead sentence above
 * the goal; the goal itself is always shown whole. */
export const REPAIR_BRIEF = / — (repair exactly the unmet criteria named below; a comment cannot widen the scope\. Unmet: ([^.]+)\.|Collect only the missing observations for ([^.]+)\. .*|Diagnose the saved failed project check and repair within the original scope\. .*)$/s;

const money = (micro: number): string => `$${(micro / 1_000_000).toFixed(2)}`;
const minutes = (seconds: number): string => `${Math.round(seconds / 60)} min`;
const lowerFirst = (text: string): string => text.charAt(0).toLowerCase() + text.slice(1);
const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

const VERB: Readonly<Record<"plan" | "build" | "repair" | "review", string>> = { plan: "plans", build: "builds", repair: "fixes", review: "reviews" };
const ROLE: Readonly<Record<"plan" | "build" | "repair" | "review", string>> = { plan: "planner", build: "builder", repair: "fixer", review: "reviewer" };

/** The profile key that holds the agent's permissions, whichever agent it is. */
const PERMISSION_KEYS = ["permissionArgv", "approvalArgv", "sandboxMode", "permission"] as const;

/** Who does what, in one line: every leg the route binds, agents grouped by identical pair, in phase order. A small
 * change's recommended planner is said as what it is (it plans only when a plan is asked for), never left out. */
function agentWords(route: PhaseRoute | null, profile: ExecutionProfile | null | undefined): string | null {
  if (route === null) {
    if (profile == null) return null;
    return `${agentModelName(profile.provider, profile.model)} builds and fixes`;
  }
  const unplanned = makesNoPlan(route.size, route.risk);
  const groups: { name: string; verbs: string[] }[] = [];
  const asked: string[] = [];
  for (const leg of route.legs) {
    const name = agentModelName(leg.provider, leg.model);
    if (unplanned && leg.phase === "plan" && leg.chosen === "recommended") { asked.push(`${name} plans only if you ask for a plan`); continue; }
    const group = groups.find(one => one.name === name);
    if (group === undefined) groups.push({ name, verbs: [VERB[leg.phase]] });
    else group.verbs.push(VERB[leg.phase]);
  }
  const list = (verbs: string[]): string => verbs.length <= 1 ? verbs.join("") : `${verbs.slice(0, -1).join(", ")} and ${verbs.at(-1)}`;
  const who = [...groups.map(one => `${one.name} ${list(one.verbs)}`), ...asked].join("; ");
  const size = sizeWords(route);
  return size === null ? who : `${who} (${lowerFirst(size)})`;
}

/** The time part of a run's limit alone ("20 min without progress"), for the cost row. */
function timeWords(profile: ExecutionProfile): string {
  if ("idleTimeoutSeconds" in profile) return `${minutes(profile.timeoutSeconds)}, or ${minutes(profile.idleTimeoutSeconds)} silent`;
  return `${minutes(profile.timeoutSeconds)} ${profile.timeoutKind === "idle" ? "without progress" : "per attempt"}`;
}

/**
 * The usual-settings fold's one plain line, each phrase read from a row that is in the fold (so it says only what the
 * fold binds, and never a setting that differs, which is shown in the open): "sandboxed" only when both its reads are
 * the sandbox runtime's and its project checks run sandboxed. Every setting stays whole inside the fold, and every
 * surface that has no fold lists them after this line.
 */
function usualSummaryOf(usual: readonly SummaryRow[], profile: ExecutionProfile | null): string {
  const has = (label: string): SummaryRow | undefined => usual.find(one => one.label === label);
  const parts: string[] = [];
  if (profile !== null && has("Reads") !== undefined && profile.fencePolicy === 2 && has("Project checks")?.words === checkAccessWords("sandboxed")) parts.push("sandboxed");
  if (profile !== null && has("Writes") !== undefined && profile.writes === "workspace") parts.push("writes only its checkout");
  const checks = has("Checks");
  if (checks !== undefined) parts.push(`${checks.words} checks`);
  // The time limit is named once, in the cost row; whole in the fold.
  return parts.join(", ");
}

/** The time a run may take, in plain words. */
function limitWords(profile: ExecutionProfile): string {
  if ("idleTimeoutSeconds" in profile) return `stops after ${minutes(profile.timeoutSeconds)}, or ${minutes(profile.idleTimeoutSeconds)} silent`;
  const time = `${minutes(profile.timeoutSeconds)} ${profile.timeoutKind === "idle" ? "without progress" : "per attempt"}`;
  return typeof profile.maxTurns === "number" ? `stops after ${profile.maxTurns} turns or ${time}` : `stops after ${time}`;
}

/** How a fix (a repair) runs, in plain words. */
function fixWords(profile: ExecutionProfile): string {
  const model = profile.repairModel === "inherit" ? "the same model" : profile.repairModel;
  if ("repairIdleTimeoutSeconds" in profile) return `on ${model}, up to ${minutes(profile.repairTimeoutSeconds)}, or ${minutes(profile.repairIdleTimeoutSeconds)} silent`;
  return typeof profile.repairMaxTurns === "number"
    ? `on ${model}, up to ${profile.repairMaxTurns} turns and ${minutes(profile.repairTimeoutSeconds)}`
    : `on ${model}, up to ${minutes(profile.repairTimeoutSeconds)}`;
}

/** Sealed native reasoning/thinking effort, in plain words. */
function effortWords(profile: ExecutionProfile): string {
  const parts: string[] = [];
  if (profile.effort !== undefined) parts.push(profile.effort);
  if (profile.repairEffort !== undefined && profile.repairEffort !== profile.effort) parts.push(`fixes: ${profile.repairEffort}`);
  if (profile.provider === "claude" && profile.alwaysThinking !== undefined) parts.push(`always thinking ${profile.alwaysThinking ? "on" : "off"}`);
  return parts.length === 0 ? "default" : parts.join(" · ");
}

/** The settings a person usually leaves alone, each with the profile keys it states and how to read them. */
/** `routine`: whether this value may sit in the usual-settings fold when it equals the project's usual one. Risky access
 * (writing anywhere) is said in the open whatever the baseline is (the terms diet, Codex r1 finding 5). */
type Setting = { label: string; fields: readonly string[]; words: (profile: ExecutionProfile) => string; routine: (profile: ExecutionProfile) => boolean; optional?: true };
const SETTINGS: readonly Setting[] = [
  { label: "Writes", fields: ["writes"], words: profile => writesWords(profile.writes), routine: profile => profile.writes === "workspace" },
  { label: "Reads", fields: ["fencePolicy", "readDeny"], words: profile => sandboxTermsWords(profile).reads, routine: () => true },
  { label: "Time limit", fields: ["maxTurns", "timeoutSeconds", "timeoutKind", "idleTimeoutSeconds"], words: limitWords, routine: () => true },
  { label: "Fixes", fields: ["repairModel", "repairMaxTurns", "repairTimeoutSeconds", "repairIdleTimeoutSeconds"], words: fixWords, routine: () => true },
  { label: "Effort", fields: ["effort", "repairEffort", "alwaysThinking"], words: effortWords, routine: () => true, optional: true },
];

const valueOf = (profile: ExecutionProfile, keys: readonly string[]): string =>
  JSON.stringify(keys.map(key => (profile as Record<string, unknown>)[key] ?? null));

/** A release's authority in one line: where it ships from and to, the check grant, and how far its checks reach. */
function releaseAuthorityWords(release: { repo: string; branch: string; base: string; grant: { id: number }; access: string }): string {
  return `Repository ${release.repo}, branch ${release.branch} into ${release.base}, check grant ${release.grant.id}, ${release.access === "sandboxed" ? "checks in the sandbox" : `checks outside the sandbox (${release.access})`}.`;
}

/** Every access and limit a profile has, by name: the raw fields it is compared on, and its plain words. Comparisons
 * read the raw values, never the words (words round: 1200 and 1201 seconds both read "20 min"). */
type AccessGroup = { name: string; fields: readonly string[]; words: (profile: ExecutionProfile) => string };
const ACCESS_GROUPS: readonly AccessGroup[] = [
  { name: "network", fields: ["network"], words: profile => lowerFirst(networkWords(profile.network ?? null, profile.provider, { commandsOffline: codexCommandsOffline(profile) }).replace(/^Network: /, "")) },
  { name: "tools", fields: PERMISSION_KEYS, words: profile => permissionPlainWords(profile) ?? "not known" },
  { name: "writes", fields: ["writes"], words: profile => profile.fencePolicy === 3 ? "anywhere except Toolroll’s own data" : writesWords(profile.writes) },
  { name: "reads", fields: ["fencePolicy", "readDeny"], words: profile => sandboxTermsWords(profile).reads },
  { name: "project checks", fields: ["checkAccess"], words: profile => profile.fencePolicy === 3 ? checkLaunchWords(profile.checkAccess ?? "sandboxed") : checkAccessWords(profile.checkAccess ?? "sandboxed") },
  { name: "macOS services", fields: ["machLookup"], words: profile => profile.fencePolicy === 3 ? "no project restrictions" : sandboxTermsWords(profile).mach ?? "none beyond the sandbox's" },
  { name: "time limit", fields: ["maxTurns", "timeoutSeconds", "timeoutKind", "idleTimeoutSeconds"], words: limitWords },
  { name: "fixes", fields: ["repairModel", "repairMaxTurns", "repairTimeoutSeconds", "repairIdleTimeoutSeconds"], words: fixWords },
  { name: "effort", fields: ["effort", "repairEffort", "alwaysThinking"], words: effortWords },
];

/** A limit that differs between two readings: its name, and what it was and is, in words — or, where the words would
 * read alike (rounding), the exact values of each field that differs. */
export type LimitChange = { label: string; was: string; now: string };

const rawOf = (value: unknown): string => value === undefined ? "none" : typeof value === "string" ? value : JSON.stringify(value);
/** The change between two values compared raw: null when equal; else words, or the exact values when the words match. */
function changeOf(label: string, was: Record<string, unknown>, now: Record<string, unknown>, fields: readonly string[], words: (one: Record<string, unknown>) => string): LimitChange | null {
  const differing = fields.filter(field => JSON.stringify(was[field] ?? null) !== JSON.stringify(now[field] ?? null));
  if (differing.length === 0) return null;
  const before = words(was), after = words(now);
  if (before !== after) return { label, was: before, now: after };
  return { label, was: differing.map(field => `${field} ${rawOf(was[field])}`).join(", "), now: differing.map(field => `${field} ${rawOf(now[field])}`).join(", ") };
}

/** Every access and limit of `next` that differs from `before`'s, compared raw. */
function profileChanges(before: ExecutionProfile, next: ExecutionProfile, prefix = ""): LimitChange[] {
  return ACCESS_GROUPS.flatMap(group => {
    const change = changeOf(`${prefix}${group.name}`, before as Record<string, unknown>, next as Record<string, unknown>, group.fields, one => group.words(one as ExecutionProfile));
    return change === null ? [] : [change];
  });
}

/** Each fallback's access and limits that differ from the first agent's, compared raw and said exactly. */
function fallbackDifferences(scope: Scope): string[] {
  const chain = liveChainFromJson(scope.proposedChainJson ?? null);
  if (chain === null) return [];
  return chain.slice(1).map((entry, at) => {
    const differs = profileChanges(chain[0]!.profile, entry.profile);
    return differs.length === 0 ? `Fallback ${at + 2} has the same access and limits as the first.`
      : `Fallback ${at + 2} differs from the first: ${differs.map(one => `${one.label}: ${one.now} (the first: ${one.was})`).join("; ")}.`;
  });
}

/** The revision's sentences: which build it revises, then (as notes) whether anything was copied, whether its limits
 * changed, and what an extra attempt needs. Each changed limit is its own row (`revisionChanges`). */
function revisionParts(facts: RevisionFacts): { lead: string; notes: string[] } {
  const notes: string[] = [];
  if (!facts.hadPlan) notes.push("The earlier version had no plan, so nothing was copied.");
  else if (facts.changed !== null && facts.changed.length === 0) notes.push("It keeps the same limits.");
  else if (facts.changed !== null) notes.push(`${facts.changed.length === 1 ? "One limit changes" : `${facts.changed.length} limits change`} from that build: ${facts.changed.map(one => one.label).join(", ")}.`);
  if (facts.repair !== null && facts.problem === null) {
    notes.push(facts.repair.cap !== null && (facts.repair.remaining ?? 0) > 0
      ? `${plural(facts.repair.remaining!, "more attempt")} can run without asking you.`
      : "Each extra attempt asks you first.");
  }
  return { lead: facts.sourceRun === null ? `This revises ${facts.sourceTask}.` : `This revises build #${facts.sourceRun}.`, notes };
}

/** Who builds and the most each attempt may cost, in one line. Without a limit it says so. */
export function buildAndLimitWords(scope: Scope): string {
  if (scope.candidate) return "Checks only, no agent runs";
  const leg = routeFromJson(scope.proposedRouteJson ?? null)?.legs.find(one => one.phase === "build") ?? scope.profile ?? null;
  const limit = scope.budgetMicrousd === null ? "No spending limit" : `Up to ${money(scope.budgetMicrousd)} per attempt`;
  return leg === null ? limit : `${agentModelName(leg.provider, leg.model)} builds · ${limit}`;
}

/** The revision in one sentence run (the text surfaces). */
export function revisionWords(facts: RevisionFacts): string {
  const parts = revisionParts(facts);
  return [parts.lead, ...parts.notes].join(" ");
}

/** Each limit a revision changes from the build it revises, as a row: "Network: was …, now …" (never folded). */
function revisionChangeRows(facts: RevisionFacts | null): SummaryRow[] {
  return (facts?.changed ?? []).map(one => ({ label: `${one.label.charAt(0).toUpperCase()}${one.label.slice(1)}`, words: `was ${one.was}, now ${one.now}`, fields: [] }));
}

/**
 * THE SUMMARY: the scope's sealed terms, short and plain. Pure and deterministic: the same scope and context give the
 * same summary, and so the same key.
 */
export function approvalSummaryOf(scope: Scope, context: SummaryContext = NO_CONTEXT): ApprovalSummary {
  const profile = scope.profile ?? null;
  const route = routeFromJson(scope.proposedRouteJson ?? null);
  const usualProfile = context.usual?.profile ?? null;
  const decisions: SummaryRow[] = [];
  const differs: SummaryRow[] = [];
  const warnings: SummaryNote[] = [];
  const usual: SummaryRow[] = [];

  // What will change: the goal whole, every word that is signed.
  decisions.push({ label: "Goal", words: scope.goal, fields: ["goal"] });
  if (scope.outOfScope !== null) decisions.push({ label: "Won’t touch", words: scope.outOfScope, fields: ["outOfScope"] });
  // A first task's one requirement is its goal, shown by your review: said as that, not the goal a second time.
  const reviewOnly = scope.acceptance.length === 1 && scope.acceptance[0]!.statement.trim() === scope.goal.trim()
    && scope.acceptance[0]!.evidence.length === 1 && scope.acceptance[0]!.evidence[0] === "manual-review";
  decisions.push(scope.acceptance.length === 0
    ? { label: "Done when", words: "You decide when you review the result.", fields: ["acceptance"] }
    : reviewOnly ? { label: "Done when", words: "You review the result", fields: ["acceptance"] }
    : { label: "Done when", words: `${scope.acceptance[0]!.statement} (${scope.acceptance[0]!.evidence.map(kind => EVIDENCE_WORDS[kind] ?? kind).join(", ")})`,
      lines: scope.acceptance.slice(1).map(one => `${one.statement} (${one.evidence.map(kind => EVIDENCE_WORDS[kind] ?? kind).join(", ")})`), fields: ["acceptance"] });
  if (scope.computerUse != null) decisions.push({ label: "Computer use", words: termWords(scope.computerUse), fields: ["computerUse"], risky: true });
  if (scope.candidate) decisions.push({ label: "Commit", words: `${scope.candidate}, checked out as it is; no agent runs`, fields: ["candidate"] });

  // Which agent and model.
  const agent = agentWords(route, profile);
  if (agent !== null) decisions.push({ label: "Agent", words: agent, fields: [...(route === null ? [] : ["route" as BoundField, ...route.legs.map(leg => `route.${leg.phase}` as BoundField)]), ...(profile === null ? [] : ["profile.provider", "profile.model"] as BoundField[])] });

  // Who sized it: a quick model call before this yes (task sizing on), named, so the terms say a model was asked.
  const sized = route?.size ?? null;
  if (sized !== null && sized.source === "classifier" && sized.by !== undefined) decisions.push({ label: "Sized by", words: sized.by, fields: ["route"] });

  // What it may touch: the files, the network and the tools, a row each. Risky access (any host or a host beyond this
  // agent's own provider and whole registries, every local service, tools with full access) is marked `risky`: the web
  // sheet says it under "Before you approve", never folded.
  const permissionKey = profile === null ? null : PERMISSION_KEYS.find(key => key in profile) ?? null;
  const tools = permissionPlainWords(profile);
  const usualTools = usualProfile === null ? null : permissionPlainWords(usualProfile);
  decisions.push({ label: "Files", words: scope.touches.length === 0 ? "any file in the project" : `only ${scope.touches.join(", ")}`, fields: ["touches"] });
  if (profile?.fencePolicy === 3) {
    decisions.push({ label: "Access", words: COMPUTER_ACCESS, fields: ["profile.network", "profile.writes", "profile.fencePolicy"], risky: true });
  } else if (profile !== null) {
    const network = profile.network ?? null;
    const wide = network !== null && (network.mode === "open" || network.loopback === "any" || unaccountedHosts(network, profile.provider).length > 0);
    decisions.push({ label: "Network", words: lowerFirst(networkWords(network, profile.provider, { commandsOffline: codexCommandsOffline(profile) }).replace(/^Network: /, "")), fields: ["profile.network"], ...(wide ? { risky: true } : {}) });
  }
  if (tools !== null) {
    decisions.push({ label: "Tools", words: `${tools}${usualTools !== null && usualTools !== tools ? " (not the project’s usual)" : ""}`,
      fields: permissionKey === null ? [] : [`profile.${permissionKey}` as BoundField], ...(scopeFullAccess(profile) ? { risky: true } : {}) });
  }

  // What it may cost: with no cap an attempt runs until it finishes or its time limit (risky, so said in the open), and
  // that limit is named (its turns, when it has them, are in the Time limit row).
  decisions.push({ label: "May cost", words: scope.budgetMicrousd === null ? `No spend cap · stops at its time limit${profile === null ? "" : ` (${timeWords(profile)})`}` : `up to ${money(scope.budgetMicrousd)} per attempt; the agent is stopped there`,
    fields: ["budget"], ...(scope.budgetMicrousd === null ? { risky: true } : {}) });

  // A release is said whole: what asks again is part of the yes.
  // Its repository, branch, check grant and check access are said whatever it carries (the carry rules' last line names
  // them already).
  if (scope.releaseTerms != null) {
    const terms = scope.releaseTerms;
    decisions.push({ label: "Release", words: releaseTermsSentence(terms), lines: terms.policy.carry ? releaseAsksAgainWords(terms)
      : [releaseAuthorityWords(terms) + ` Until ${terms.expiresAt}.`], fields: ["releaseTerms"] });
  }
  if (scope.releaseCheck != null) decisions.push({ label: "Release", words: releaseCheckSentence(scope.releaseCheck), lines: [releaseAuthorityWords(scope.releaseCheck)], fields: ["releaseCheck"] });

  // Agents a person picked by hand: not the usual pick, so said.
  const byHand = route === null ? [] : route.legs.filter(leg => leg.chosen !== "recommended");
  if (byHand.length > 0) differs.push({ label: "Your pick", words: `${byHand.map(leg => `${ROLE[leg.phase]} ${agentModelName(leg.provider, leg.model)}`).join("; ")}, not the project’s usual pick`, fields: ["route"] });

  // The checks level.
  const quality = scope.qualityMode ?? "default";
  const qualityRow: SummaryRow = { label: "Checks", words: qualityModeTitle(quality), fields: ["qualityMode"] };
  if (context.usual !== null && quality !== context.usual.qualityMode) differs.push({ ...qualityRow, words: `${qualityRow.words} (usually ${qualityModeTitle(context.usual.qualityMode)})` });
  else usual.push(qualityRow);

  if (profile !== null) {
    for (const setting of SETTINGS) {
      if (profile.fencePolicy === 3 && (setting.label === "Writes" || setting.label === "Reads")) continue;
      const presentFields = setting.fields.filter(key => key in profile).map(key => `profile.${key}` as BoundField);
      if (setting.words === effortWords && route?.legs.some(leg => leg.effort !== undefined)) {
        const parts = route.legs.flatMap(leg => {
          const effort = leg.phase === "build" ? profile.effort : leg.phase === "repair" ? profile.repairEffort : leg.effort;
          return effort === undefined ? [] : [`${leg.phase} ${effort}`];
        });
        if (profile.provider === "claude" && profile.alwaysThinking !== undefined) parts.push(`always thinking ${profile.alwaysThinking ? "on" : "off"}`);
        decisions.push({ label: setting.label, words: parts.join(" · "), fields: [...presentFields, "route"] });
        continue;
      }
      if (setting.optional && presentFields.length === 0) continue;
      const row: SummaryRow = { label: setting.label, words: setting.words(profile), fields: presentFields };
      if (usualProfile !== null && valueOf(profile, setting.fields) !== valueOf(usualProfile, setting.fields)) differs.push({ ...row, words: `${row.words} (usually ${setting.words(usualProfile)})`, ...(setting.routine(profile) ? {} : { risky: true }) });
      else if (!setting.routine(profile)) differs.push({ ...row, risky: true });
      else usual.push(row);
    }
    // Checks past the sandbox and extra services are risks, said in the open (chat-terms.ts cardShowsScope reads these words).
    if (profile.fencePolicy === 3) {
      if (profile.checkAccess !== undefined) warnings.push({ words: checkLaunchWords(profile.checkAccess), fields: ["profile.checkAccess"] });
    } else if (profile.checkAccess !== undefined) warnings.push({ words: `Project checks: ${checkAccessWords(profile.checkAccess)}.`, fields: ["profile.checkAccess"] });
    else usual.push({ label: "Project checks", words: checkAccessWords("sandboxed"), fields: [] });
    const mach = sandboxTermsWords(profile).mach;
    if (mach !== null) warnings.push({ words: `It ${mach}.`, fields: ["profile.machLookup"] });
  }

  // Fallback agents (an older approval's chain): said whole, never folded — each one's own access and limits wherever
  // they differ from the first agent's, so nothing a fallback may do is left unsaid.
  const chain = chainTermsLines(scope);
  if (chain.length > 0) warnings.push({ words: [...chain, ...fallbackDifferences(scope)].join(" "), fields: ["chain"] });

  // Planned first because task sizing is off (no classifier to confirm it is small): said, with where to change it.
  if (sized !== null && route !== null && sized.source === "heuristic" && sized.reason === PLANNED_FIRST_REASON && !makesNoPlan(sized, route.risk)) {
    warnings.push({ words: "Planned first: task sizing is off (Settings → General)", fields: ["route"] });
  }

  // The project's own approval rules.
  const rules = context.rules;
  if (rules !== null && isProtectedWork(rules, [...scope.touches])) warnings.push({ words: "This project protects this work: two people must approve it.", fields: [] });
  if (rules?.notRequester === true) warnings.push({ words: "The person who asked for this can’t approve it.", fields: [] });

  // A revision.
  const revision = context.revision === null ? null : revisionWords(context.revision);
  const revisionNotes = context.revision === null ? [] : revisionParts(context.revision).notes;
  const revisionChanges = revisionChangeRows(context.revision);
  if (context.revision?.problem != null) warnings.push({ words: `Toolroll can’t check what this revises (${context.revision.problem}), so no fix runs on its own.`, fields: [] });

  const usualLabel = context.usual === null ? OTHER_LABEL : USUAL_LABEL;
  const usualSummary = usualSummaryOf(usual, profile);
  // The baseline the rows were compared with is bound too (its network included), so a change to it is a stale form even
  // where no row's words move.
  const key = createHash("sha256").update(JSON.stringify({ v: 3, digest: scope.digest, revision, revisionChanges, decisions, differs, warnings, usual, usualLabel, usualSummary, baseline: context.usual }), "utf8").digest("hex").slice(0, 32);
  const why = context.evidence == null || context.evidence === "" ? null : context.evidence.replace(/^Why this model: /, "");
  const routingReason = context.routingReason == null || context.routingReason === "" ? null : context.routingReason;
  return { toolsDiffer: tools !== null && usualTools !== null && tools !== usualTools, revision, revisionNotes, revisionChanges, decisions, why, ...(routingReason === null ? {} : { routingReason }), differs, warnings, usual, usualLabel, usualSummary, key };
}

/** Every bound field the summary states, in a row or a note. */
export function summaryFields(summary: ApprovalSummary): Set<BoundField> {
  return new Set([...summary.decisions, ...summary.differs, ...summary.usual, ...summary.warnings].flatMap(one => one.fields));
}

/** The fields a scope binds (the digest's inputs that are present, and each key of its profile). */
export function boundFieldsOf(scope: Scope): BoundField[] {
  const fields: BoundField[] = ["goal", "touches", "acceptance", "budget", "qualityMode"];
  if (scope.outOfScope !== null) fields.push("outOfScope");
  if (scope.candidate) fields.push("candidate");
  if (scope.computerUse != null) fields.push("computerUse");
  if (scope.releaseTerms != null) fields.push("releaseTerms");
  if (scope.releaseCheck != null) fields.push("releaseCheck");
  const route = routeFromJson(scope.proposedRouteJson ?? null);
  if (route !== null) fields.push("route", ...route.legs.map(leg => `route.${leg.phase}` as BoundField));
  if (chainTermsLines(scope).length > 0) fields.push("chain");
  for (const key of Object.keys(scope.profile ?? {})) fields.push(`profile.${key}`);
  return fields;
}

/** The summary as text, for the CLI, the terminal workbench and the chat apps: one labelled line per row. */
export function summaryLines(summary: ApprovalSummary): string[] {
  // Labels are at most 11 characters, so two spaces always follow one (fast-terms.ts reads the rows back by them).
  const pad = (label: string): string => `  ${label.padEnd(12)} `;
  const indent = " ".repeat(15);
  const row = (one: SummaryRow): string[] => [`${pad(one.label)}${one.words}`, ...(one.lines ?? []).map(line => `${indent}${line}`)];
  return [
    ...(summary.revision === null ? [] : [`${pad("Revision")}${summary.revision}`]),
    ...summary.revisionChanges.map(one => `${pad("Changed")}${one.label.toLowerCase()}: ${one.words}`),
    ...summary.decisions.flatMap(row),
    ...(summary.why === null ? [] : [`${pad("Why model")}${summary.why}`]),
    ...summary.differs.flatMap(row),
    ...summary.warnings.map(one => `${pad("Note")}${one.words}`),
    // One plain line, then each setting whole on a line of its own (a screen may fold those under the first).
    ...(summary.usual.length === 0 ? [] : [`${pad("Usual")}${summary.usualSummary === "" ? summary.usualLabel : `${summary.usualLabel}: ${summary.usualSummary}`}`,
      ...summary.usual.filter(one => !saidInUsualSummary(one, summary.usualSummary)).map(one => `${indent}${one.label}: ${one.words}`)]),
  ];
}

/** The summary as plain text with no padding (a chat app's card). `omit` leaves out decisions the card says elsewhere. */
export function summaryText(summary: ApprovalSummary, omit: (row: SummaryRow) => boolean = () => false): string {
  return [
    ...(summary.revision === null ? [] : [summary.revision, ...summary.revisionChanges.map(one => `${one.label}: ${one.words}`), ""]),
    ...summary.warnings.map(one => one.words),
    ...(summary.warnings.length === 0 ? [] : [""]),
    ...[...summary.decisions.filter(one => !omit(one)), ...(summary.why === null ? [] : [{ label: "Why model", words: summary.why }]), ...summary.differs].flatMap((one: Pick<SummaryRow, "label" | "words" | "lines">) => [`${one.label}: ${one.words}`, ...(one.lines ?? []).map(line => `  ${line}`)]),
    ...(summary.usual.length === 0 ? [] : ["", `${summary.usualLabel}: ${summary.usual.map(one => `${lowerFirst(one.label)} ${one.words}`).join(" · ")}`]),
  ].join("\n");
}

/** The scope, in the words an operator has to be able to agree or disagree with: the approval summary, the same rows
 * every surface shows, then its version and whether it is approved. `context` is the project's usual settings, a
 * revision and the approval rules (summaryContextOf); without it the settings are listed as "Other settings". It lives
 * here, not in scope.ts, so the scope module never loads the agent configuration. */
export function describeScope(scope: Scope, readiness: ReadinessLookup = NO_READINESS,
  /** Results routing: the evidence line when an earned rule chose the builder (route-rules.ts taskEvidenceWords). */
  evidence: string | null = null, context: SummaryContext | null = null,
  /** The summary already read with the key a yes will send, so both say the same. */
  summary = approvalSummaryOf(scope, { ...(context ?? NO_CONTEXT), evidence })): string[] {
  const route = routeFromJson(scope.proposedRouteJson ?? null);
  // Readiness is volatile and never part of the yes: said beside the terms when an agent is reported unavailable.
  const halted = route !== null && !checksOnlyRelease(scope) && projectRoute(route, readiness).halted;
  return [
    ...summaryLines(summary),
    ...(halted ? ["  Note         An agent here is reported unavailable: nothing runs until it is back or you change the agent."] : []),
    `  version      ${scope.digest.slice(0, 8)} (the full plan version is in --json)`,
    `  approved     ${describeApproval(approvalOf(scope))}`,
  ];
}

// ---- reading the context from the store ----------------------------------------------------------------------------

/** The project's usual settings for this scope's agent: the profile a plain task filed now would be sealed with on that
 * same agent (so its built-in limits compare like for like), and the installation's checks level. Null when the
 * project's configuration can't say (the summary then calls the rest "Other settings"). */
function usualSettingsOf(store: Store, repo: string | null, scope: Pick<Scope, "profile">, platform: NodeJS.Platform = process.platform): UsualSettings | null {
  const qualityMode = store.qualityDefault().mode;
  const profile = scope.profile ?? null;
  if (profile === null) return { profile: null, qualityMode };
  // The same reading filing uses, on this scope's own agent, without walking the checkout (the network is a decision
  // row, never compared).
  const resolved = resolveScopeProfile(store, repo, undefined, {
    provider: profile.provider,
    model: profile.model,
    ...(profile.effort === undefined ? {} : { effort: profile.effort }),
    ...(profile.repairEffort === undefined ? {} : { repairEffort: profile.repairEffort }),
    ...(profile.provider === "claude" && profile.alwaysThinking !== undefined ? { alwaysThinking: profile.alwaysThinking } : {}),
  }, platform, { walk: false });
  return resolved.ok ? { profile: resolved.profile, qualityMode } : null;
}

/** Every effective limit of `next` that differs from `before`'s, compared raw (never through rounded words). */
export function limitChanges(before: Scope, next: Scope): LimitChange[] {
  const out: LimitChange[] = [];
  const scopeOf = (one: Scope): Record<string, unknown> => ({ qualityMode: one.qualityMode ?? "default", budgetMicrousd: one.budgetMicrousd, outOfScope: one.outOfScope ?? null, touches: [...one.touches].sort() });
  const was = scopeOf(before), now = scopeOf(next);
  const push = (change: LimitChange | null): void => { if (change !== null) out.push(change); };
  push(changeOf("checks level", was, now, ["qualityMode"], one => qualityModeTitle(one["qualityMode"] as QualityMode)));
  push(changeOf("cost", was, now, ["budgetMicrousd"], one => one["budgetMicrousd"] === null ? "no cap" : `up to ${money(one["budgetMicrousd"] as number)} per attempt`));
  push(changeOf("won’t touch", was, now, ["outOfScope"], one => (one["outOfScope"] as string | null) ?? "nothing ruled out"));
  push(changeOf("files", was, now, ["touches"], one => (one["touches"] as string[]).length === 0 ? "any file" : `only ${(one["touches"] as string[]).join(", ")}`));
  const wasProfile = before.profile ?? null, nowProfile = next.profile ?? null;
  if (wasProfile === null || nowProfile === null) { if (wasProfile !== nowProfile) out.push({ label: "agent setup", was: wasProfile === null ? "none" : "set", now: nowProfile === null ? "none" : "set" }); }
  else out.push(...profileChanges(wasProfile, nowProfile));
  // Each fallback entry's own effective profile, by place in the chain: an entry added or gone is a change too.
  const wasChain = liveChainFromJson(before.proposedChainJson ?? null) ?? [], nowChain = liveChainFromJson(next.proposedChainJson ?? null) ?? [];
  for (let at = 1; at < Math.max(wasChain.length, nowChain.length); at++) {
    const one = wasChain[at], two = nowChain[at];
    const name = (entry: typeof one): string => entry === undefined ? "none" : `${agentModelName(entry.profile.provider, entry.profile.model)}${entry.authMode === "api-key" ? " on an API key" : ""}`;
    if (one === undefined || two === undefined || name(one) !== name(two)) { out.push({ label: `fallback ${at + 1}`, was: name(one), now: name(two) }); continue; }
    out.push(...profileChanges(one.profile, two.profile, `fallback ${at + 1} `));
  }
  return out;
}

/** A revision's facts from its lineage and the source's own scope. */
function revisionFactsOf(store: Store, lineage: RevisionLineage | null, scope: Scope): RevisionFacts | null {
  if (lineage === null) return null;
  const source = lineage.sourceHadScope ? store.getScope(lineage.sourceTask) : null;
  const changed = source === null ? null : limitChanges(source, scope);
  return {
    sourceTask: lineage.sourceTask,
    sourceRun: lineage.sourceRun,
    hadPlan: lineage.sourceHadScope,
    changed,
    problem: lineage.problem ?? null,
    repair: lineage.repair === null ? null : { cap: lineage.repair.cap, remaining: lineage.repair.remaining },
  };
}

/** The whole context for a task's waiting approval, read from the store: one reading for every surface. */
export function summaryContextOf(store: Store, taskId: string, scope: Scope, now: Date, evidence: string | null = null,
  /** The project, for a scope whose task isn't filed (yet): a fast start's preview, read after its dry run. */
  project: string | null = null): SummaryContext {
  const ref = store.lookupRef(taskId);
  const repo = ref?.repo ?? project;
  const lineage = ref !== null && ref.revisionBriefArtifact !== null ? store.revisionLineageOf(taskId, now) : null;
  const routingReason = quotaRoutingReasonForRoute(store, routeFromJson(scope.proposedRouteJson ?? null), now);
  return {
    usual: usualSettingsOf(store, repo, scope),
    revision: revisionFactsOf(store, lineage, scope),
    rules: repo === null ? null : store.approvalRules(repo),
    evidence,
    ...(routingReason === null ? {} : { routingReason }),
  };
}

/** The summary of a task's scope as it stands, with its whole context: what every surface shows and pins. */
export function approvalSummaryFor(store: Store, taskId: string, now: Date, evidence: string | null = null): ApprovalSummary | null {
  const scope = store.getScope(taskId);
  return scope === null ? null : approvalSummaryOf(scope, summaryContextOf(store, taskId, scope, now, evidence));
}

/**
 * A Flexible Ship's yes (flexible-ship.ts, "Send for checks"): its decisions and warnings, read the same way as a
 * scope's, with `key` over them and the Ship terms' own digest. The press carries the key back and the Ship refuses a
 * stale one, exactly as a scope's approval form does. Kept apart from approvalSummaryOf (no scope, no usual settings),
 * and keyed under its own kind so a Ship's key can never equal a scope's.
 */
export function shipSummaryOf(digest: string, decisions: SummaryRow[], warnings: SummaryNote[]): ApprovalSummary {
  const key = createHash("sha256").update(JSON.stringify({ v: 2, kind: "flexible-ship", digest, decisions, warnings }), "utf8").digest("hex").slice(0, 32);
  return { revision: null, revisionNotes: [], revisionChanges: [], decisions, why: null, differs: [], warnings, usual: [], usualLabel: USUAL_LABEL, usualSummary: "", key };
}

/** Whether the usual settings' one plain line already says this row whole (the checks level: "Default checks"), so a text
 * surface needn't say it twice. Only an exact restatement counts; every other row stays on its own line. */
function saidInUsualSummary(row: SummaryRow, usualSummary: string): boolean {
  return row.label === "Checks" && usualSummary.split(", ").includes(`${row.words} checks`);
}
