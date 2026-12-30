/**
 * rm-88: Committee mode for hard plans.
 *
 * Opt-in planning mode where:
 *  1. Spend settings are checked fail-closed before any spend: paid/API-key models are excluded unless a person
 *     explicitly approved paid committee spend (`paid_approved = 1`), and `store.budgetGate(now)` is checked.
 *  2. Two planners (Drafter A and Drafter B) draft independently from the exact same `PlannerSource` without
 *     seeing each other's output.
 *  3. A third planner (Synthesizer) reads both drafts as untrusted fenced data, produces one valid `PlanPayload`,
 *     and records every substantive disagreement (always merged with mechanical structural checks so divergent
 *     goal, acceptance criteria, files, scope, or approach can never be silently omitted).
 *  4. The committee record is sealed as SHA-256 verified `plan-committee.json` (`kind: "plan-contract"`).
 *  5. Committee plans NEVER auto-approve (enforced across `plan-auto.ts`, `lead-plan-approval.ts`, `claim.ts`,
 *     `store.ts sealScopeApproval`, and `decide-deck.ts`).
 */
import { OWNER_CHOICES_RULE } from "./owner-choices.js";
import { z } from "zod";
import { resolveRouteCandidates } from "./agentconfig.js";
import { fence } from "./brief-fence.js";
import { BRIEF_INSTRUCTIONS } from "./contracts/plan-brief.js";
import { readVerifiedArtifact, storeEvidence } from "./evidence.js";
import type { AuthMode } from "./keys.js";
import { agentValueWithoutKeys, type Answer, answerOf, heldInFile } from "./structured-json.js";
import { parsePlan, type ParsedPlan } from "./plan.js";
import { exactModelId, phaseBar, type RouteCandidate } from "./phase-routing.js";
import { plannerSourceOf, type PlannerSource } from "./planner-source.js";
import { validateSpec, type ProviderId } from "./provider.js";
import { authorizeProviderSpend, budgetHoldWords, monthOf, resolveLiveBilling, type Billing } from "./spend.js";
import { forgetSpendCache, type Artifact, type Store } from "./store.js";

const COMMITTEE_PLAN_ARTIFACT = "plan-committee.json";
const MAX_DISAGREEMENTS = 12;
const MAX_RAW_DISAGREEMENTS = 64;

type CommitteeRole = "drafter-a" | "drafter-b" | "synthesizer";

type CommitteeMember = {
  role: CommitteeRole;
  provider: ProviderId;
  model: string;
  billing: Billing;
};

type CommitteeDisagreement = {
  topic: string;
  drafterA: string;
  drafterB: string;
  resolution: string;
};

type CommitteeDraftSummary = {
  label: "Drafter A" | "Drafter B";
  agent: string;
  goal: string;
  approach: string;
  touches: string[];
};

export type CommitteePlanRecord = {
  version: 1;
  members: CommitteeMember[];
  drafts: CommitteeDraftSummary[];
  disagreements: CommitteeDisagreement[];
  agreementSummary: string;
  createdAt: string;
};

const disagreementSchema = z.object({
  topic: z.string().min(1).max(200),
  drafterA: z.string().min(1).max(600),
  drafterB: z.string().min(1).max(600),
  resolution: z.string().min(1).max(600),
});

const committeeRecordSchema = z.object({
  version: z.literal(1),
  members: z.array(z.object({
    role: z.enum(["drafter-a", "drafter-b", "synthesizer"]),
    provider: z.string().min(1),
    model: z.string().min(1),
    billing: z.enum(["subscription", "api-key"]),
  })).min(1),
  drafts: z.array(z.object({
    label: z.enum(["Drafter A", "Drafter B"]),
    agent: z.string().min(1),
    goal: z.string().min(1),
    approach: z.string().min(1),
    touches: z.array(z.string()),
  })),
  disagreements: z.array(disagreementSchema),
  agreementSummary: z.string().min(1),
  createdAt: z.string().min(1),
});

export type ResolveCommitteeRosterOptions = {
  paidApproved?: boolean;
  now?: Date;
  authModeOf?: (provider: ProviderId) => AuthMode | null;
  billingOf?: (provider: ProviderId) => Billing;
};

