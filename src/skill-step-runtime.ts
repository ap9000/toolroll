/**
 * Interactive skill steps: a card waits while a person answers questions or chooses an option, and the answers go on to
 * the next step.
 *
 * - The step pass opens a step with what Claude wrote for this card (flow-steps.ts); nothing here invents content.
 * - Each act is one short store transaction with the clock passed in, and names the revision it was made on.
 * - A person's answers decide what is built. They never approve a result: an approval step does that, with its passkey.
 */
import { createHash } from "node:crypto";
import { workflowSkill, type AvailableWorkflowSkill } from "./builtin-skills.js";
import { canonicalJson } from "./companion/webauthn.js";
import type { FlowDefinition, FlowStage } from "./contracts/flow.js";
import { SKILL_SESSION_VERSION, skillStepActionSchema, skillStepSessionSchema, type SkillStepAction, type SkillStepSession } from "./contracts/skill-primitives.js";
import { withStageHandoff } from "./contracts/stage-output.js";
import { scanForSecrets } from "./evidence.js";
import { flowPersonOf } from "./flow-send.js";
import { fillFlowText } from "./flows.js";
import { briefMarkdown, type SkillWords } from "./skill-step-write.js";
import type { FlowCardRow, FlowRow, Store } from "./store.js";
import { decidingAuthority } from "./flow-approved.js";

/** Reserved key in `flow_card.outputs` for the open step: never shown as a step's output. */
const SKILL_SESSION_KEY = "__skill_session";

export class SkillStepError extends Error {
  constructor(readonly code: "not-found" | "stale" | "invalid" | "not-yours", message: string) {
    super(message);
  }
}

/** Each visit counts its changes from a number of its own, so an act made on an earlier visit never fits a later one. */
const firstRevision = (entry: number) => entry * 1_000_000 + 1;

const STALE = "This step was updated elsewhere. Reload to see the latest.";

/** The skill a step runs, or why it can't: missing, or a project's skill that changed since the workflow was saved. */
export function skillOf(store: Store, repo: string, stage: FlowStage): { ok: true; skill: AvailableWorkflowSkill } | { ok: false; said: string } {
  const name = stage.skill?.name ?? "";
  const pinned = stage.skill?.version ?? null, skill = workflowSkill(store, repo, name, pinned);
  if (skill === null) return { ok: false, said: `There's no skill called ${name || "(none)"} that can run as a step in this project.` };
  if (skill.source !== "builtin" && pinned !== null && pinned !== skill.version) return { ok: false, said: `The ${name} skill changed. Open the workflow and choose it again to use the new version.` };
  return { ok: true, skill };
}

export function skillInputs(stage: FlowStage, card: FlowCardRow): Record<string, string> {
  return Object.fromEntries(Object.entries(stage.skill?.inputs ?? {}).map(([key, template]) => [key, fillFlowText(template, card)]));
}

export function nextTitleOf(definition: FlowDefinition, stage: FlowStage): string | null {
  const next = definition.stages.find(one => one.id === stage.next);
  return next !== undefined && next.kind !== "done" ? next.title : null;
}

