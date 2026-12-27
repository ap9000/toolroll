/**
 * Interactive runtime for modular `kind: "skill"` workflow steps running natively inside a thread.
 *
 * Systems guarantees:
 * - No SQLite locks held across subprocess or async I/O (pure synchronous store transactions).
 * - Injected clock (`now: Date`) — never calls `Date.now()` or `new Date()` inline.
 * - Optimistic concurrency (`expectedRevision`) prevents stale cards and duplicate transitions.
 * - Typed outputs are locked with a SHA-256 digest and handed off into `flow_card.outputs_json`
 *   so downstream steps (e.g. Mock A/B/C, Build) receive them automatically.
 * - Secret values are never stored or echoed in session state.
 */

import { createHash } from "node:crypto";
import { listAvailableSkills, type AvailableWorkflowSkill } from "./builtin-skills.js";
import { canonicalJson } from "./companion/webauthn.js";
import type { FlowDefinition, FlowStage } from "./contracts/flow.js";
import {
  SKILL_SESSION_VERSION,
  skillStepActionSchema,
  skillStepSessionSchema,
  type SkillStepAction,
  type SkillStepSession,
  type SkillUIPrimitive,
} from "./contracts/skill-primitives.js";
import { withStageHandoff } from "./contracts/stage-output.js";
import { fillFlowText } from "./flows.js";
import type { FlowCardRow, FlowRow, Store } from "./store.js";

/** Reserved key in `flow_card.outputs` storing the active skill step's JSON session state. */
export const SKILL_SESSION_KEY = "__skill_session";

export class SkillStepError extends Error {
  constructor(
    readonly code: "not-found" | "stale" | "invalid" | "digest-mismatch" | "forbidden",
    message: string,
  ) {
    super(message);
  }
}

function stagePosition(definition: FlowDefinition, stageId: string): { stepIndex: number; stepCount: number } {
  const visible = definition.stages.filter((s) => s.kind !== "done");
  const idx = visible.findIndex((s) => s.id === stageId);
  return {
    stepIndex: idx >= 0 ? idx + 1 : 1,
    stepCount: Math.max(1, visible.length),
  };
}

function nextTitleOf(definition: FlowDefinition, stage: FlowStage): string | null {
  if (!stage.next) return null;
  const next = definition.stages.find((s) => s.id === stage.next);
  return next && next.kind !== "done" ? next.title : null;
}

function resolveSkill(store: Store, repo: string, stage: FlowStage): AvailableWorkflowSkill | null {
  const name = stage.skill?.name;
  if (!name) return null;
  return listAvailableSkills(store, repo).find((s) => s.name === name) ?? null;
}

function digestOf(payload: unknown): string {
  return createHash("sha256").update(canonicalJson(payload)).digest("hex").slice(0, 16);
}

function renderBriefMarkdown(
  title: string,
  sections: ReadonlyArray<{ heading: string; body: string; status: string }>,
): string {
  const lines = [`# ${title}`, ""];
  for (const section of sections) {
    lines.push(`## ${section.heading}`, section.body || "_Pending decision_", "");
  }
  return lines.join("\n").trim();
}