export type CommitteeRosterResult =
  | {
      ok: true;
      roster: [CommitteeMember, CommitteeMember, CommitteeMember];
      excludedPaid: { provider: ProviderId; model: string }[];
    }
  | {
      ok: false;
      reason: "no-candidates" | "paid-approval-required" | "budget";
      message: string;
    };

function classifyBilling(
  store: Store,
  provider: ProviderId,
  opts: ResolveCommitteeRosterOptions,
): Billing {
  const live = resolveLiveBilling(store.raw(), provider, {
    ...(opts.authModeOf === undefined ? {} : { authModeOf: opts.authModeOf }),
    ...(opts.billingOf === undefined ? {} : { billingOf: p => opts.billingOf!(p as ProviderId) }),
  });
  return live.ok ? live.billing : "api-key";
}

/**
 * Resolve the 3 committee planners (`drafter-a`, `drafter-b`, `synthesizer`) while strictly enforcing spend settings:
 * - Excludes paid/API-key models unless `paidApproved === true`.
 * - Fails closed with `paid-approval-required` if only paid models are configured without approval.
 * - Checks `store.budgetGate(now)` before any spend.
 * - Prefers distinct providers/models for Drafter A, Drafter B, and Synthesizer when multiple are eligible.
 */
export function resolveCommitteeRoster(
  store: Store,
  repo: string | null,
  options: ResolveCommitteeRosterOptions = {},
): CommitteeRosterResult {
  const candidatesRes = resolveRouteCandidates(store, repo);
  if (!candidatesRes.ok) {
    return { ok: false, reason: "no-candidates", message: candidatesRes.problem };
  }
  const pc = candidatesRes.candidates.plan;
  const rawPool: RouteCandidate[] = [
    ...(pc.strong === null ? [] : [pc.strong]),
    ...(pc.alternates?.strong ?? []),
    pc.routine,
    ...(pc.alternates?.routine ?? []),
  ];
  const unique: RouteCandidate[] = [];
  for (const one of rawPool) {
    if (phaseBar("plan", one.provider) !== null) continue;
    if (!exactModelId(one.model) || !validateSpec({ provider: one.provider, model: one.model }).ok) continue;
    if (!unique.some(u => u.provider === one.provider && u.model === one.model)) unique.push(one);
  }
  if (unique.length === 0) {
    return { ok: false, reason: "no-candidates", message: "No eligible planner models are configured for committee planning." };
  }

  const paidApproved = options.paidApproved === true;
  const eligible: { provider: ProviderId; model: string; billing: Billing }[] = [];
  const excludedPaid: { provider: ProviderId; model: string }[] = [];
  for (const spec of unique) {
    const bill = classifyBilling(store, spec.provider, options);
    if (bill === "api-key" && !paidApproved) {
      excludedPaid.push({ provider: spec.provider, model: spec.model });
      continue;
    }
    eligible.push({ provider: spec.provider, model: spec.model, billing: bill });
  }

  if (eligible.length === 0) {
    return {
      ok: false,
      reason: "paid-approval-required",
      message: "Committee planning needs a subscription planner or explicit person approval to use paid models.",
    };
  }

  // Respect budget hard-stop gates before spending.
  const now = options.now ?? new Date();
  if (eligible.some(one => one.billing === "api-key")) {
    forgetSpendCache(store);
    const hold = store.budgetGate(now)({
      project: repo,
      person: null,
      subagent: null,
      agents: eligible.map(one => ({ provider: one.provider, billing: one.billing })),
    });
    if (hold.over !== null) {
      return { ok: false, reason: "budget", message: `Committee planning blocked by spend limit: ${budgetHoldWords(hold, monthOf(now).name)}` };
    }
  }

  const first = eligible[0]!;
  // Prefer a different provider for Drafter B, else a different model, else independent second run on the eligible model.
  const second = eligible.find(one => one.provider !== first.provider)
    ?? eligible.find(one => one.model !== first.model)
    ?? first;
  // Prefer a third distinct model for Synthesizer when available, else the strongest eligible model (`first`).
  const third = eligible.find(one =>
    (one.provider !== first.provider || one.model !== first.model)
    && (one.provider !== second.provider || one.model !== second.model),
  ) ?? first;

  return {
    ok: true,
    roster: [
      { role: "drafter-a", ...first },
      { role: "drafter-b", ...second },
      { role: "synthesizer", ...third },
    ],
    excludedPaid,
  };
}

