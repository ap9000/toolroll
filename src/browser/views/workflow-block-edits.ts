/** Edits to a workflow's steps that know the chain they are in. Loaded with the editor, never with the page. */
import type { BrowserFlowStage as Step } from "../../browser-workspace.js";
import { consequenceOf, get, isNamed, linksOf as waysOf, newProblems, outlineOf, problemsOf, sentenceOf, set, spotId, targetOf, type Spot } from "../../workflow-chain.js";
import type { WorkflowEdit } from "../../workflow-edit.js";
import { makeRoom, withKind, type Draft, type StepKind } from "./workflow-steps.js";

/** Add a step after another, or first. It takes over where that step led, and sits between them on the canvas. `link` is the
 * way of that step it goes on. After a sort or a choice that is, unless given, the first answer with nowhere to go, the
 * first that leads to a step, or the first. `said`: its settings as the engine made them from someone's words. */
export function addStep(draft: Draft, kind: StepKind, id: string, after?: Step, link?: string, said?: Partial<Step>): Draft {
  const choices = after?.options ?? after?.sort?.answers;
  if (after && link === undefined) link = !choices ? "next" : `${after.options ? "options" : "sort.answers"}.${
    [choices.findIndex(row => !row.to), choices.findIndex((_, i) => after.sort || targetOf(after, `options.${i}.to`)), 0].find(i => i >= 0)}.to`;
  const to = after ? targetOf(after, link!) : draft.start;
  const { zone, stages } = makeRoom(draft.stages, kind.kind, after, draft.stages.find(s => s.id === to && s !== after));
  const blank: Step = { id, title: kind.label, kind: "inbox", zone, instructions: null, planning: null, approver: null, message: null, close: null,
    script: null, sort: null, next: to, onFail: null };
  // As the engine tried it (workflow-try.ts placed): each answer goes on, and a button nothing follows closes the request.
  const lead = <T extends { to: string }>(rows: T[], none = "") => rows.map((row, i) => ({ ...row, to: to && (i === 0 || !row.to) ? to : row.to || none }));
  const added: Step = !said ? withKind(blank, kind, draft.stages) : { ...blank, ...said, id, zone, next: said.options || said.sort ? null : to,
    ...said.options && { options: lead(said.options, "end") }, ...said.sort && { sort: { ...said.sort, answers: lead(said.sort.answers) } } };
  if (!after) return { ...draft, start: id, stages: [added, ...stages] };
  return { ...draft, stages: stages.flatMap(s => s.id === after.id ? [set(s, link!, id), added] : [s]) };
}

/** Takes a step out of its place and puts it in at another. What came before and after it meet, and every way back to it
 * still leads to it. Next door, the two trade places on the canvas, so the drawing still reads in order. */
export function moveStep(draft: Draft, id: string, from: Spot | undefined, to: Spot): Draft | null {
  const step = draft.stages.find(s => s.id === id);
  if (!step || to.after === id || from && spotId(from) === spotId(to)) return null;
  const lead = (now: Draft, spot: Spot, next: string | null): Draft => spot.after === null
    ? { ...now, start: next ?? now.stages.find(s => s.id !== now.start)?.id ?? "" }
    : { ...now, stages: now.stages.map(s => s.id !== spot.after ? s : set(s, spot.link, next ?? (spot.link.startsWith("options.") ? "end" : /\.\d+\./.test(spot.link) ? "" : null))) };
  const out = from ? lead(draft, from, step.next === from.after ? null : step.next) : draft;
  const after = out.stages.find(s => s.id === to.after), target = after ? targetOf(after, to.link) : out.start;
  const next = lead(out, to, id);
  const other = draft.stages.find(s => s.id === (to.after && to.after === step.next ? to.after : target === from?.after ? target : null));
  const without = next.stages.filter(s => s.id !== id);
  const room = other ? { zone: other.zone, stages: without.map(s => s.id === other.id ? { ...s, zone: { ...step.zone, color: s.zone.color } } : s) }
    : makeRoom(without, step.kind, without.find(s => s.id === to.after), without.find(s => s.id === target));
  const moved = { ...step, next: target === id ? step.next : target, zone: { ...room.zone, color: step.zone.color } };
  const at = room.stages.findIndex(s => s.id === to.after) + 1;
  return { ...next, stages: [...room.stages.slice(0, at), moved, ...room.stages.slice(at)] };
}

// ---- The chain of blocks: every edit goes only where it makes nothing wrong ----

/** What the engine says of a workflow being edited, with the other workflows that start when a request gets to a step. */
export type Words = WorkflowEdit & { says?: boolean };
export type BlockEditor = ReturnType<typeof blockEditor>;

