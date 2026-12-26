import type { BrowserFlowStage as Step, BrowserFlowTrigger, BrowserFlowView } from "../../browser-workspace.js";
import { linksOf, reachableWithout, unreached } from "../../flow-reach.js";

type StepKind = BrowserFlowView["kinds"][number];
export type Draft = { name: string; start: string; stages: Step[]; owner: string };

/** Incoming links follow the deleted step's normal exit, or the one place its answers lead. A choice can explicitly end a card.
 * A required answer with no remaining destination must be redirected by its author. */
export function withoutStep(draft: Draft, removed: Step): Draft {
  const ways = new Set((removed.options ? linksOf(removed.options) : removed.sort?.answers ?? removed.routes ?? []).map(row => row.to).filter(to => to && to !== removed.id));
  const next = removed.next === removed.id ? null : removed.next ?? (ways.size === 1 ? [...ways][0]! : null);
  const stages = draft.stages.filter(s => s.id !== removed.id).map(s => {
    // A way on that would now lead back to its own step is cleared instead.
    const on = next === s.id ? null : next;
    const redirect = (id: string | null) => id === removed.id ? on : id;
    const relink = <T extends { to: string }>(row: T) => row.to === removed.id ? { ...row, to: on ?? "" } : row;
    return {
      ...s, next: redirect(s.next), onFail: redirect(s.onFail),
      ...(s.limit && { limit: { ...s.limit, to: redirect(s.limit.to) } }),
      ...(s.routes && { routes: s.routes.map(relink) }),
      ...(s.options && { options: s.options.map(row => row.to === "end" ? row : { ...row, to: redirect(row.to) ?? "end" }) }),
      ...(s.sort && { sort: { ...s.sort, answers: s.sort.answers.map(relink) } }),
    };
  });
  return { ...draft, start: (draft.start === removed.id ? next : draft.start) ?? stages[0]!.id, stages };
}

/** The step doing another kind of work: that kind's defaults, keeping what the step already said for them. A sort or a
 * choice has no "Then", so its first answer leads there, and so does each other one that led nowhere yet. */
export function withKind(step: Step, { kind, defaults = {} }: StepKind, stages: Step[]): Step {
  const kept = Object.fromEntries(Object.entries(defaults).map(([key, value]) => [key, step[key as keyof Step] ?? value]));
  const next: Step = { ...step, options: undefined, repo: undefined, subagent: undefined, sort: null, ...kept, kind };
  if (kind === "done") return { ...next, next: null, onFail: null, limit: undefined };
  if (kind === "wait") next.limit = undefined;
  else if (step.limit && !["inbox", "approval", "choose"].includes(kind)) next.limit = { ...step.limit, to: null };
  const draft = stages.find(s => s.kind === "draft");
  if (kind === "email" && next.email && !next.email.body && draft) next.email = { ...next.email, body: `{{stage.${draft.id}}}` };
  if (kind !== "sort" && kind !== "choose") return next;
  const lead = <T extends { to: string }>(rows: T[]) => rows.map((row, i) => step.next && (i === 0 || !row.to) ? { ...row, to: step.next } : row);
  if (next.sort && !step.sort) next.sort = { ...next.sort, answers: lead(next.sort.answers) };
  if (next.options && !step.options) next.options = lead(next.options);
  return { ...next, next: null };
}

/** Where a step is added when none is picked: after the last one a card reaches that moves on by itself. */
export function lastStep(draft: Draft, order: Step[]): Step | undefined {
  const reached = reachableWithout(draft.stages, draft.start, () => false);
  return [...order].reverse().find(s => reached.has(s.id) && !["done", "sort", "choose"].includes(s.kind));
}

/** The steps nothing leads to, in a sentence; empty when every step is reached. */
export function unreachedWords(draft: Draft, triggers: BrowserFlowTrigger[]): string {
  const lost = unreached(draft.stages, [draft.start, ...triggers.filter(t => t.state !== "removed").map(t => t.zoneId)]);
  return lost.length ? `Nothing leads to ${new Intl.ListFormat("en", { type: "disjunction" }).format(lost.map(s => s.title || "Unnamed step"))}.` : "";
}

type Box = { x: number; y: number; w: number; h: number };
const covers = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** Room in the drawing for a step the size of `after`, beside it and towards `to`. Where another step is in the way, that one
 * and every step beyond it move along together, so the drawing keeps its shape and nothing covers anything. */
function makeRoom(stages: Step[], kind: Step["kind"], after: Step | undefined, to: Step | undefined): { zone: Step["zone"]; stages: Step[] } {
  const near = after ?? to;
  if (!near) return { zone: { x: 0, y: 0, w: 260, h: 300, color: "slate" }, stages };
  const other = after && to?.zone;
  const { x, y, w, h } = near.zone;
  const dx = other ? other.x + other.w / 2 - x - w / 2 : 0, dy = other ? other.y + other.h / 2 - y - h / 2 : 0;
  const down = Math.abs(dy) > Math.abs(dx);
  // A first step goes before the one it leads to; a last one, on past the end.
  const back = !after || (down ? dy : dx) < 0;
  const at = down ? "y" : "x", size = down ? "h" : "w";
  const between = !other ? 0 : back ? near.zone[at] - other[at] - other[size] : other[at] - near.zone[at] - near.zone[size];
  // The arrow out of some steps carries words, which need the room.
  const gap = Math.min(80, Math.max([kind, after?.kind].some(one => one === "wait" || one === "sort" || one === "choose") ? 80 : 40, between));
  const zone = { x, y, w, h, color: "slate" };
  zone[at] += (back ? -1 : 1) * (zone[size] + gap);
  if (!stages.some(s => covers(s.zone, zone))) return { zone, stages };
  const beyond = stages.filter(s => s !== near && (back ? s.zone[at] < zone[at] + zone[size] : s.zone[at] + s.zone[size] > zone[at]));
  const by = back ? zone[at] - gap - Math.max(...beyond.map(s => s.zone[at] + s.zone[size])) : zone[at] + zone[size] + gap - Math.min(...beyond.map(s => s.zone[at]));
  return { zone, stages: stages.map(s => beyond.includes(s) ? { ...s, zone: { ...s.zone, [at]: s.zone[at] + by } } : s) };
}