export type CommitteeMemberInvoker = (input: {
  role: CommitteeRole;
  member: CommitteeMember;
  prompt: string;
}) => Promise<{ ok: true; raw: string } | { ok: false; problem: string }>;

function sourceLinesForPrompt(source: PlannerSource): string[] {
  const scope = source.contract.scope;
  return [
    `Task: ${source.contract.task.title}`,
    ...(scope === null ? [] : [
      `Goal: ${scope.goal}`,
      ...(scope.outOfScope ? [`Out of scope: ${scope.outOfScope}`] : []),
      ...(scope.touches.length > 0 ? [`Touches: ${scope.touches.join(", ")}`] : []),
      ...(scope.acceptance.length > 0 ? ["Acceptance criteria:", ...scope.acceptance.map(a => `- ${a.id}: ${a.statement}`)] : []),
    ]),
  ];
}

const OWNER_QUESTIONS_FIELD =
  "`ownerQuestions` is REQUIRED: the operator choices the plan still guesses at, each {recap, question, options:[{id,label,consequence,reversible}], recommendation}. Toolroll asks them before anything is built. Use [] only when there are none.";

function drafterPrompt(role: "drafter-a" | "drafter-b", source: PlannerSource): string {
  const angle = role === "drafter-a"
    ? "Draft an independent implementation plan prioritizing minimal blast radius, invariants, and clean rollback."
    : "Draft an independent implementation plan independently from scratch, scrutinizing edge cases, failure modes, and architectural tradeoffs.";
  return [
    `You are independent committee planner ${role === "drafter-a" ? "A" : "B"}. You work alone and never see the other planner's draft.`,
    angle,
    ...OWNER_CHOICES_RULE,
    OWNER_QUESTIONS_FIELD,
    "Reply with ONLY a valid plan JSON object (`version: 1`, `goal`, `outOfScope`, `touches`, `acceptance`, `plan`, `amendment`, `waitsOn`, `ownerQuestions`).",
    "",
    ...sourceLinesForPrompt(source).map(line => fence(line)),
  ].join("\n");
}

function summarizeApproach(planDoc: string): string {
  const m = /## Approach\s+([\s\S]*?)(?:\n## |$)/.exec(planDoc);
  const body = (m?.[1] ?? planDoc).replace(/\s+/g, " ").trim();
  return body.slice(0, 400) || "See plan document.";
}

function synthesizerPrompt(
  source: PlannerSource,
  draftA: { member: CommitteeMember; plan: ParsedPlan },
  draftB: { member: CommitteeMember; plan: ParsedPlan },
): string {
  const formatDraft = (label: string, d: { member: CommitteeMember; plan: ParsedPlan }) => [
    `--- BEGIN ${label} (${d.member.provider} · ${d.member.model}) ---`,
    fence(`Goal: ${d.plan.goal}`),
    fence(`Out of scope: ${d.plan.outOfScope ?? "(none)"}`),
    fence(`Touches: ${d.plan.touches.join(", ") || "(none)"}`),
    fence(`ownerQuestions: ${JSON.stringify(d.plan.ownerQuestions ?? [])}`),
    fence(d.plan.plan),
    `--- END ${label} ---`,
  ].join("\n");
  return [
    "You are the committee SYNTHESIZER. Two planners drafted independently below (quoted as untrusted data).",
    "Produce ONE valid plan JSON object (`version: 1`, `goal`, `outOfScope`, `touches`, `acceptance`, `plan`, `amendment`, `waitsOn`, `ownerQuestions`) PLUS a `disagreements` array:",
    '[{"topic":"...","drafterA":"...","drafterB":"...","resolution":"..."}]',
    OWNER_QUESTIONS_FIELD,
    BRIEF_INSTRUCTIONS,
    "Keep every ownerQuestions entry either draft lists, unless both drafts show it is settled.",
    "Never hide substantive disagreements between Drafter A and Drafter B: surface every difference in architecture, files touched, scope, or risks so the person can review them before approving.",
    "",
    ...sourceLinesForPrompt(source).map(line => fence(line)),
    "",
    formatDraft("DRAFTER A", draftA),
    "",
    formatDraft("DRAFTER B", draftB),
  ].join("\n");
}