/** The step a card is open at, or null: it isn't at a skill step, or Claude hasn't written it yet. */
export function readSkillStepSession(card: FlowCardRow): SkillStepSession | null {
  const raw = card.outputs[SKILL_SESSION_KEY];
  if (raw === undefined) return null;
  try {
    const parsed = skillStepSessionSchema.safeParse(JSON.parse(raw));
    return parsed.success && parsed.data.stageId === card.stage && parsed.data.entry === card.entry ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Who an open step waits for, and where they answer. */
export const skillWaiting = (session: SkillStepSession, person: string) => `Waiting for ${person} to ${session.abPicker === undefined ? "answer" : "choose"}, in the Mac or iPhone app`;

/** Open the step with what was written for this visit. False when the card moved while it was being written. */
export function openSkillStep(store: Store, definition: FlowDefinition, stage: FlowStage, at: { card: number; entry: number }, skill: AvailableWorkflowSkill, words: SkillWords, flow: FlowRow, now: Date): boolean {
  return store.transact(() => {
    const card = store.getFlowCard(at.card);
    if (card === null || card.state !== "active" || card.entry !== at.entry || card.stage !== stage.id) return false;
    const visible = definition.stages.filter(one => one.kind !== "done");
    const session = skillStepSessionSchema.parse({
      version: SKILL_SESSION_VERSION, flowId: card.flow, cardId: card.id, stageId: stage.id, entry: card.entry, revision: firstRevision(card.entry),
      stepTitle: stage.title, stepIndex: Math.max(0, visible.findIndex(one => one.id === stage.id)) + 1, stepCount: Math.max(1, visible.length),
      skillName: skill.name, skillVersion: skill.version, status: "waiting", primitives: words.abPicker === undefined ? ["question-card", "live-spec"] : ["ab-picker"], nextStepTitle: nextTitleOf(definition, stage),
      ...words, updatedAt: now.toISOString(),
    });
    store.updateFlowCard(card.id, { outputs: { ...card.outputs, [SKILL_SESSION_KEY]: JSON.stringify(session) }, waiting: skillWaiting(session, flowPersonOf(card, flow)) }, now);
    return true;
  });
}

export type SkillStepActionResult = { session: SkillStepSession; nextSession: SkillStepSession | null; movedTo: string | null };

/** One act on the open step, on exactly the revision the person saw. */
export function applySkillStepAction(store: Store, flow: FlowRow, definition: FlowDefinition, cardId: number, actor: string, rawAction: unknown, now: Date): SkillStepActionResult {
  const parsed = skillStepActionSchema.safeParse(rawAction);
  if (!parsed.success) throw new SkillStepError("invalid", parsed.error.issues[0]?.message ?? "That isn't something this step can do.");
  const action: SkillStepAction = parsed.data;
  return store.transact(() => {
    const card = store.getFlowCard(cardId);
    if (card === null || card.flow !== flow.id || card.state !== "active") throw new SkillStepError("not-found", "This card is no longer active.");
    const stage = definition.stages.find(one => one.id === card.stage);
    if (stage?.kind !== "skill") throw new SkillStepError("stale", STALE);
    const person = flowPersonOf(card, flow);
    if (person !== actor) throw new SkillStepError("not-yours", `Only ${person} answers here.`);
    const session = readSkillStepSession(card);
    if (session === null) throw new SkillStepError("stale", "This step isn't ready yet.");
    if (session.revision !== action.expectedRevision) throw new SkillStepError("stale", STALE);
    session.revision++;
    session.updatedAt = now.toISOString();

    const keep = (): SkillStepActionResult => {
      store.updateFlowCard(card.id, { outputs: { ...card.outputs, [SKILL_SESSION_KEY]: JSON.stringify(session) } }, now);
      return { session, nextSession: null, movedTo: null };
    };
    const finish = (handoff: Parameters<typeof withStageHandoff>[2], note: string): SkillStepActionResult => {
      session.status = "handed-off";
      const outputs = withStageHandoff(card.outputs, stage.id, handoff);
      delete outputs[SKILL_SESSION_KEY];
      // The words come from the card (Claude writes them with no tools) and from the person's own answers.
      store.updateFlowCard(card.id, { outputs, ...(decidingAuthority() === "person" ? { words: "own" as const } : {}), waiting: stage.next === null ? "Finished here. Move the card on when you're ready." : null }, now);
      if (stage.next !== null && !store.moveFlowCard(card.id, { to: stage.next, outcome: "ok", actor, expectEntry: card.entry, historyNote: note }, now)) throw new SkillStepError("stale", STALE);
      store.recordAction({ at: now.toISOString(), actor, repo: flow.repo, taskId: card.primaryTask, runId: null, action: "flow answers", outcome: "answered", source: "request", detail: `${flow.name} · card ${card.id} · ${stage.title}: ${note}` });
      return { session, nextSession: null, movedTo: stage.next };
    };

    switch (action.action) {
      case "answer-question": {
        const asked = session.questionCard, question = asked?.questions.find(one => one.id === action.questionId);
        if (asked === undefined || question === undefined) throw new SkillStepError("invalid", "That question isn't part of this step.");
        const words = action.customText?.trim() || null;
        if (words !== null && scanForSecrets(words).length > 0) throw new SkillStepError("invalid", "That looks like a password or key. Take it out: answers are shown to agents.");
        const chosen = action.decideForMe === true ? question.choices.find(one => one.recommended === true)
          : action.choiceId ? question.choices.find(one => one.id === action.choiceId) : undefined;
        if (chosen === undefined && (action.decideForMe === true || action.choiceId || words === null)) throw new SkillStepError("invalid", "Choose one of the options, or write your own answer.");
        const own = action.decideForMe === true ? null : words;
        question.answer = { choiceId: chosen?.id ?? null, customText: own, decidedForMe: action.decideForMe === true, answeredBy: actor, answeredAt: now.toISOString() };
        const section = session.liveSpec?.sections.find(one => one.id === question.sectionId);
        if (session.liveSpec !== undefined && section !== undefined) {
          const picked = chosen === undefined ? "" : `${chosen.label}${chosen.summary === undefined ? "" : `: ${chosen.summary}`}${action.decideForMe === true ? " (Claude's suggestion)" : ""}`;
          section.body = [picked, own === null ? "" : chosen === undefined ? own : `Note: ${own}`].filter(one => one !== "").join("\n");
          section.status = "draft";
          session.liveSpec.markdown = briefMarkdown(session.liveSpec.title, session.liveSpec.sections);
        }
        const open = asked.questions.findIndex(one => one.answer === null);
        asked.currentIndex = open >= 0 ? open : asked.questions.length - 1;
        session.status = open >= 0 ? "waiting" : "ready";
        return keep();
      }
      case "approve-spec": {
        const spec = session.liveSpec, asked = session.questionCard;
        if (spec === undefined || asked === undefined) throw new SkillStepError("invalid", "This step has no brief to approve.");
        if (asked.questions.some(one => one.answer === null)) throw new SkillStepError("invalid", "Answer every question first.");
        for (const section of spec.sections) section.status = "locked";
        Object.assign(spec, { locked: true, lockedAt: now.toISOString(), digest: createHash("sha256").update(canonicalJson({ title: spec.title, markdown: spec.markdown })).digest("hex").slice(0, 16) });
        const decisions = asked.questions.map(one => `- ${one.prompt} ${[one.choices.find(choice => choice.id === one.answer!.choiceId)?.label, one.answer!.customText].filter(Boolean).join(". ")}`).join("\n");
        return finish({ text: spec.markdown, brief: spec.markdown, decisions }, "Approved the brief");
      }
      case "select-option": {
        const picker = session.abPicker, picked = picker?.options.find(one => one.id === action.optionId);
        if (picker === undefined || picked === undefined) throw new SkillStepError("invalid", "Choose one of the options.");
        picker.selectedOptionId = picked.id;
        if (action.lockAndContinue !== true) { session.status = "ready"; return keep(); }
        picker.locked = true;
        const chosen = [`${picked.badge}: ${picked.title}`, picked.summary].join("\n");
        return finish({ text: chosen, chosenOption: chosen }, `Chose ${picked.badge}: ${picked.title}`);
      }
    }
  });
}
