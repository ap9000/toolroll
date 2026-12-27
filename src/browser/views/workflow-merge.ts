/** Two people's edits of one workflow, put together. Loaded with the editor, never with the page. */
import type { BrowserFlowStage as Step } from "../../browser-workspace.js";
import { linksOf, set, targetOf, type ChainWords } from "../../workflow-chain.js";
import type { Draft } from "./workflow-steps.js";

type Saved = Omit<Draft, "stages"> & { stages: readonly Step[] };
/** Something neither of them asked for, to be seen before it is saved. `holds`: whether it is still so. */
export type MergeNote = { said: string; holds: (draft: Draft) => boolean };
export type Merged = { draft: Draft; both: string[]; notes: MergeNote[] };

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** The settings that lead somewhere. Each is one person's, whole, so no link is made up of two. */
const LEADS = ["next", "onFail", "limit", "options", "routes", "sort"] as const;
/** A script and what it is given. They are one person's too, so nobody's secret goes to a script they didn't see. */
const GIVEN = ["script", "secrets", "browser", "runIn"] as const;
const given = (step: Step) => GIVEN.map(key => step[key] ?? null);
const leadsTo = (step: Step, key: string) => linksOf(step).filter(path => path === key || path.startsWith(key + ".")).map(path => targetOf(step, path));
const nowhere = (path: string) => path.startsWith("options.") ? "end" : /\.\d+\./.test(path) ? "" : null;
/** What a step does, without its place in the drawing or where it leads. */
const does = (step: Step) => { const { zone: _, next: _next, onFail: _fail, ...rest } = linksOf(step).reduce((one, path) => targetOf(one, path) ? set(one, path, null) : one, step); return rest; };
const quoted = (step: Step | undefined) => step?.title ? `“${step.title}”` : "a step";

/** A person takes a request this way. A time limit, a teammate that decides or an agent needs none. */
const byPerson = (step: Step, path: string) => path !== "limit.to" && (["inbox", "choose", "skill"].includes(step.kind) || step.kind === "approval" && !step.subagent);

type Rounds = { from: string; to: string; within: (from: string, to: string) => boolean }[];
/** The ways that are part of a round, as "from to". A way to itself is one too. `alone`: only rounds that go on without a person. */
function rounds(draft: Saved, alone: boolean): Rounds {
  const on = new Map(draft.stages.map(step => [step.id, [...new Set(linksOf(step).flatMap(path => alone && byPerson(step, path) ? [] : targetOf(step, path) ?? []))]]));
  const reach = new Map([...on.keys()].map(id => {
    const found = new Set<string>(), left = [...on.get(id)!];
    for (let to = left.pop(); to !== undefined; to = left.pop()) if (!found.has(to) && on.has(to)) { found.add(to); left.push(...on.get(to)!); }
    return [id, found] as const;
  }));
  const within = (from: string, to: string) => !!reach.get(from)?.has(to) && !!reach.get(to)?.has(from);
  return [...on].flatMap(([from, tos]) => tos.filter(to => within(from, to)).map(to => ({ from, to, within })));
}
/** Whether something goes round here that goes round in neither, or does so without a person where it waited for one. */
const goesRoundAnew = (now: Saved, ...before: Saved[]): boolean => [false, true].some(alone => {
  const known = before.map(draft => rounds(draft, alone)[0]?.within);
  return rounds(now, alone).some(({ from, to }) => !known.some(within => within?.(from, to)));
});

/** Both took the same step out of the same place, and put it in at different ones: together it would be in both. */
function movedByBoth(base: Saved, mine: Saved, theirs: Saved): boolean {
  const into = (draft: Saved, id: string) => [...draft.start === id ? ["start"] : [], ...draft.stages.flatMap(s => linksOf(s).filter(path => targetOf(s, path) === id).map(path => s.id + "/" + path))];
  return base.stages.some(({ id }) => {
    const [was, my, their] = [into(base, id), into(mine, id), into(theirs, id)];
    return was.some(one => !my.includes(one) && !their.includes(one)) && [[my, their], [their, my]].every(([a, b]) => a!.some(one => !was.includes(one) && !b!.includes(one)));
  });
}

/** My changes since `base`, made to `theirs`. Setting by setting: what only one of us changed is that one's, and where we
 * both did, mine is kept and the step is named. Where the two orders don't go together, mine is kept whole. */
export function mergeDrafts(words: Pick<ChainWords, "kinds">, base: Saved, mine: Saved, theirs: Saved): Merged {
  const joined = joinDrafts(words, base, mine, theirs, false);
  return movedByBoth(base, mine, theirs) || goesRoundAnew(joined.draft, mine, theirs) ? joinDrafts(words, base, mine, theirs, true) : joined;
}