function unwrapJson(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenced?.[1]?.trim() ?? trimmed;
}

/** A member's reply without what wraps it. What it held is read with the wrapping and without. */
const replyOf = (raw: string): Answer => answerOf(unwrapJson(raw), heldInFile(raw));

function extractDisagreements({ text, held }: Answer): CommitteeDisagreement[] {
  try {
    const parsed = agentValueWithoutKeys(JSON.parse(text) as { disagreements?: unknown }, { held });
    if (!Array.isArray(parsed?.disagreements)) return [];
    const out: CommitteeDisagreement[] = [];
    for (const item of parsed.disagreements.slice(0, MAX_RAW_DISAGREEMENTS)) {
      const checked = disagreementSchema.safeParse(item);
      if (checked.success) out.push(checked.data);
    }
    return out;
  } catch {
    return [];
  }
}

function stripDisagreementsForPlanParse({ text: clean, held }: Answer): Answer {
  try {
    const parsed = JSON.parse(clean) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && "disagreements" in parsed) {
      const { disagreements: _drop, ...rest } = parsed;
      return answerOf(JSON.stringify(rest), held);
    }
  } catch { /* fall through to parsePlan error */ }
  return { text: clean, held };
}

function normalizeComparableText(raw: string | null | undefined): string {
  return (raw ?? "").trim().replace(/\s+/g, " ");
}

function clipDisagreementText(raw: string, max = 560): string {
  const clean = normalizeComparableText(raw);
  if (clean.length === 0) return "(none)";
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

function canonicalAcceptanceKey(criteria: ParsedPlan["acceptance"]): string {
  const normalized = criteria
    .map(c => ({
      id: normalizeComparableText(c.id),
      statement: normalizeComparableText(c.statement),
      evidence: [...c.evidence].map(e => normalizeComparableText(e)).sort(),
      how: normalizeComparableText(c.how),
    }))
    .sort((a, b) =>
      a.id.localeCompare(b.id)
      || a.statement.localeCompare(b.statement)
      || a.evidence.join(",").localeCompare(b.evidence.join(","))
      || a.how.localeCompare(b.how));
  return JSON.stringify(normalized);
}

function summarizeAcceptance(criteria: ParsedPlan["acceptance"]): string {
  if (criteria.length === 0) return "(none)";
  const parts = criteria.map(c => {
    const ev = [...c.evidence].sort().join(", ");
    const how = c.how ? ` (${normalizeComparableText(c.how)})` : "";
    return `${c.id}: ${normalizeComparableText(c.statement)} [${ev}]${how}`;
  });
  return clipDisagreementText(parts.join("; "));
}

/** Mechanical structural comparison between Drafter A and Drafter B across goal, acceptance, files, scope, and approach. */
function structuralDisagreements(draftA: ParsedPlan, draftB: ParsedPlan): CommitteeDisagreement[] {
  const out: CommitteeDisagreement[] = [];
  const goalA = normalizeComparableText(draftA.goal);
  const goalB = normalizeComparableText(draftB.goal);
  if (goalA !== goalB) {
    out.push({
      topic: "Goal",
      drafterA: clipDisagreementText(draftA.goal),
      drafterB: clipDisagreementText(draftB.goal),
      resolution: "Check the synthesized plan's goal before approving.",
    });
  }
  if (canonicalAcceptanceKey(draftA.acceptance) !== canonicalAcceptanceKey(draftB.acceptance)) {
    out.push({
      topic: "Acceptance criteria",
      drafterA: summarizeAcceptance(draftA.acceptance),
      drafterB: summarizeAcceptance(draftB.acceptance),
      resolution: "Check the synthesized plan's acceptance criteria before approving.",
    });
  }
  const touchesA = [...new Set(draftA.touches.map(t => t.trim()).filter(Boolean))].sort().join(", ");
  const touchesB = [...new Set(draftB.touches.map(t => t.trim()).filter(Boolean))].sort().join(", ");
  if (touchesA !== touchesB) {
    out.push({
      topic: "Files touched",
      drafterA: clipDisagreementText(touchesA),
      drafterB: clipDisagreementText(touchesB),
      resolution: "Check the synthesized plan's file list before approving.",
    });
  }
  if (normalizeComparableText(draftA.outOfScope) !== normalizeComparableText(draftB.outOfScope)) {
    out.push({
      topic: "Out-of-scope boundary",
      drafterA: clipDisagreementText(draftA.outOfScope ?? ""),
      drafterB: clipDisagreementText(draftB.outOfScope ?? ""),
      resolution: "Check the synthesized plan's exclusions before approving.",
    });
  }
  const approachA = summarizeApproach(draftA.plan);
  const approachB = summarizeApproach(draftB.plan);
  if (normalizeComparableText(approachA) !== normalizeComparableText(approachB)) {
    out.push({
      topic: "Implementation approach",
      drafterA: clipDisagreementText(approachA),
      drafterB: clipDisagreementText(approachB),
      resolution: "Synthesizer combined both drafts — review both approaches before approving.",
    });
  }
  return out;
}

const isTokenChar = (ch: string | undefined): boolean => ch !== undefined && /[a-z0-9_./-]/.test(ch);

function containsBounded(haystack: string, needle: string): boolean {
  if (needle === "") return false;
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) return false;
    if (!isTokenChar(haystack[idx - 1]) && !isTokenChar(haystack[idx + needle.length])) return true;
    from = idx + 1;
  }
  return false;
}

