import type { BrowserFlowStage as Step, BrowserFlowView } from "../../browser-workspace.js";

type StepKind = BrowserFlowView["kinds"][number];
export type Draft = { name: string; start: string; stages: Step[]; owner: string };

/** Incoming links follow the deleted step's normal exit, or the one place its answers lead. A choice can explicitly end a card.
 * A required answer with no remaining destination must be redirected by its author. */
export function withoutStep(draft: Draft, removed: Step): Draft {
  const ways = new Set((removed.options ?? removed.sort?.answers ?? []).map(row => row.to).filter(to => to && to !== "end" && to !== removed.id));
  const next = removed.next === removed.id ? null : removed.next ?? (ways.size === 1 ? [...ways][0]! : null);
  const redirect = (id: string | null) => id === removed.id ? next : id;
  const relink = <T extends { to: string }>(row: T) => row.to === removed.id ? { ...row, to: next ?? "" } : row;
  const stages = draft.stages.filter(s => s.id !== removed.id).map(s => ({
    ...s, next: redirect(s.next), onFail: redirect(s.onFail),
    ...(s.limit && { limit: { ...s.limit, to: redirect(s.limit.to) } }),
    ...(s.routes && { routes: s.routes.map(relink) }),
    ...(s.options && { options: s.options.map(row => ({ ...row, to: redirect(row.to) ?? "end" })) }),
    ...(s.sort && { sort: { ...s.sort, answers: s.sort.answers.map(relink) } }),
  }));
  return { ...draft, start: redirect(draft.start) ?? stages[0]!.id, stages };
}

/** The step doing another kind of work: that kind's defaults, keeping what the step already said for them. A sort or a
 * choice has no "Then", so its first answer leads there. */
export function withKind(step: Step, { kind, defaults = {} }: StepKind, stages: Step[]): Step {
  const kept = Object.fromEntries(Object.entries(defaults).map(([key, value]) => [key, step[key as keyof Step] ?? value]));
  const next: Step = { ...step, options: undefined, repo: undefined, subagent: undefined, sort: null, ...kept, kind };
  if (kind === "done") return { ...next, next: null, onFail: null, limit: undefined };
  if (kind === "wait") next.limit = undefined;
  else if (step.limit && !["inbox", "approval", "choose"].includes(kind)) next.limit = { ...step.limit, to: null };
  const draft = stages.find(s => s.kind === "draft");
  if (kind === "email" && next.email && !next.email.body && draft) next.email = { ...next.email, body: `{{stage.${draft.id}}}` };
  if (kind !== "sort" && kind !== "choose") return next;
  const lead = <T extends { to: string }>(rows: T[]) => rows.map((row, i) => i === 0 && step.next ? { ...row, to: step.next } : row);
  if (next.sort && !step.sort) next.sort = { ...next.sort, answers: lead(next.sort.answers) };
  if (next.options && !step.options) next.options = lead(next.options);
  return { ...next, next: null };
}

/** Where a step is added when none is picked: after the last one that moves on by itself. */
export const lastStep = (order: Step[]): Step | undefined => [...order].reverse().find(s => !["done", "sort", "choose"].includes(s.kind));

/** Add a step after another, or first. It takes over where that step (or the chosen answer) led, and sits below it on the canvas. */
export function addStep(draft: Draft, kind: StepKind, id: string, after?: Step, branch?: number): Draft {
  const choices = after?.options ?? after?.sort?.answers;
  if (choices && branch === undefined) {
    const open = choices.findIndex(row => !row.to);
    if (open >= 0) branch = open;
  }
  const from = after?.zone ?? { x: 0, y: -360, h: 300 };
  const zone = { x: from.x, y: from.y + from.h + 60, w: 260, h: 300, color: "slate" };
  const under = () => draft.stages.find(({ zone: z }) => z.x < zone.x + zone.w && zone.x < z.x + z.w && z.y < zone.y + zone.h && zone.y < z.y + z.h);
  for (let hit = under(); hit; hit = under()) zone.y = hit.zone.y + hit.zone.h + 60;
  const to = !after ? draft.start : !choices ? after.next : branch === undefined ? null : choices[branch]!.to;
  const added = withKind({ id, title: kind.label, kind: "inbox", zone, instructions: null, planning: null, approver: null, message: null, close: null,
    script: null, sort: null, next: to && to !== "end" ? to : null, onFail: null }, kind, draft.stages);
  if (!after) return { ...draft, start: id, stages: [added, ...draft.stages] };
  const via = <T extends { to: string }>(row: T, i: number) => i === branch ? { ...row, to: id } : row;
  const before: Step = after.sort ? { ...after, sort: { ...after.sort, answers: after.sort.answers.map(via) } }
    : after.options ? { ...after, options: after.options.map(via) } : { ...after, next: id };
  return { ...draft, stages: draft.stages.flatMap(s => s === after ? [before, added] : [s]) };
}

/** Swap adjacent steps only on a single, unambiguous path. Preserve failure routes and drawing positions. */
export function moveStep(draft: Draft, order: Step[], step: Step, offset: -1 | 1): Draft | null {
  const at = order.indexOf(step);
  const other = order[at + offset];
  if (!other || order.some((s, i) => s.sort || s.options || s.routes?.length || s.next !== (order[i + 1]?.id ?? null))
    || other.kind === "done" || step.kind === "done") return null;
  const moved = [...order];
  moved[at] = other;
  moved[at + offset] = step;
  return { ...draft, start: moved[0]!.id, stages: moved.map((s, i) => ({ ...s, next: moved[i + 1]?.id ?? null })) };
}