export function blockEditor(words: Words, draft: Draft) {
  const outline = outlineOf(words, draft), find = (id: string | null) => draft.stages.find(s => s.id === id);
  /** The kinds in the blocks' own words, as the library and a new block's name use them. */
  const kinds: StepKind[] = words.kinds.map(({ kind, label, about, group, needs, defaults, block }) => ({
    kind, label: block?.name ?? label, about: block?.does ?? about, defaults, group: block?.group ?? group ?? "more", ...needs && { needs } }));
  const nameOf = (step: Step) => isNamed(words, step) ? step.title : kinds.find(k => k.kind === step.kind)?.label ?? step.title;
  /** The draft with this block at this place, or nothing where it would cut something off or send a request round for ever. */
  const add = (kind: StepKind, id: string, spot: Spot): Draft | null => {
    const after = find(spot.after);
    if (spot.after !== null && !after) return null;
    let next = addStep(draft, kind, id, after, spot.link);
    // An email starts out as the draft's words, but only where they are always there.
    if (kind.kind === "email" && problemsOf(words, next).some(one => one.step === id && one.what === "empty"))
      next = { ...next, stages: next.stages.map(s => s.id === id ? set(s, "email.body", "") : s) };
    return newProblems(words, outline.problems, next, { added: id, beside: [spot.after, after ? targetOf(after, spot.link) : draft.start] }).length ? null : next;
  };
  /** A block with ways of its own stays where they part. */
  const canMove = (step: Step) => !step.options && !step.sort && !step.routes?.length && !!words.kinds.find(k => k.kind === step.kind)?.fields.some(f => f.path === "next");
  const move = (step: Step, spot: Spot): Draft | null => {
    const moved = canMove(step) ? moveStep(draft, step.id, outline.places.get(step.id), spot) : null;
    return moved && !newProblems(words, outline.problems, moved).length ? moved : null;
  };
  /** The draft with these said steps put in one after the other, or why they can't be. The rules are an added block's own. */
  const placing = (stages: readonly Record<string, unknown>[], at: Spot): { draft: Draft } | { refused: string } => {
    let now = draft, line = outline, spot = at;
    for (const stage of stages as unknown as Step[]) {
      const kind = kinds.find(k => k.kind === stage.kind), after = now.stages.find(s => s.id === spot.after);
      if (!kind) return { refused: "Update Toolroll to use this step." };
      if (now.stages.some(s => s.id === stage.id) || !line.spots.some(one => spotId(one) === spotId(spot))) return { refused: "Its place in the workflow is gone. Say it again." };
      const next = addStep(now, kind, stage.id, after, spot.link, stage), about = { added: stage.id, beside: [spot.after, after ? targetOf(after, spot.link) : now.start] };
      if (newProblems(words, line.problems, next, about).length) return { refused: consequenceOf(words, now, next, about) || "It doesn’t fit here." };
      [now, line] = [next, outlineOf(words, next)];
      spot = line.spots.find(one => one.after === stage.id) ?? { after: stage.id, link: "next", label: "" };
    }
    return { draft: now };
  };
  return {
    words, draft, outline, placing, kinds, nameOf, add, canMove, move, find,
    isNamed: (step: Step) => isNamed(words, step),
    /** What can go at a place, or anywhere. */
    kindsAt: (spot?: Spot) => kinds.filter(kind => spot ? add(kind, "/new", spot) : outline.spots.some(one => add(kind, "/new", one))),
    /** What a step can become. Finish can't take the place of one that others follow. */
    kindsFor: (step: Step) => kinds.filter(kind => kind.kind !== "done" || step.kind === "done"
      || !consequenceOf(words, draft, { ...draft, stages: draft.stages.map(s => s.id === step.id ? withKind(s, kind, draft.stages) : s) })),
    sentence: (step: Step) => sentenceOf(words, step, draft),
    /** Where one picked without a place goes: after the chosen block, or at an end that is still open. */
    placeFor: (kind: StepKind, after: string | null): Spot | undefined => {
      const { spots, main } = outline, end = [...spots].reverse().find(spot => spot.after && !targetOf(find(spot.after)!, spot.link) && main.links.some(link => link.id === spot.after));
      return [...spots.filter(spot => after && spot.after === after), ...end ? [end] : [], ...[...spots].reverse()].find(spot => add(kind, "/new", spot));
    },
    /** Every other place it can go, in the order they are read. */
    placesOf: (step: Step) => outline.spots.filter(spot => move(step, spot)),
    /** The nearest place above or below where it is. */
    nudge: (step: Step, by: -1 | 1): Draft | null => {
      const here = outline.places.get(step.id), at = outline.spots.findIndex(spot => here && spotId(spot) === spotId(here));
      if (at < 0) return null;
      for (const spot of by < 0 ? outline.spots.slice(0, at).reverse() : outline.spots.slice(at + 1)) { const moved = move(step, spot); if (moved) return moved; }
      return null;
    },
    /** What deleting them changes besides taking them away: what goes wrong, where the other ways that led there now go,
     * and who waits for them. The one before in the chain goes on to the one after, which nobody needs told. */
    deleted: (ids: readonly string[], now: Draft): string[] => {
      const wrong = consequenceOf(words, draft, now), said = wrong ? [wrong] : [];
      for (const step of now.stages) {
        const before = find(step.id)!;
        for (const path of waysOf(before)) {
          if (path === "next" || !ids.includes(targetOf(before, path) ?? "")) continue;
          const to = now.stages.find(s => s.id === targetOf(step, path)), row = get(before, path.replace(/\.to$/, ""));
          const label = path === "onFail" ? words.kinds.find(k => k.kind === step.kind)?.fields.find(f => f.path === path)?.label ?? "If it fails"
            : path === "limit.to" ? "When its time is up" : `“${String(get(row, "answer") ?? get(row, "label") ?? "")}”`;
          said.push(`${label} on “${nameOf(step)}” now ${to ? `goes to “${nameOf(to)}”` : path.startsWith("options.") ? "closes the request" : "leads nowhere"}.`);
        }
      }
      for (const one of words.waiting ?? []) if (ids.includes(one.step)) said.push(`The workflow “${one.name}” starts when a request gets here. It won’t start this way any more.`);
      return said;
    },
  };
}