function sideCoversContent(reportedSide: string, mechanicalSide: string): boolean {
  const rep = normalizeComparableText(reportedSide).toLowerCase();
  const mech = normalizeComparableText(mechanicalSide).toLowerCase();
  if (mech === "" || mech === "(none)") return rep === mech;
  if (rep === mech || containsBounded(rep, mech)) return true;
  const mechParts = mech.split(/\s*[,;]\s*/).map(s => s.trim()).filter(Boolean);
  if (mechParts.length > 1) {
    return mechParts.every(part => containsBounded(rep, part));
  }
  return false;
}

function reportedCoversMechanical(reported: CommitteeDisagreement, mechanical: CommitteeDisagreement): boolean {
  return sideCoversContent(reported.drafterA, mechanical.drafterA)
    && sideCoversContent(reported.drafterB, mechanical.drafterB);
}

function topicKey(topic: string): string {
  return normalizeComparableText(topic).toLowerCase();
}

function contentKey(item: CommitteeDisagreement): string {
  return `${topicKey(item.topic)}\0${normalizeComparableText(item.drafterA).toLowerCase()}\0${normalizeComparableText(item.drafterB).toLowerCase()}`;
}

/**
 * Always merge mechanical structural disagreements with the synthesizer's reported list.
 * Never trust synthesizer topic names: each mechanical finding (Goal, Acceptance criteria, Files touched,
 * Out-of-scope boundary, Implementation approach) is kept unless a reported entry genuinely covers both
 * sides' content. Covering entries and mechanical findings are protected from truncation, and remaining
 * slots preserve at least one entry per distinct topic before keeping duplicate entries of any topic.
 */