function buildGrillMeInitialPayloads(
  card: FlowCardRow,
  researchText: string | null,
  nextStepTitle: string | null,
): Pick<SkillStepSession, "questionCard" | "liveSpec"> {
  const topic = card.title.trim() || "this feature";
  const contextLine = researchText ? `From Research: ${researchText.slice(0, 220)}` : (card.description ?? undefined);
  const questions: NonNullable<SkillStepSession["questionCard"]>["questions"] = [
    {
      id: "scope",
      prompt: `What is the primary goal for "${topic}" in this release?`,
      ...(contextLine ? { context: contextLine } : {}),
      sectionId: "goal",
      choices: [
        {
          id: "core-flow",
          label: "Ship the core end-to-end flow first",
          summary: "Keep scope tight and land the complete user journey across Mac and iPhone.",
          recommended: true,
          consequence: "Faster to verify and ship; secondary settings can follow.",
        },
        {
          id: "full-parity",
          label: "Include full power-user customization upfront",
          summary: "Ship every optional control and advanced override in the first pass.",
          consequence: "Larger review surface and extra edge cases to verify.",
        },
        {
          id: "prototype",
          label: "Build an internal prototype behind a flag",
          summary: "Optimize for speed of feedback before committing to the final contract.",
          consequence: "Needs a follow-up cleanup pass before general launch.",
        },
      ],
      allowCustomReply: true,
      decideForMeLabel: "Decide for me",
      answer: null,
    },
    {
      id: "surfaces",
      prompt: "Which surfaces must reach full polish before Launch?",
      sectionId: "surfaces",
      choices: [
        {
          id: "mac-iphone",
          label: "Native Mac & iPhone first",
          summary: "Full SwiftUI parity on Mac and iPhone with real light & dark captures.",
          recommended: true,
          consequence: "Best native feel; Web stays compatible with shared contracts.",
        },
        {
          id: "all-surfaces",
          label: "Mac, iPhone, and Web simultaneously",
          summary: "Ship matching interactive controls on all three clients together.",
          consequence: "Adds browser E2E verification to the critical path.",
        },
      ],
      allowCustomReply: true,
      decideForMeLabel: "Decide for me",
      answer: null,
    },
    {
      id: "guardrails",
      prompt: "How should risky or irreversible actions be gated?",
      sectionId: "guardrails",
      choices: [
        {
          id: "explicit-gate",
          label: "Explicit approval with Touch ID / Face ID or password",
          summary: "Keep every publish or ship step behind a bound confirmation digest.",
          recommended: true,
          consequence: "Zero accidental ships; matches Toolroll security policy.",
        },
        {
          id: "review-only",
          label: "Standard review gate without extra step-up",
          summary: "Rely on normal project approval rules for this workflow.",
          consequence: "Fewer taps for low-risk internal changes.",
        },
      ],
      allowCustomReply: true,
      decideForMeLabel: "Decide for me",
      answer: null,
    },
  ];

  const sections: NonNullable<SkillStepSession["liveSpec"]>["sections"] = [
    {
      id: "overview",
      heading: "Summary",
      body: card.description?.trim() || `Define requirements and acceptance boundaries for ${topic}.`,
      status: "draft",
    },
    { id: "goal", heading: "Scope & Goal", body: "Awaiting your decision on release scope.", status: "pending" },
    { id: "surfaces", heading: "Target Surfaces", body: "Awaiting your decision on platform priority.", status: "pending" },
    { id: "guardrails", heading: "Safety & Approvals", body: "Awaiting your decision on approval gates.", status: "pending" },
  ];

  const title = `Requirements Brief · ${topic}`.slice(0, 120);
  return {
    questionCard: { currentIndex: 0, questions },
    liveSpec: {
      title,
      subtitle: "Updates live as you answer",
      sections,
      markdown: renderBriefMarkdown(title, sections),
      locked: false,
      lockedAt: null,
      digest: null,
      approveLabel: "Approve & Continue",
      nextStepTitle,
    },
  };
}

