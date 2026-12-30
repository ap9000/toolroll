import { canCapSpend } from "./workflow-budget.js";
import { dynamicRequest, type WorkflowDraft } from "./contracts/workflow-draft.js";
import { outsideLines } from "./workflow-outside.js";
import { unsafeOnPhone } from "./workflow-secrets.js";

export function usesChat(draft: WorkflowDraft) {
  return draft.steps.some(step => "crew" in step && !!(step.crew?.post || step.crew?.read || step.crew?.waitMinutes));
}

/** How many agents a draft starts. A list has as many as it has items, which nobody knows yet. */
export const agentsIn = (draft: WorkflowDraft) => draft.steps.reduce((n, step) => n + (step.kind === "fan-out" ? 2 : "jobs" in step ? step.jobs.length : "job" in step || "agent" in step ? 1 : 0), 0);

/** What a new plan changes in the paused one, step by step. The terms a person approves and the card both say it. */
export function planChanges(before: WorkflowDraft, after: WorkflowDraft) {
  const old = new Map(before.steps.map(step => [step.id, JSON.stringify(step)]));
  const kept = new Set(after.steps.map(step => step.id));
  return {
    changes: new Map(after.steps.flatMap(step => old.get(step.id) === JSON.stringify(step) ? [] : [[step.id, old.has(step.id) ? "changed" : "new"] as const])),
    // The older plan's words may not be fit to show. The step is still named as removed.
    removed: before.steps.filter(step => !kept.has(step.id)).map(step => unsafeOnPhone(step.title) ? "A step whose name can’t be shown" : step.title),
  };
}

export function withPlanChanges(card: ReturnType<typeof workflowCardData>, before: WorkflowDraft, after: WorkflowDraft) {
  if (!card) return card;
  const { changes, removed } = planChanges(before, after);
  return { ...card, ...(removed.length && { removed }),
    steps: card.steps.map(step => ({ ...step, ...(changes.has(step.id) && { change: changes.get(step.id)! }) })) };
}

export function workflowCardData(raw: unknown) {
  const parsed = dynamicRequest.safeParse(raw);
  if (!parsed.success || unsafeOnPhone(parsed.data)) return undefined;
  const { draft, replan, setup, fallback, reason, chatUpdate, sources } = parsed.data;
  const preset = !!fallback || setup?.planning === "preset" || setup?.planning === "auto" && setup.communication === "crew";
  return {
    ...(chatUpdate && { change: { ...chatUpdate, button: chatUpdate.enabled ? "Turn on" : "Turn off",
      from: chatUpdate.enabled ? "isolated" : "crew", to: chatUpdate.enabled ? "crew" : "isolated" } }),
    outside: outsideLines(sources),
    kind: chatUpdate ? "setup" as const : replan ? "replan" as const : "draft" as const, ...(replan && { replaces: replan }),
    preset: draft.preset, planning: preset ? "preset" as const : "dynamic" as const,
    communication: (chatUpdate?.enabled ?? usesChat(draft)) ? "crew" as const : "isolated" as const,
    planningBy: setup && setup.planning !== "auto" && (!fallback || setup.planning === "preset") ? setup.planningBy ?? "person" as const : "lead" as const,
    signals: parsed.data.signals ?? [], alternatives: parsed.data.alternatives ?? [],
    ...(setup?.from && { setupFrom: setup.from }),
    communicationBy: !chatUpdate && setup && setup.communication !== "auto" ? setup.communicationBy ?? "person" as const : "lead" as const,
    ...(setup && { requested: setup }),
    reason: fallback ? "The draft didn’t pass review. This preset is an alternative." : reason ??
      (preset ? "The preset covers the work." : "These steps fit the work in this request."),
    costRange: { minMicrousd: 0, maxMicrousd: draft.caps.spendMicrousd },
    steps: [...draft.steps.map(step => {
      const jobs = "jobs" in step ? step.jobs : "job" in step ? [step.job] : "agent" in step ? [step] : [];
      const uncappedAgents = [...new Set(jobs.map(j => j.agent).filter(a => !canCapSpend(a)))];
      return { id: step.id, title: step.title, kind: step.kind, ...(uncappedAgents.length && { uncappedAgents }) };
    }), { id: "accept", title: "Accept result", kind: "approval" }],
  };
}

/** What a drafted workflow's card says before it is opened. Unfit words are left out, never the line on who wrote it. */
export function draftedLines(raw: unknown): string[] {
  const card = workflowCardData(raw);
  return card ? [card.reason, ...card.outside] : outsideLines();
}