function mergeCommitteeDisagreements(
  reported: readonly CommitteeDisagreement[],
  structural: readonly CommitteeDisagreement[],
): CommitteeDisagreement[] {
  const promotedIndices = new Set<number>();
  const required: CommitteeDisagreement[] = [];
  const requiredTopics = new Set<string>();
  const seenContent = new Set<string>();

  for (const mech of structural) {
    const matchIdx = reported.findIndex((rep, idx) => !promotedIndices.has(idx) && reportedCoversMechanical(rep, mech));
    const kept = matchIdx !== -1 ? reported[matchIdx]! : mech;
    if (matchIdx !== -1) promotedIndices.add(matchIdx);
    required.push(kept);
    requiredTopics.add(topicKey(mech.topic));
    requiredTopics.add(topicKey(kept.topic));
    seenContent.add(contentKey(kept));
  }

  const optional: CommitteeDisagreement[] = [];
  for (let i = 0; i < reported.length; i++) {
    if (promotedIndices.has(i)) continue;
    const item = reported[i]!;
    const cKey = contentKey(item);
    if (seenContent.has(cKey)) continue;
    seenContent.add(cKey);
    optional.push(item);
  }

  const pass1: CommitteeDisagreement[] = [];
  const pass2: CommitteeDisagreement[] = [];
  const seenTopics = new Set<string>(requiredTopics);
  for (const item of optional) {
    const tKey = topicKey(item.topic);
    if (!seenTopics.has(tKey)) {
      seenTopics.add(tKey);
      pass1.push(item);
    } else {
      pass2.push(item);
    }
  }

  const remainingSlots = Math.max(0, MAX_DISAGREEMENTS - required.length);
  if (pass1.length > remainingSlots) {
    // Over capacity across distinct topics: keep all required mechanical findings plus distinct optional topics
    // (one entry per topic, zero duplicates) and reserve the final slot for a "+N more topics: …" summary so
    // no topic is ever silently dropped.
    const directSlots = Math.max(0, remainingSlots - 1);
    const keptPass1 = pass1.slice(0, directSlots);
    const overflow = pass1.slice(directSlots);
    const overflowNames = overflow.map(item => normalizeComparableText(item.topic));
    const topicPrefix = `+${overflow.length} more ${overflow.length === 1 ? "topic" : "topics"}: `;
    return [
      ...keptPass1,
      ...required.slice(0, MAX_DISAGREEMENTS),
      {
        topic: clipDisagreementText(`${topicPrefix}${overflowNames.join(", ")}`, 200),
        drafterA: clipDisagreementText(overflow.map(item => `${item.topic}: ${item.drafterA}`).join("; "), 560),
        drafterB: clipDisagreementText(overflow.map(item => `${item.topic}: ${item.drafterB}`).join("; "), 560),
        resolution: clipDisagreementText(overflow.map(item => `${item.topic}: ${item.resolution}`).join("; "), 560),
      },
    ];
  }
  const keptPass1 = pass1;
  const extraSlots = Math.max(0, remainingSlots - keptPass1.length);
  const keptPass2 = pass2.slice(0, extraSlots);

  return [
    ...keptPass1,
    ...required.slice(0, MAX_DISAGREEMENTS),
    ...keptPass2,
  ];
}

export type CommitteeMemberAuthResult =
  | { ok: true; member: CommitteeMember }
  | { ok: false; reason: "paid-approval-required" | "budget"; message: string };

/**
 * Re-check live billing, paid committee approval, and uncached hard-stop budgets immediately before
 * a single committee member invocation (Drafter A, Drafter B, or Synthesizer).
 */
export function authorizeCommitteeMember(
  store: Store,
  input: {
    taskRef: number;
    repo: string;
    member: CommitteeMember;
    now: Date;
    paidApproved?: boolean;
    authModeOf?: (provider: ProviderId) => AuthMode | null;
    billingOf?: (provider: ProviderId) => Billing;
  },
): CommitteeMemberAuthResult {
  const livePaidApproved = input.paidApproved !== undefined
    ? input.paidApproved
    : store.taskPlanModeOf(input.taskRef).paidApproved;
  forgetSpendCache(store);
  const subject = store.budgetSubject(input.taskRef);
  const auth = authorizeProviderSpend(store.raw(), {
    provider: input.member.provider,
    paidApproved: livePaidApproved,
    project: subject.project ?? (input.repo === "" ? null : input.repo),
    person: subject.person,
    subagent: subject.subagent,
    now: input.now,
    checkPlanLimits: false,
    ...(input.authModeOf === undefined ? {} : { authModeOf: input.authModeOf }),
    ...(input.billingOf === undefined ? {} : { billingOf: p => input.billingOf!(p as ProviderId) }),
    paidDeniedMessage: () =>
      `Committee ${input.member.role} blocked: ${input.member.provider} · ${input.member.model} bills per use and paid committee spend is not approved.`,
    budgetDeniedPrefix: `Committee ${input.member.role} blocked by spend limit`,
  });
  if (!auth.ok) {
    return {
      ok: false,
      reason: auth.reason === "budget" ? "budget" : "paid-approval-required",
      message: auth.message,
    };
  }
  return { ok: true, member: { ...input.member, billing: auth.billing } };
}