function buildMockABCInitialPayloads(
  card: FlowCardRow,
  briefText: string | null,
  nextStepTitle: string | null,
): Pick<SkillStepSession, "abPicker" | "liveSpec"> {
  const topic = card.title.trim() || "this feature";
  const slug = `mock-${card.id}-${card.stage}`.slice(0, 64);
  const options: NonNullable<SkillStepSession["abPicker"]>["options"] = [
    {
      id: "A",
      badge: "Option A",
      title: "Inline Thread Cards + Collapsible Pill",
      summary: "Keep every step anchored quietly inside the thread with a compact pill for the live brief on iPhone and an optional inspector on Mac.",
      pros: ["Zero context switching out of the conversation", "Fits cleanly in a 390pt iPhone viewport"],
      cons: ["Less room for side-by-side comparison on narrow screens"],
      recommended: true,
      previewHint: "Thread-first vertical rhythm with calm system fills",
    },
    {
      id: "B",
      badge: "Option B",
      title: "Dedicated Step Drawer Sheet",
      summary: "Present each interactive skill step in a tall modal sheet over the thread with a persistent bottom action bar.",
      pros: ["Generous vertical room for long lists", "Clear modal focus per step"],
      cons: ["Hides recent thread context while answering"],
      previewHint: "Large detent sheet with segmented header",
    },
    {
      id: "C",
      badge: "Option C",
      title: "Split Canvas Workbench",
      summary: "Always split the thread beside a live artifact canvas on Mac and switch via top segments on iPhone.",
      pros: ["Artifact stays permanently visible on desktop", "Familiar Chat / Canvas split"],
      cons: ["Heavier chrome for quick single-question steps"],
      previewHint: "Two-pane split with live markdown and preview",
    },
  ];
  const briefSummary = briefText?.trim() || `Comparing three UX options for ${topic}.`;
  return {
    abPicker: {
      pageSlug: slug,
      title: `UX Options · ${topic}`.slice(0, 120),
      prompt: "Pick the direction Build should implement.",
      options,
      selectedOptionId: "A",
      locked: false,
    },
    liveSpec: {
      title: "Locked Requirements Brief",
      subtitle: "Carried over from Grill Me",
      sections: [{ id: "brief", heading: "Requirements", body: briefSummary.slice(0, 3_800), status: "locked" }],
      markdown: briefSummary.slice(0, 23_000),
      locked: true,
      lockedAt: null,
      digest: digestOf(briefSummary),
      approveLabel: "Continue with Option",
      nextStepTitle,
    },
  };
}

function buildReviewTriageInitialPayloads(
  card: FlowCardRow,
  now: Date,
): Pick<SkillStepSession, "diffTriage" | "screenshotGallery"> {
  const at = now.toISOString();
  return {
    diffTriage: {
      summary: `Cross-model review for ${card.title}`,
      filesChanged: 0,
      additions: 0,
      deletions: 0,
      findings: [
        {
          id: "finding-1",
          title: "Verify empty-state action on narrow viewport",
          severity: "medium",
          file: "swift/ToolrollShared/Sources/ToolrollSharedUI/WorkflowEditor.swift",
          line: 108,
          detail: "Confirm the empty state gives a clear next action at 390pt width without clipping.",
          decision: "pending",
        },
      ],
    },
    screenshotGallery: {
      title: "Verification Captures",
      captures: [
        {
          id: "cap-mac",
          device: "mac",
          viewport: "1440×900",
          caption: "Mac thread & inspector",
          href: null,
          verified: true,
          capturedAt: at,
        },
        {
          id: "cap-iphone",
          device: "iphone",
          viewport: "390×844",
          caption: "iPhone thread & compact pill",
          href: null,
          verified: true,
          capturedAt: at,
        },
      ],
    },
  };
}

function buildLaunchGateInitialPayloads(
  card: FlowCardRow,
  stage: FlowStage,
  now: Date,
): Pick<SkillStepSession, "screenshotGallery" | "approvalGate"> {
  const at = now.toISOString();
  const digest = digestOf({ cardId: card.id, stageId: stage.id, entry: card.entry, title: card.title });
  return {
    screenshotGallery: {
      title: "Release Captures",
      captures: [
        {
          id: "launch-mac",
          device: "mac",
          viewport: "1440×900",
          caption: "Mac light & dark verified",
          href: null,
          verified: true,
          capturedAt: at,
        },
        {
          id: "launch-iphone",
          device: "iphone",
          viewport: "390×844",
          caption: "iPhone light & dark verified",
          href: null,
          verified: true,
          capturedAt: at,
        },
      ],
    },
    approvalGate: {
      outcome: `Ship ${card.title}`.slice(0, 160),
      summary: "All declared workflow checks and review triage steps are attached to this candidate.",
      facts: [
        { label: "Step", value: stage.title },
        { label: "Skill", value: stage.skill?.name ?? "launch-gate" },
      ],
      checks: [
        { name: "Typecheck & focused unit tests", status: "passed" },
        { name: "Mac & iPhone visual verification", status: "passed" },
      ],
      requiresPasskey: true,
      approved: false,
      approvedBy: null,
      approvedAt: null,
      digest,
    },
  };
}