/** Where the box naming what starts cards in a step goes: beside it, above it or below it, wherever it covers no step, no
 * arrow between that step and its neighbours, and no other box; failing all of those, over the top of the drawing. */
export function startSpots(stages: Step[], boxes: { id: string; height: number }[]) {
  const w = 236, gap = 36, placed: (Box & { id: string; side: "Left" | "Top" | "Bottom" })[] = [];
  for (const { id, height: h } of boxes) {
    const at = stages.find(s => s.id === id)?.zone;
    if (!at) continue;
    const x = at.x + (at.w - w) / 2;
    const next = stages.find(s => s.id === id)!.next;
    const between = stages.filter(s => s.id !== id && (s.next === id || s.id === next)).map(({ zone: z }) => {
      const ax = z.x + z.w / 2, bx = at.x + at.w / 2, ay = z.y + z.h / 2, by = at.y + at.h / 2;
      return { x: Math.min(ax, bx), y: Math.min(ay, by), w: Math.abs(ax - bx), h: Math.abs(ay - by) };
    });
    const taken = [...stages.map(s => s.zone), ...between, ...placed];
    placed.push([
      { id, w, h, side: "Left" as const, x: at.x - w - gap, y: at.y + Math.max(0, (at.h - h) / 2) },
      { id, w, h, side: "Top" as const, x, y: at.y - h - gap },
      { id, w, h, side: "Bottom" as const, x, y: at.y + at.h + gap },
    ].find(spot => !taken.some(zone => covers(spot, zone))) ?? { id, w, h, side: "Top", x, y: Math.min(...taken.map(zone => zone.y)) - h - gap });
  }
  return placed;
}

/** Add a step after another, or first. It takes over where that step led, and sits between them on the canvas. After a sort or a
 * choice it goes on the answer given, or else the first with nowhere to go, the first that leads to a step, or the first. */
export function addStep(draft: Draft, kind: StepKind, id: string, after?: Step, branch?: number): Draft {
  const choices = after?.options ?? after?.sort?.answers;
  const closes = (to: string | null | undefined) => !!after?.options && to === "end";
  if (choices && branch === undefined) {
    const at = [choices.findIndex(row => !row.to), choices.findIndex(row => !closes(row.to))].find(i => i >= 0);
    branch = at ?? 0;
  }
  const to = !after ? draft.start : !choices ? after.next : choices[branch!]?.to;
  const { zone, stages } = makeRoom(draft.stages, kind.kind, after, draft.stages.find(s => s.id === to && s !== after));
  const added = withKind({ id, title: kind.label, kind: "inbox", zone, instructions: null, planning: null, approver: null, message: null, close: null,
    script: null, sort: null, next: to && !closes(to) ? to : null, onFail: null }, kind, draft.stages);
  if (!after) return { ...draft, start: id, stages: [added, ...stages] };
  const via = <T extends { to: string }>(row: T, i: number) => i === branch ? { ...row, to: id } : row;
  return { ...draft, stages: stages.flatMap(s => s.id !== after.id ? [s] : [s.sort ? { ...s, sort: { ...s.sort, answers: s.sort.answers.map(via) } }
    : s.options ? { ...s, options: s.options.map(via) } : { ...s, next: id }, added]) };
}

/** The same step again, settings and all, right after the one it was made from and leading where that one led. A sort or a
 * choice keeps its own answers, so nothing leads to its copy until someone points an answer there. */
export function copyStep(draft: Draft, step: Step, id: string): Draft {
  const on = !step.sort && !step.options;
  const { zone, stages } = makeRoom(draft.stages, step.kind, step, draft.stages.find(s => on && s.id === step.next && s !== step));
  const copy: Step = { ...structuredClone(step), id, title: step.title.slice(0, 55).replace(/[\uD800-\uDBFF]$/, "") + " copy", zone: { ...zone, color: step.zone.color } };
  return { ...draft, stages: stages.flatMap(s => s.id !== step.id ? [s] : [on ? { ...s, next: id } : s, copy]) };
}

/** Swap adjacent steps only on a single, unambiguous path. Failure routes stay with their
 * step. The two trade places on the canvas, so the drawing still reads in order. */
export function moveStep(draft: Draft, order: Step[], step: Step, offset: -1 | 1): Draft | null {
  const at = order.indexOf(step);
  const other = order[at + offset];
  if (!other || order.some((s, i) => s.sort || s.options || s.routes?.length || s.next !== (order[i + 1]?.id ?? null))
    || other.kind === "done" || step.kind === "done") return null;
  const moved = [...order];
  moved[at] = other;
  moved[at + offset] = step;
  return { ...draft, start: moved[0]!.id, stages: moved.map((s, i) => {
    const place = s === step ? other.zone : s === other ? step.zone : s.zone;
    return { ...s, zone: { ...place, color: s.zone.color }, next: moved[i + 1]?.id ?? null };
  }) };
}