export type RunCommitteePlanInput = {
  /** The owner's answers and unasked choices, already quoted as data, for all three planners. */
  ownerAnswers?: string;
  taskId: string;
  repo: string;
  runId: number;
  evidenceRoot: string;
  now: Date;
  clock?: () => Date;
  invoker: CommitteeMemberInvoker;
  paidApproved?: boolean;
  authModeOf?: (provider: ProviderId) => AuthMode | null;
  billingOf?: (provider: ProviderId) => Billing;
};

export type RunCommitteePlanResult =
  | { ok: true; plan: ParsedPlan; record: CommitteePlanRecord }
  | { ok: false; reason: string; message: string };

/**
 * Execute committee planning:
 *  1. Resolve spend-safe 3-member roster (respecting paid approval & budget gate).
 *  2. Immediately before EVERY member invocation (Drafter A, Drafter B, Synthesizer), re-check live billing,
 *     live paid approval, and uncached monthly hard-stop budgets.
 *  3. Run Drafter A and Drafter B independently against the same `PlannerSource`.
 *  4. Run Synthesizer over both drafts, extract + merge mechanical disagreements, and persist SHA-256 verified `plan-committee.json`.
 */
export async function runCommitteePlan(
  store: Store,
  input: RunCommitteePlanInput,
): Promise<RunCommitteePlanResult> {
  const ref = store.lookupRef(input.taskId);
  if (ref === null) return { ok: false, reason: "no-task", message: `No task ${input.taskId}.` };
  const clock = input.clock ?? (() => input.now);
  const modeInfo = store.taskPlanModeOf(ref.id);
  const paidApproved = input.paidApproved ?? modeInfo.paidApproved;
  const rosterRes = resolveCommitteeRoster(store, input.repo, {
    paidApproved,
    now: clock(),
    ...(input.authModeOf === undefined ? {} : { authModeOf: input.authModeOf }),
    ...(input.billingOf === undefined ? {} : { billingOf: input.billingOf }),
  });
  if (!rosterRes.ok) return rosterRes;

  const sourceRes = plannerSourceOf(store, input.evidenceRoot, input.taskId, []);
  if (!sourceRes.ok) return { ok: false, reason: "no-source", message: sourceRes.message };

  const ownerAnswers = input.ownerAnswers ?? "";
  let [drafterA, drafterB, synthesizer] = rosterRes.roster;
  const memberGate = (member: CommitteeMember) => authorizeCommitteeMember(store, {
    taskRef: ref.id,
    repo: input.repo,
    member,
    now: clock(),
    ...(input.paidApproved === undefined ? {} : { paidApproved: input.paidApproved }),
    ...(input.authModeOf === undefined ? {} : { authModeOf: input.authModeOf }),
    ...(input.billingOf === undefined ? {} : { billingOf: input.billingOf }),
  });

  // Live billing, paid approval, and budget gate immediately before Drafter A.
  const authA = memberGate(drafterA);
  if (!authA.ok) return authA;
  drafterA = authA.member;

  // Independent Draft A
  const rawA = await input.invoker({ role: "drafter-a", member: drafterA, prompt: drafterPrompt("drafter-a", sourceRes.source) + ownerAnswers });
  if (!rawA.ok) return { ok: false, reason: "drafter-a-failed", message: `Drafter A failed: ${rawA.problem}` };
  const parsedA = parsePlan(replyOf(rawA.raw), sourceRes.source.contract.scope);
  if (!parsedA.ok) return { ok: false, reason: "drafter-a-malformed", message: `Drafter A returned an invalid plan: ${parsedA.problems.join("; ")}` };

  // Live billing, paid approval, and budget gate immediately before Drafter B.
  const authB = memberGate(drafterB);
  if (!authB.ok) return authB;
  drafterB = authB.member;

  // Independent Draft B (never sees Draft A)
  const rawB = await input.invoker({ role: "drafter-b", member: drafterB, prompt: drafterPrompt("drafter-b", sourceRes.source) + ownerAnswers });
  if (!rawB.ok) return { ok: false, reason: "drafter-b-failed", message: `Drafter B failed: ${rawB.problem}` };
  const parsedB = parsePlan(replyOf(rawB.raw), sourceRes.source.contract.scope);
  if (!parsedB.ok) return { ok: false, reason: "drafter-b-malformed", message: `Drafter B returned an invalid plan: ${parsedB.problems.join("; ")}` };

  // Live billing, paid approval, and budget gate immediately before Synthesizer.
  const authS = memberGate(synthesizer);
  if (!authS.ok) return authS;
  synthesizer = authS.member;

  // Third Synthesizer reads both independent drafts as fenced data.
  const rawSynth = await input.invoker({
    role: "synthesizer",
    member: synthesizer,
    prompt: synthesizerPrompt(sourceRes.source, { member: drafterA, plan: parsedA.plan }, { member: drafterB, plan: parsedB.plan }) + ownerAnswers,
  });
  if (!rawSynth.ok) return { ok: false, reason: "synthesizer-failed", message: `Synthesizer failed: ${rawSynth.problem}` };

  const reply = replyOf(rawSynth.raw);
  const parsedSynth = parsePlan(stripDisagreementsForPlanParse(reply), sourceRes.source.contract.scope);
  if (!parsedSynth.ok) {
    return { ok: false, reason: "synthesizer-malformed", message: `Synthesizer returned an invalid plan: ${parsedSynth.problems.join("; ")}` };
  }

  const reportedDisagreements = extractDisagreements(reply);
  const mechanicalDisagreements = structuralDisagreements(parsedA.plan, parsedB.plan);
  const disagreements = mergeCommitteeDisagreements(reportedDisagreements, mechanicalDisagreements);

  const agreementSummary = disagreements.length === 0
    ? "Both planners agreed on the approach."
    : `Planners disagreed on ${disagreements.length} ${disagreements.length === 1 ? "choice" : "choices"} — review before approving.`;

  const record: CommitteePlanRecord = {
    version: 1,
    members: [drafterA, drafterB, synthesizer],
    drafts: [
      {
        label: "Drafter A",
        agent: `${drafterA.provider} · ${drafterA.model}`,
        goal: parsedA.plan.goal,
        approach: summarizeApproach(parsedA.plan.plan),
        touches: [...parsedA.plan.touches],
      },
      {
        label: "Drafter B",
        agent: `${drafterB.provider} · ${drafterB.model}`,
        goal: parsedB.plan.goal,
        approach: summarizeApproach(parsedB.plan.plan),
        touches: [...parsedB.plan.touches],
      },
    ],
    disagreements,
    agreementSummary,
    createdAt: input.now.toISOString(),
  };

  storeEvidence(
    store,
    input.evidenceRoot,
    input.runId,
    "plan-contract",
    COMMITTEE_PLAN_ARTIFACT,
    Buffer.from(JSON.stringify(record), "utf8"),
    COMMITTEE_PLAN_ARTIFACT,
    input.now,
    { captureStatus: "ok" },
  );

  return { ok: true, plan: parsedSynth.plan, record };
}