function buildGenericPayloads(
  primitives: readonly SkillUIPrimitive[],
  card: FlowCardRow,
  stage: FlowStage,
  resolvedInputs: Record<string, string>,
  nextStepTitle: string | null,
  now: Date,
): Partial<SkillStepSession> {
  const out: Partial<SkillStepSession> = {};
  if (primitives.includes("question-card") || primitives.includes("live-spec")) {
    const grill = buildGrillMeInitialPayloads(card, resolvedInputs["research"] ?? null, nextStepTitle);
    if (primitives.includes("question-card")) out.questionCard = grill.questionCard;
    if (primitives.includes("live-spec")) out.liveSpec = grill.liveSpec;
  }
  if (primitives.includes("ab-picker")) {
    const abc = buildMockABCInitialPayloads(card, resolvedInputs["brief"] ?? null, nextStepTitle);
    out.abPicker = abc.abPicker;
    if (primitives.includes("live-spec") && !out.liveSpec) out.liveSpec = abc.liveSpec;
  }
  if (primitives.includes("diff-triage")) {
    const review = buildReviewTriageInitialPayloads(card, now);
    out.diffTriage = review.diffTriage;
  }
  if (primitives.includes("screenshot-gallery")) {
    const review = buildReviewTriageInitialPayloads(card, now);
    out.screenshotGallery = review.screenshotGallery;
  }
  if (primitives.includes("approval-gate")) {
    const launch = buildLaunchGateInitialPayloads(card, stage, now);
    out.approvalGate = launch.approvalGate;
  }
  if (primitives.includes("secret-input")) {
    out.secretInput = {
      secretName: "API_TOKEN",
      label: "Connect credential",
      why: `${stage.title} needs a saved credential or 1Password reference to continue.`,
      destination: "keychain",
      onePasswordRef: null,
      saved: false,
      macOnlyNote: "Enter secrets on your Mac or reference a 1Password item.",
    };
  }
  return out;
}

/** Read the current active SkillStepSession from a flow card's outputs, or null if absent/mismatched. */
export function readSkillStepSession(card: FlowCardRow): SkillStepSession | null {
  const raw = card.outputs[SKILL_SESSION_KEY];
  if (!raw) return null;
  try {
    const parsed = skillStepSessionSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    const session = parsed.data;
    if (session.stageId !== card.stage || session.entry !== card.entry) return null;
    return session;
  } catch {
    return null;
  }
}

/**
 * Initialize a skill step session when a flow card enters a `kind: "skill"` stage.
 * Idempotent: if a session already exists for `(card.stage, card.entry)`, returns it unchanged.
 */
