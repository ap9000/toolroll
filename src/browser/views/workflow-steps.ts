import type { BrowserFlowStage as Step } from "../../browser-workspace.js";

export type Draft = { name: string; start: string; stages: Step[]; owner: string };

/** Incoming links follow the deleted step's normal exit. A choice can explicitly end a card.
 * A required answer with no remaining destination must be redirected by its author. */
export function withoutStep(draft: Draft, removed: Step): Draft {
  const next = removed.next === removed.id ? null : removed.next;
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

export function insertStep(draft: Draft, after: Step, added: Step, branch?: number): Draft {
  const stages = [...draft.stages];
  const at = stages.indexOf(after);
  const choices = after.options ?? after.sort?.answers;
  if (choices && branch !== undefined) {
    const destination = choices[branch]!.to;
    added = { ...added, next: destination === "end" ? null : destination };
    const via = <T extends { to: string }>(row: T, i: number) => i === branch ? { ...row, to: added.id } : row;
    stages[at] = after.sort ? { ...after, sort: { ...after.sort, answers: after.sort.answers.map(via) } }
      : { ...after, options: after.options!.map(via) };
  } else {
    added = { ...added, next: after.next };
    stages[at] = { ...after, next: added.id };
  }
  stages.splice(at + 1, 0, added);
  return { ...draft, stages };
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