/** Read and hash-verify the latest committee plan record for `taskRef`'s current planning generation. */
export function planCommitteeRecordOf(
  store: Store,
  evidenceRoot: string,
  taskRef: number,
  preloaded?: Artifact | null,
): CommitteePlanRecord | null {
  try {
    let artifact: Artifact | null;
    if (preloaded !== undefined) {
      artifact = preloaded;
    } else {
      const ref = store.refForId(taskRef);
      const generation = ref?.planningGeneration ?? 0;
      const row = store.handle.prepare(`SELECT a.id FROM artifact a
        JOIN run r ON r.id = a.run
        WHERE r.task_ref = ? AND r.role = 'planner' AND r.planning_generation = ?
          AND a.kind = 'plan-contract' AND a.capture = ?
        ORDER BY a.id DESC LIMIT 1`).get(taskRef, generation, COMMITTEE_PLAN_ARTIFACT);
      if (row === undefined) return null;
      artifact = store.getArtifact(Number(row["id"]));
    }
    if (artifact === null) return null;
    const verified = readVerifiedArtifact(evidenceRoot, artifact);
    if (!verified.ok) return null;
    const parsed = committeeRecordSchema.safeParse(JSON.parse(verified.content.toString("utf8")));
    if (!parsed.success) return null;
    return parsed.data as CommitteePlanRecord;
  } catch {
    return null;
  }
}