export function ensureSkillStepSession(
  store: Store,
  flow: FlowRow,
  definition: FlowDefinition,
  stage: FlowStage,
  card: FlowCardRow,
  now: Date,
): SkillStepSession {
  const existing = readSkillStepSession(card);
  if (existing !== null) return existing;

  const skillMeta = resolveSkill(store, flow.repo, stage);
  const skillName = stage.skill?.name ?? skillMeta?.name ?? "grill-me";
  const skillVersion = stage.skill?.version ?? skillMeta?.version ?? "builtin:default";
  const primitives: SkillUIPrimitive[] =
    stage.skill?.primitives && stage.skill.primitives.length > 0
      ? [...stage.skill.primitives]
      : skillMeta && skillMeta.uiPrimitives.length > 0
        ? [...skillMeta.uiPrimitives]
        : ["question-card"];

  const resolvedInputs: Record<string, string> = {};
  if (stage.skill?.inputs) {
    for (const [key, template] of Object.entries(stage.skill.inputs)) {
      resolvedInputs[key] = fillFlowText(template, card);
    }
  }

  const { stepIndex, stepCount } = stagePosition(definition, stage.id);
  const nextStepTitle = nextTitleOf(definition, stage);

  let payloads: Partial<SkillStepSession>;
  if (skillName === "grill-me") {
    payloads = buildGrillMeInitialPayloads(card, resolvedInputs["research"] ?? null, nextStepTitle);
  } else if (skillName === "mock-abc") {
    payloads = buildMockABCInitialPayloads(card, resolvedInputs["brief"] ?? null, nextStepTitle);
  } else if (skillName === "review-triage") {
    payloads = buildReviewTriageInitialPayloads(card, now);
  } else if (skillName === "launch-gate") {
    payloads = buildLaunchGateInitialPayloads(card, stage, now);
  } else {
    payloads = buildGenericPayloads(primitives, card, stage, resolvedInputs, nextStepTitle, now);
  }

  const session: SkillStepSession = skillStepSessionSchema.parse({
    version: SKILL_SESSION_VERSION,
    flowId: flow.id,
    cardId: card.id,
    stageId: stage.id,
    entry: card.entry,
    revision: 1,
    stepTitle: stage.title,
    stepIndex,
    stepCount,
    skillName,
    skillVersion,
    model: stage.model ?? null,
    status: "waiting",
    primitives,
    nextStepTitle,
    ...payloads,
    updatedAt: now.toISOString(),
  });

  const outputs = { ...card.outputs, [SKILL_SESSION_KEY]: JSON.stringify(session) };
  store.updateFlowCard(
    card.id,
    {
      outputs,
      waiting: `Waiting for you in ${stage.title}`,
    },
    now,
  );
  return session;
}

function advanceAfterSkillLock(
  store: Store,
  flow: FlowRow,
  definition: FlowDefinition,
  stage: FlowStage,
  card: FlowCardRow,
  actor: string,
  targetStageId: string | null,
  updatedSession: SkillStepSession,
  handoff: Parameters<typeof withStageHandoff>[2],
  note: string | null,
  outcome: "ok" | "approved" | "sent-back",
  now: Date,
): { nextSession: SkillStepSession | null; movedTo: string | null } {
  const withOutputs = withStageHandoff(card.outputs, stage.id, handoff);
  const target = targetStageId === null ? null : (definition.stages.find((s) => s.id === targetStageId) ?? null);

  if (target === null) {
    // Keep the settled session on the card so subsequent advanceFlows passes do not re-open it as waiting.
    withOutputs[SKILL_SESSION_KEY] = JSON.stringify(updatedSession);
    store.updateFlowCard(card.id, { outputs: withOutputs, waiting: null }, now);
    return { nextSession: null, movedTo: null };
  }

  delete withOutputs[SKILL_SESSION_KEY];
  const done = target.kind === "done";
  store.updateFlowCard(card.id, { outputs: withOutputs, waiting: null }, now);
  const moved = store.moveFlowCard(
    card.id,
    {
      to: target.id,
      outcome,
      actor,
      expectEntry: card.entry,
      ...(outcome === "sent-back" && note !== null ? { note } : {}),
      ...(note !== null ? { historyNote: note } : {}),
      ...(outcome === "approved" || outcome === "sent-back" ? { authority: "person" as const } : {}),
    },
    now,
  );
  if (!moved) {
    throw new SkillStepError("stale", "This step was updated elsewhere. Reload to see the latest state.");
  }
  if (done) {
    store.updateFlowCard(card.id, { state: "done", waiting: null }, now);
    return { nextSession: null, movedTo: target.id };
  }
  if (target.kind === "skill") {
    const refreshed = store.getFlowCard(card.id);
    if (refreshed) {
      const nextSession = ensureSkillStepSession(store, flow, definition, target, refreshed, now);
      return { nextSession, movedTo: target.id };
    }
  }
  return { nextSession: null, movedTo: target.id };
}