function joinDrafts(words: Pick<ChainWords, "kinds">, base: Saved, mine: Saved, theirs: Saved, whole: boolean): Merged {
  const both = new Set<string>(), notes: MergeNote[] = [], order = new Set<string>();
  const pick = <T,>(was: T, my: T, their: T, name: string): T => {
    if (same(my, was) || same(my, their)) return their;
    if (!same(their, was)) both.add(name);
    return my;
  };
  const in_ = (draft: Saved, id: string) => draft.stages.find(s => s.id === id);
  const kept = (step: Step, said: string) => { notes.push({ said, holds: now => now.stages.some(s => s.id === step.id) }); return [step]; };
  const ids = [...new Set((whole ? [...mine.stages, ...theirs.stages] : [...theirs.stages, ...mine.stages]).map(s => s.id))];
  const stages = ids.flatMap((id): Step[] => {
    const was = in_(base, id), my = in_(mine, id), their = in_(theirs, id);
    if (!my) return !was ? [their!] : same(does(their!), does(was)) ? [] : kept(their!, `You deleted ${quoted(was)}, but they changed it, so it is still here.`);
    if (!their) {
      if (!was) return [my];
      if (!same(does(my), does(was))) return kept(my, `They deleted ${quoted(was)}, but you changed it, so it is still here.`);
      return whole ? kept(my, `They deleted ${quoted(was)}. It is still here, because the order is yours.`) : [];
    }
    // Where a step sits in the drawing isn't worth naming.
    const zone = was && same(my.zone, was.zone) ? their.zone : my.zone;
    if (!was || my.kind !== their.kind) return [{ ...(whole && !same(my, their) ? (both.add(my.title), my) : pick(was && { ...was, zone }, { ...my, zone }, { ...their, zone }, my.title)!), zone }];
    const keys = [...new Set([...Object.keys(their), ...Object.keys(my)])] as (keyof Step)[];
    const apart = !same(given(my), given(their)) && !same(given(my), given(was)) && !same(given(their), given(was));
    if (apart) both.add(my.title);
    return [Object.fromEntries(keys.map(key => {
      if (key === "zone") return [key, zone];
      if (apart && (GIVEN as readonly string[]).includes(key)) return [key, my[key]];
      if (whole && (LEADS as readonly string[]).includes(key) && !same(leadsTo(my, key), leadsTo(their, key))) {
        if (!same(leadsTo(their, key), leadsTo(was, key))) order.add(quoted(my));
        return [key, my[key]];
      }
      return [key, pick(was[key], my[key], their[key], my.title)];
    })) as Step];
  });
  if (whole) {
    if (theirs.start !== base.start && theirs.start !== mine.start) order.add("where it starts");
    const names = [...order];
    notes.push({ holds: () => true, said: `You both changed the order, and the two don’t go together, so it is yours.${names.length ? ` Their way on from ${new Intl.ListFormat("en").format(names)} isn’t in it.` : ""}` });
  }

  // One of us led on to a step that the other deleted.
  const has = (id: string | null) => !!id && stages.some(s => s.id === id);
  const lost = (id: string) => `${quoted(in_(base, id) ?? in_(mine, id) ?? in_(theirs, id))}, which ${in_(mine, id) ? "they" : "you"} deleted`;
  const goes = (to: string | null, path: string) => to ? `goes to ${quoted(stages.find(s => s.id === to))}` : path.startsWith("options.") ? "closes the request" : "leads nowhere";
  const mended = stages.map(step => linksOf(step).reduce((now, path) => {
    const gone = targetOf(now, path);
    if (!gone || has(gone)) return now;
    const row = path.replace(/\.to$/, ""), named = (one: Step) => /\.\d+\./.test(path) ? answerOf(one, row) : "";
    const other = [mine, theirs].flatMap(draft => in_(draft, step.id) ?? []).filter(one => named(one) === named(step)).map(one => targetOf(one, path)).find(to => to && to !== step.id && has(to)) ?? null;
    const label = path === "next" ? "" : path === "limit.to" ? "When its time is up, " : path === "onFail" ? (words.kinds.find(k => k.kind === step.kind)?.fields.find(f => f.path === path)?.label ?? "If it fails") + ", " : `“${named(step)}” on `;
    notes.push({ said: `${label}${quoted(step)} led to ${lost(gone)}. It now ${goes(other, path)}.`,
      holds: draft => { const one = in_(draft, step.id); return !!one && targetOf(one, path) === other; } });
    return set(now, path, other ?? nowhere(path));
  }, step));
  const name = pick(base.name, mine.name, theirs.name, "the name"), owner = pick(base.owner, mine.owner, theirs.owner, "the owner");
  const wanted = whole ? mine.start : pick(base.start, mine.start, theirs.start, "the first step"), start = [wanted, mine.start, theirs.start, stages[0]!.id].find(has)!;
  if (start !== wanted) notes.push({ said: `It started at ${lost(wanted)}. It now starts at ${quoted(stages.find(s => s.id === start))}.`, holds: draft => draft.start === start });
  return { both: [...both], notes, draft: { name, owner, start, stages: mended } };
}

const answerOf = (step: Step, row: string) => {
  const [list, at] = [row.replace(/\.\d+$/, ""), Number(/\d+$/.exec(row)![0])];
  return list === "options" ? step.options?.[at]?.label ?? "" : (list === "routes" ? step.routes : step.sort?.answers)?.[at]?.answer ?? "";
};