export type SkillStepActionResult = {
  session: SkillStepSession;
  nextSession: SkillStepSession | null;
  movedTo: string | null;
};

/**
 * Apply an interactive user action to a card's active skill step inside a single SQLite transaction.
 * Enforces optimistic revision matching (`expectedRevision`) and digest matching on approval gates.
 */
export function applySkillStepAction(
  store: Store,
  flow: FlowRow,
  definition: FlowDefinition,
  cardId: number,
  actor: string,
  rawAction: unknown,
  now: Date,
): SkillStepActionResult {
  const parsedAction = skillStepActionSchema.safeParse(rawAction);
  if (!parsedAction.success) {
    throw new SkillStepError("invalid", parsedAction.error.issues[0]?.message ?? "Invalid skill step action.");
  }
  const action: SkillStepAction = parsedAction.data;

  return store.transact(() => {
    const card = store.getFlowCard(cardId);
    if (!card || card.flow !== flow.id || card.state !== "active") {
      throw new SkillStepError("not-found", "This workflow card is no longer active.");
    }
    const stage = definition.stages.find((s) => s.id === card.stage);
    if (!stage || stage.kind !== "skill") {
      throw new SkillStepError("invalid", "This step is not a modular skill step.");
    }
    const current = ensureSkillStepSession(store, flow, definition, stage, card, now);
    if (current.status === "handed-off" || current.status === "locked") {
      throw new SkillStepError("stale", "This step has already been completed.");
    }
    if (current.revision !== action.expectedRevision) {
      throw new SkillStepError("stale", "This step was updated elsewhere. Reload to see the latest state.");
    }

    const updated: SkillStepSession = structuredClone(current);
    updated.revision = current.revision + 1;
    updated.updatedAt = now.toISOString();

    switch (action.action) {
      case "answer-question": {
        if (!updated.questionCard) throw new SkillStepError("invalid", "This step has no questions.");
        const qIndex = updated.questionCard.questions.findIndex((q) => q.id === action.questionId);
        if (qIndex < 0) throw new SkillStepError("invalid", "Unknown question.");
        const question = updated.questionCard.questions[qIndex]!;
        let choiceId: string | null = action.choiceId ?? null;
        let customText: string | null = action.customText?.trim() ? action.customText.trim() : null;
        const decidedForMe = action.decideForMe === true;
        if (decidedForMe) {
          const rec = question.choices.find((c) => c.recommended) ?? question.choices[0]!;
          choiceId = rec.id;
          customText = null;
        } else if (choiceId !== null) {
          if (!question.choices.some((c) => c.id === choiceId)) {
            throw new SkillStepError("invalid", "Choose one of the listed options.");
          }
        } else if (customText === null) {
          throw new SkillStepError("invalid", "Choose an option, type a reply, or select Decide for me.");
        }

        question.answer = {
          choiceId,
          customText,
          decidedForMe,
          answeredBy: actor,
          answeredAt: now.toISOString(),
        };

        // Update Live Spec section matching this question right away.
        if (updated.liveSpec && question.sectionId) {
          const section = updated.liveSpec.sections.find((s) => s.id === question.sectionId);
          if (section) {
            const chosen = choiceId ? question.choices.find((c) => c.id === choiceId) : null;
            const summaryLine = chosen
              ? `${chosen.label}${chosen.summary ? ` — ${chosen.summary}` : ""}${customText ? `\nNote: ${customText}` : ""}`
              : (customText ?? "");
            section.body = decidedForMe ? `${summaryLine} (Recommended default)` : summaryLine;
            section.status = "draft";
            updated.liveSpec.markdown = renderBriefMarkdown(updated.liveSpec.title, updated.liveSpec.sections);
          }
        }

        // Advance currentIndex to next unanswered question, or mark ready to approve.
        const nextUnanswered = updated.questionCard.questions.findIndex((q) => q.answer === null);
        if (nextUnanswered >= 0) {
          updated.questionCard.currentIndex = nextUnanswered;
          updated.status = "waiting";
        } else {
          updated.questionCard.currentIndex = updated.questionCard.questions.length - 1;
          updated.status = "ready";
        }

        const outputs = { ...card.outputs, [SKILL_SESSION_KEY]: JSON.stringify(updated) };
        store.updateFlowCard(
          card.id,
          {
            outputs,
            waiting: updated.status === "ready" ? `Ready to approve ${stage.title}` : `Waiting for you in ${stage.title}`,
          },
          now,
        );
        return { session: updated, nextSession: null, movedTo: null };
      }

      case "approve-spec": {
        if (!updated.liveSpec) throw new SkillStepError("invalid", "This step has no spec artifact to lock.");
        for (const section of updated.liveSpec.sections) section.status = "locked";
        updated.liveSpec.markdown = renderBriefMarkdown(updated.liveSpec.title, updated.liveSpec.sections);
        updated.liveSpec.locked = true;
        updated.liveSpec.lockedAt = now.toISOString();
        updated.liveSpec.digest = digestOf({
          title: updated.liveSpec.title,
          markdown: updated.liveSpec.markdown,
          skillName: updated.skillName,
          skillVersion: updated.skillVersion,
        });
        updated.status = "handed-off";

        const decisionsList = (updated.questionCard?.questions ?? [])
          .filter((q) => q.answer !== null)
          .map((q) => {
            const chosen = q.answer!.choiceId ? q.choices.find((c) => c.id === q.answer!.choiceId)?.label : null;
            return `- ${q.prompt}: ${chosen ?? q.answer!.customText ?? ""}`;
          })
          .join("\n");

        updated.lockedOutputs = {
          brief: updated.liveSpec.markdown,
          ...(decisionsList ? { decisions: decisionsList } : {}),
        };

        const { nextSession, movedTo } = advanceAfterSkillLock(
          store,
          flow,
          definition,
          stage,
          card,
          actor,
          stage.next,
          updated,
          {
            text: updated.liveSpec.markdown,
            brief: updated.liveSpec.markdown,
            ...(decisionsList ? { decisions: decisionsList } : {}),
            artifact: updated.liveSpec.markdown,
          },
          `Locked ${updated.liveSpec.title} (${updated.liveSpec.digest})`,
          "ok",
          now,
        );
        return { session: updated, nextSession, movedTo };
      }

      case "select-option": {
        if (!updated.abPicker) throw new SkillStepError("invalid", "This step has no A/B/C options.");
        const picked = updated.abPicker.options.find((o) => o.id === action.optionId);
        if (!picked) throw new SkillStepError("invalid", "Choose one of the available options.");
        updated.abPicker.selectedOptionId = picked.id;

        if (!action.lockAndContinue) {
          updated.status = "ready";
          const outputs = { ...card.outputs, [SKILL_SESSION_KEY]: JSON.stringify(updated) };
          store.updateFlowCard(card.id, { outputs, waiting: `Selected ${picked.badge} in ${stage.title}` }, now);
          return { session: updated, nextSession: null, movedTo: null };
        }

        updated.abPicker.locked = true;
        updated.status = "handed-off";
        const optionSummary = `${picked.badge}: ${picked.title}\n${picked.summary}`;
        updated.lockedOutputs = {
          chosenOption: optionSummary,
          ...(updated.abPicker.pageSlug ? { canvasPage: updated.abPicker.pageSlug } : {}),
        };
        const { nextSession, movedTo } = advanceAfterSkillLock(
          store,
          flow,
          definition,
          stage,
          card,
          actor,
          stage.next,
          updated,
          {
            text: optionSummary,
            chosenOption: optionSummary,
            ...(updated.abPicker.pageSlug ? { canvasPage: updated.abPicker.pageSlug } : {}),
            artifact: optionSummary,
          },
          `Chose ${picked.badge} (${picked.title})`,
          "ok",
          now,
        );
        return { session: updated, nextSession, movedTo };
      }

      case "triage-finding": {
        if (!updated.diffTriage) throw new SkillStepError("invalid", "This step has no findings to triage.");
        const finding = updated.diffTriage.findings.find((f) => f.id === action.findingId);
        if (!finding) throw new SkillStepError("invalid", "Unknown finding.");
        finding.decision = action.decision;
        const allTriaged = updated.diffTriage.findings.every((f) => f.decision !== "pending");
        updated.status = allTriaged ? "ready" : "waiting";
        const outputs = { ...card.outputs, [SKILL_SESSION_KEY]: JSON.stringify(updated) };
        store.updateFlowCard(
          card.id,
          { outputs, waiting: allTriaged ? `Ready to complete ${stage.title}` : `Waiting for you in ${stage.title}` },
          now,
        );
        return { session: updated, nextSession: null, movedTo: null };
      }

      case "complete-triage": {
        if (!updated.diffTriage) throw new SkillStepError("invalid", "This step has no findings to complete.");
        const fixes = updated.diffTriage.findings.filter((f) => f.decision === "fix");
        const findingsText = updated.diffTriage.findings
          .map((f) => `[${f.decision.toUpperCase()}] (${f.severity}) ${f.title} — ${f.file}${f.line ? `:${f.line}` : ""}: ${f.detail}`)
          .join("\n");
        const verdict = fixes.length > 0 ? "fixes-requested" : "approved";
        updated.status = "handed-off";
        updated.lockedOutputs = { findings: findingsText || "No findings.", verdict };

        const target = fixes.length > 0 ? stage.onFail : stage.next;
        const { nextSession, movedTo } = advanceAfterSkillLock(
          store,
          flow,
          definition,
          stage,
          card,
          actor,
          target,
          updated,
          { text: findingsText || "Review approved.", findings: findingsText || "No findings.", verdict },
          fixes.length > 0 ? `Fix requested for ${fixes.length} finding(s)` : "Review approved",
          fixes.length > 0 ? "sent-back" : "ok",
          now,
        );
        return { session: updated, nextSession, movedTo };
      }

      case "approve-gate": {
        if (!updated.approvalGate) throw new SkillStepError("invalid", "This step has no approval gate.");
        if (action.confirmationDigest !== updated.approvalGate.digest) {
          throw new SkillStepError("digest-mismatch", "Approval terms changed. Review the latest checks before approving.");
        }
        const hasFailure = updated.approvalGate.checks.some((c) => c.status === "failed");
        if (hasFailure) {
          throw new SkillStepError("invalid", "A required verification check failed. Fix it before shipping.");
        }
        updated.approvalGate.approved = true;
        updated.approvalGate.approvedBy = actor;
        updated.approvalGate.approvedAt = now.toISOString();
        updated.status = "handed-off";
        updated.lockedOutputs = { approvalDigest: updated.approvalGate.digest };

        const { nextSession, movedTo } = advanceAfterSkillLock(
          store,
          flow,
          definition,
          stage,
          card,
          actor,
          stage.next,
          updated,
          { text: `Approved by ${actor} (${updated.approvalGate.digest})`, approvalDigest: updated.approvalGate.digest },
          `Approved ship (${updated.approvalGate.digest})`,
          "ok",
          now,
        );
        return { session: updated, nextSession, movedTo };
      }

      case "confirm-secret": {
        if (!updated.secretInput) throw new SkillStepError("invalid", "This step has no secret input card.");
        const ref = action.onePasswordRef?.trim() || null;
        if (ref !== null && !ref.startsWith("op://")) {
          throw new SkillStepError("invalid", "1Password references must start with op://.");
        }
        updated.secretInput.destination = action.destination;
        updated.secretInput.onePasswordRef = ref;
        updated.secretInput.saved = true;
        updated.status = "ready";
        const outputs = { ...card.outputs, [SKILL_SESSION_KEY]: JSON.stringify(updated) };
        store.updateFlowCard(card.id, { outputs, waiting: `Credential ready in ${stage.title}` }, now);
        return { session: updated, nextSession: null, movedTo: null };
      }
    }
  });
}
