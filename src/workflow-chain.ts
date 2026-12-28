/** A workflow read as a chain of blocks: what each says, where each leads and what is wrong with it.
 * The engine's copy and the web's are this one file. It imports only types, so the browser loads it with the editor and
 * nothing else. WAYS is held to test/fixtures/workflow-ways.json, which the engine proves, and what is said here to
 * test/fixtures/workflow-chain.json, which the Mac and iPhone apps are held to as well. */
import type { WorkflowEdit } from "./workflow-edit.js";

/** The kinds of block and the starts, as the engine describes them. */
export type ChainWords = Pick<WorkflowEdit, "kinds" | "begins" | "startSteps" | "starts">;
type ChainKind = ChainWords["kinds"][number];
export type ChainField = ChainKind["fields"][number];
export type ChainStep = { id: string; title: string; kind: string };
export type ChainDraft = { start: string; stages: readonly ChainStep[] };

export const get = (value: unknown, path: string): unknown =>
  path.split(".").reduce<unknown>((at, key) => at !== null && typeof at === "object" ? (at as Record<string, unknown>)[key] : undefined, value) ?? null;
/** The same value with one setting changed. */
export function set<T>(value: T, path: string, to: unknown): T {
  const [key = "", ...rest] = path.split(".");
  const next = rest.length ? set(get(value, key) ?? {}, rest.join("."), to) : to;
  return (Array.isArray(value) ? value.map((one, i) => i === Number(key) ? next : one) : { ...value, [key]: next }) as T;
}
const text = (value: unknown, path: string) => { const now = get(value, path); return typeof now === "string" ? now : ""; };

// ---- Where a request can go -------------------------------------------------------------------------------------

export type Way = { way: string | null; made: boolean; rests: boolean; usual: boolean; empty: string | null; when?: { path: string; is?: unknown[]; not?: unknown[] } };
/** `flags`: m, it leaves words for later steps. r, it waits for a person, a clock or an agent. u, it happens as a matter of course. */
const way = (to: string | null, flags: string, empty: string | null, when?: Way["when"]): Way =>
  ({ way: to, made: flags.includes("m"), rests: flags.includes("r"), usual: flags.includes("u"), empty, ...(when && { when }) });
const sent = [way("next", "mu", "stays"), way("onFail", "m", "stays")];
const late = way("limit.to", "ru", "nothing");
const mate = { path: "subagent", not: [null, ""] }, reply = { path: "wait.for", not: ["time", "hours"] };
export const WAYS: Record<string, Way[]> = {
  inbox: [way("next", "ru", "stays"), late],
  task: [way("next", "mru", "stays"), way("onFail", "mr", "stays"), way("onFail", "r", "stays")],
  report: [way("next", "mru", "stays"), way("onFail", "r", "stays")],
  approval: [way("next", "ru", "closes"), way("next", "u", "closes", mate), way("onFail", "r", "nothing"), way("onFail", "", "nothing", mate), late],
  check: [way("next", "mu", "stays"), way("routes", "mu", null), way("onFail", "mu", "stays")],
  "pull-request": [way("next", "mru", "stays"), way("onFail", "mr", "stays"), way("onFail", "m", "stays")],
  update: sent, draft: sent, request: sent, email: sent, tool: sent,
  notify: [way("next", "u", "stays")],
  sort: [way("sort.answers", "mu", null), way("onFail", "mu", "stays"), way("onFail", "m", "stays")],
  wait: [way("next", "mru", "nothing", reply), way("onFail", "ru", "stays", reply),
    way("next", "ru", "stays", { path: "wait.for", is: ["time"] }), way("next", "u", "stays", { path: "wait.for", is: ["hours"] })],
  subagent: [way("routes", "mu", null), way("next", "mu", "stays", { path: "routes.0", is: [null] }), way("onFail", "", "stays")],
  send: [way("next", "mu", "stays")],
  choose: [way("options", "ru", "closes"), way("onFail", "ru", "answer"), late],
  skill: [way("next", "mru", "stays"), way("onFail", "mr", "stays")],
  done: [way(null, "u", "closes")],
};
const holds = (step: ChainStep, when: Way["when"]) =>
  !when || (when.is?.includes(get(step, when.path)) ?? true) && !when.not?.includes(get(step, when.path));
const visible = (step: ChainStep, field: ChainField) => !field.when || field.when.is.includes(get(step, field.when.path));

const LISTS = ["options", "routes", "sort.answers"];
type Branch = { path: string; answer: string };
const branchesOf = (step: ChainStep): Branch[] => LISTS.flatMap(list => {
  const rows = get(step, list);
  return Array.isArray(rows) ? rows.map((row, i) => ({ path: `${list}.${i}.to`, answer: text(row, "answer") || text(row, "label") })) : [];
});
/** The step a way on names, if it names one. A choice's "end" closes the request, whatever a step may be called. */
export function targetOf(step: ChainStep, path: string): string | null {
  const id = text(step, path);
  return id && (id !== "end" || !path.startsWith("options.")) ? id : null;
}
export const linksOf = (step: ChainStep) => ["next", ...branchesOf(step).map(one => one.path), "onFail", "limit.to"];

const kindOf = (words: ChainWords, step: ChainStep) => words.kinds.find(one => one.kind === step.kind);
const goesOn = (kind: ChainKind | undefined, step: ChainStep) => kind ? kind.fields.some(one => one.path === "next") : branchesOf(step).length === 0;
/** Whether steps of this sort go this way at all, as it is set now, wherever that leads. */
const takes = (words: ChainWords, step: ChainStep, path: string) => WAYS[step.kind]?.some(one => one.way === path && holds(step, one.when))
  ?? (path === "next" ? goesOn(kindOf(words, step), step) : kindOf(words, step)?.fields.some(one => one.path === path && visible(step, one)) ?? true);

type On = { path: string; to: string; made: boolean; rests: boolean; usual: boolean };
function waysOn(words: ChainWords, step: ChainStep): { on: On[]; ends: boolean } {
  // A kind from a newer engine: what its settings say, and the best of what isn't known.
  const ways = WAYS[step.kind] ?? [...goesOn(kindOf(words, step), step) ? [way("next", "mru", "stays")] : [], ...LISTS.map(list => way(list, "mru", "stays")),
    ...takes(words, step, "onFail") ? [way("onFail", "mr", "stays")] : []];
  const on: On[] = [];
  let ends = false;
  for (const one of ways) {
    if (!holds(step, one.when)) continue;
    if (one.way === null) { ends = true; continue; }
    for (const path of LISTS.includes(one.way) ? branchesOf(step).map(b => b.path).filter(b => b.startsWith(one.way + ".")) : [one.way]) {
      const to = targetOf(step, path);
      if (to) on.push({ path, to, made: one.made, rests: one.rests, usual: one.usual });
      // It stays there for good unless a time limit then takes it on. An answer pointed nowhere yet can't be saved, so
      // nothing is made of it.
      else if (one.usual && one.empty !== "nothing" && one.empty !== "answer") ends ||= one.empty !== "stays" || !targetOf(step, "limit.to");
    }
  }
  return { on, ends };
}

type Links = { to: number; way: On }[][];
function reach(from: number[], on: Links, follow: (at: number, way: On) => boolean = () => true): Set<number> {
  const seen = new Set<number>(), left = [...from];
  for (let at = left.pop(); at !== undefined; at = left.pop()) {
    if (seen.has(at)) continue;
    seen.add(at);
    for (const one of on[at]!) if (follow(at, one.way)) left.push(one.to);
  }
  return seen;
}

// ---- What is wrong ----------------------------------------------------------------------------------------------

/** Why a fill-in is left empty, the worst last. `perhaps` is empty at times, and meant to be: it says whichever ran, or
 * what the last time round said. */
const WHY = ["perhaps", "sometimes", "otherwise", "before", "nothing", "gone"] as const;
/** `unreached`: no start and no step gets a request here. `endless`: it never comes to an end from here. `again`: when this
 * doesn't work it leads straight back, with nothing on the way that takes its time. `same`: approved or sent back, it goes
 * to `on`. `empty`: the fill-in `on` is left empty. */
export type Problem = { step: string; what: "unreached" | "endless" | "again" } | { step: string; what: "same"; on: string } | { step: string; what: "empty"; on: string; why: typeof WHY[number] };

/** The settings Toolroll fills in when the step runs. */
const FILLED = ["email.body", "email.subject", "email.to", "instructions", "message", "request.body", "request.headers", "request.url", "skill.inputs", "tool.args"];
export const isFilled = (path: string) => FILLED.includes(path);
const SOURCE = /\{\{\s*(stage\.([a-z0-9-]+)(?:\.(?:items|report|brief|decisions|chosenOption|canvasPage|findings|verdict|approvalDigest|artifact))?)\s*\}\}/g;
const usesOf = (step: ChainStep) => FILLED.flatMap(path => {
  const now = get(step, path);
  return typeof now === "string" ? [now] : now !== null && typeof now === "object" ? Object.entries(now).sort(([a], [b]) => a < b ? -1 : 1).map(([, value]) => String(value)) : [];
}).map(words => [...words.matchAll(SOURCE)].map(([, name, source]) => ({ name: name!, source: source! })));

const beginSteps = (words: ChainWords) => [...words.begins ?? [], ...words.startSteps ?? []].flatMap(one => one.step ? [one.step] : []);
function pathsOf(words: ChainWords, { start, stages }: ChainDraft) {
  const place = new Map(stages.map((step, i) => [step.id, i]).reverse() as [string, number][]);
  const ways = stages.map(step => waysOn(words, step));
  const on: Links = ways.map(one => one.on.flatMap(to => place.has(to.to) ? [{ to: place.get(to.to)!, way: to }] : []));
  const starts = [...new Set([...beginSteps(words), start])].flatMap(id => place.get(id) ?? []);
  return { place, ways, on, starts, reached: reach(starts, on), after: (made: number) => reach(on[made]!.filter(one => one.way.made).map(one => one.to), on) };
}

export function problemsOf(words: ChainWords, draft: ChainDraft): Problem[] {
  const { stages } = draft, { place, ways, on, starts, reached, after } = pathsOf(words, draft), found: Problem[] = [];
  // A way to a step that is gone leads nowhere.
  const ends = new Set(ways.flatMap((one, i) => one.ends || one.on.some(to => to.usual && !place.has(to.to)) ? [i] : []));
  for (let grew = true; grew;) {
    grew = false;
    on.forEach((to, i) => { if (!ends.has(i) && to.some(one => one.way.usual && ends.has(one.to))) { ends.add(i); grew = true; } });
  }
  const misses = (sources: Set<number | undefined>, at: number) => reach(starts, on, (from, one) => !sources.has(from) || !one.made).has(at);
  const empty = (name: string, source: string, all: string[], at: number): typeof WHY[number] | null => {
    const made = place.get(source);
    if (made === undefined) return "gone";
    const block = kindOf(words, stages[made]!)?.block, part = name.slice("stage.".length + source.length + 1);
    if (block && !(block.hands && ["", ...block.hands].includes(part))) return "nothing";
    if (!reached.has(at)) return null;
    if (!reached.has(made) || !after(made).has(at)) return reached.has(made) && reach(on[made]!.map(one => one.to), on).has(at) ? "otherwise" : "before";
    if (!misses(new Set([made]), at)) return null;
    // Something in the text is always there, or what it asks for only ever comes after this step has run once.
    const later = made === at || !reach(starts.filter(one => one !== at), on.map((to, i) => i === at ? [] : to)).has(made);
    return later || !misses(new Set(all.map(id => place.get(id))), at) ? "perhaps" : "sometimes";
  };
  stages.forEach((step, i) => {
    if (!reached.has(i)) found.push({ step: step.id, what: "unreached" });
    if (!ends.has(i)) found.push({ step: step.id, what: "endless" });
    const fails = on[i]!.filter(one => one.way.path === "onFail" && !one.way.rests).map(one => one.to);
    if (reach(fails, on, (_, one) => !one.rests).has(i)) found.push({ step: step.id, what: "again" });
    const next = targetOf(step, "next");
    if (step.kind === "approval" && next && next === targetOf(step, "onFail") && place.has(next)) found.push({ step: step.id, what: "same", on: next });
    const worst = new Map<string, typeof WHY[number]>();
    for (const uses of usesOf(step)) for (const { name, source } of uses) {
      const why = empty(name, source, uses.map(one => one.source), i), known = worst.get(name);
      if (why && (!known || WHY.indexOf(known) < WHY.indexOf(why))) worst.set(name, why);
    }
    for (const [on, why] of worst) found.push({ step: step.id, what: "empty", on, why });
  });
  return found;
}

/** What an edit makes wrong that wasn't. A step put in beside others, or copied from one, shares what was already wrong
 * with those. */
export function newProblems(words: ChainWords, old: Problem[], draft: ChainDraft, { added, beside = [], copyOf }: { added?: string; beside?: (string | null)[]; copyOf?: string } = {}): Problem[] {
  const had = (step: string | null, now: Problem) => old.some(was => was.step === step && was.what === now.what
    && (!("on" in was) || !("on" in now) || was.on === now.on)
    && (was.what !== "empty" || now.what !== "empty" || WHY.indexOf(was.why) >= Math.min(WHY.indexOf(now.why), WHY.indexOf("otherwise"))));
  return problemsOf(words, draft).filter(one => !had(one.step, one)
    && (one.step !== added || (copyOf ? !had(copyOf, one) : !["unreached", "endless", "again"].includes(one.what) || !beside.some(id => had(id, one)))));
}

const listed = (names: string[], last = "and") => names.length > 1 ? names.slice(0, -1).join(", ") + ` ${last} ` + names.at(-1) : names[0] ?? "";
const capped = (lines: string[], rest: (more: number) => string) => lines.length > 3 ? [...lines.slice(0, 2), rest(lines.length - 2)] : lines;
const quoted = (words: ChainWords, step: ChainStep | undefined) => step ? "“" + (isNamed(words, step) ? step.title : nameOf(words, step)) + "”" : "a block";
/** "If it fails", in the words of the setting. */
const whenItFails = (words: ChainWords, step: ChainStep | undefined) => (step && kindOf(words, step)?.fields.find(one => one.path === "onFail")?.label) ?? "If it fails";

/** What an edit makes wrong that wasn't, in plain words. "" when it makes nothing wrong. */
export function consequenceOf(words: ChainWords, was: ChainDraft, now: ChainDraft, about: Parameters<typeof newProblems>[3] = {}): string {
  const added = newProblems(words, problemsOf(words, was), now, about);
  const find = (draft: ChainDraft, id: string) => draft.stages.find(one => one.id === id);
  const names = (ids: string[]) => listed(capped([...new Set(ids.map(id => quoted(words, find(now, id))))], more => more + " more"));
  const lost = added.filter(one => one.what === "unreached").map(one => one.step), round = added.filter(one => one.what === "endless").map(one => one.step);
  const said = [...lost.length ? [`Nothing will lead to ${names(lost)}.`] : [], ...round.length ? [`${names(round)} will go round and never reach an end.`] : []];
  for (const one of added) {
    if (one.what === "again" && !round.includes(one.step)) said.push(`${whenItFails(words, find(now, one.step))}, ${names([one.step])} will go round and come straight back, again and again.`);
    if (one.what === "same") said.push(`${names([one.step])} will go to ${names([one.on])} both when it is approved and when it is sent back.`);
    if (one.what === "empty") said.push(`${names([one.step])} uses ${fillInWords(words, one.on, was) ?? fillInWords(words, one.on, now) ?? "what an earlier block made"}, which will ${["sometimes", "perhaps"].includes(one.why) ? "sometimes " : ""}be missing.`);
  }
  return capped(said, more => more + " more things will need putting right.").join(" ");
}

function problemWords(words: ChainWords, one: Problem, draft: ChainDraft): string {
  const find = (id: string) => draft.stages.find(step => step.id === id);
  switch (one.what) {
    case "unreached": return "Nothing leads here yet.";
    case "endless": return "This goes round and never reaches an end. Choose another step to go on to.";
    case "again": return `${whenItFails(words, find(one.step))}, this goes round and comes straight back, again and again. Put a wait or a person on the way.`;
    case "same": return `This goes to ${quoted(words, find(one.on))} both when it is approved and when it is sent back.`;
    case "empty": {
      const what = fillInWords(words, one.on, draft) ?? "words";
      return one.why === "gone" ? "This takes words from a block that is gone, so they will be missing."
        : one.why === "nothing" ? `This takes words from ${quoted(words, find(one.on.split(".")[1]!))}, which makes none, so they will be missing.`
        : one.why === "before" ? `This uses ${what} before it is made, so it will be missing.`
        : one.why === "otherwise" ? `This uses ${what}, which isn’t made on the way here, so it will be missing.`
        : `This uses ${what}, which isn’t made on every way here, so it can be missing.`;
    }
  }
}

// ---- The chain --------------------------------------------------------------------------------------------------

/** A place a block can go: after a step, on one of its ways. After nothing is the start. */
export type Spot = { after: string | null; link: string; label: string };
export const spotId = (spot: Spot) => (spot.after ?? "") + "/" + spot.link;
/** `open`: something can still be added here. */
type End = { is: "open" | "finished" | "closed" } | { is: "joins" | "back"; to: string };
export type Chain = { id: string; label: string | null; starts: boolean; spot: Spot | null; links: Link[]; end: End };
/** One block. `spot` is right after it: a block that parts into `ways` has none. `asides` are said in words on it. */
export type Link = { id: string; begins: string[]; spot: Spot | null; asides: { path: string; label: string; to: string; back: boolean }[]; ways: Chain[] };
/** `main`, then where steps go when they fail or run late (`detours`), then what nothing leads to or another start does (`loose`). */
export type Outline = { main: Chain; detours: Chain[]; loose: Chain[]; order: string[]; spots: Spot[]; places: Map<string, Spot>; problems: Problem[]; notes: Map<string, string[]>; warning: string };

/** The draft as chains of blocks. Every step is in it exactly once. A way to one already drawn is said where it leaves. */
export function outlineOf(words: ChainWords, draft: ChainDraft): Outline {
  const find = (id: string) => draft.stages.find(one => one.id === id);
  const drawn = new Set<string>(), places = new Map<string, Spot>(), order: string[] = [], spots: Spot[] = [];
  // Where the answers above lead first. Each is drawn under its own answer, not somewhere down another's chain.
  const awaited = new Set<string>();
  const later: { spot: Spot; to: string; label: string }[] = [];
  const beginsAt = (id: string) => {
    const said = (words.begins ?? []).filter(one => one.step === id).map(beginWords);
    return said.length ? said : (words.startSteps ?? []).filter(one => one.step === id).map(one => one.name);
  };
  const chain = (label: string | null, spot: Spot | null, target: string, trail: readonly string[]): Chain => {
    const made: Chain = { id: spot ? spotId(spot) : "loose/" + target, label, starts: false, spot, links: [], end: { is: "open" } };
    if (target === "end" && spot?.link.startsWith("options.")) return { ...made, end: { is: "closed" } };
    const step = find(target);
    if (!step) return made;
    if (awaited.has(target) || drawn.has(target)) return { ...made, end: { is: trail.includes(target) ? "back" : "joins", to: target } };
    drawn.add(target);
    if (spot) places.set(target, spot);
    const on = [...trail, target], after = (link: string, answer?: string | null): Spot => ({ after: target, link, label: "After " + step.title + (answer ? " · " + answer : "") });
    const link: Link = { id: target, begins: target === draft.start ? [] : beginsAt(target), spot: null, asides: [], ways: [] };
    const branches = branchesOf(step), failed = targetOf(step, "onFail"), next = text(step, "next");
    const first = new Set(branches.flatMap(one => targetOf(step, one.path) ?? []).filter(id => !drawn.has(id) && !awaited.has(id)));
    for (const id of first) awaited.add(id);
    for (const { path, answer } of branches) {
      const to = targetOf(step, path);
      if (to && first.has(to)) awaited.delete(to);
      link.ways.push(chain(answer || "No answer yet", after(path, answer), text(step, path), on));
    }
    let rest: Chain | null = null;
    if (takes(words, step, "next")) {
      const asks = step.kind === "approval" && failed && find(failed);
      const said = branches.length ? "Otherwise" : asks ? "Approved" : null, onward = chain(said, after("next", said), next, on);
      if (branches.length) link.ways.push(onward);
      else if (asks && !drawn.has(failed) && !awaited.has(failed)) link.ways = [onward, chain("Sent back", after("onFail", "Sent back"), failed, on)];
      else { link.spot = after("next"); rest = onward; }
    }
    for (const path of ["onFail", "limit.to"]) {
      const to = targetOf(step, path);
      if (!to || !find(to) || !takes(words, step, path) || link.ways.some(one => one.spot?.link === path)) continue;
      const label = path === "limit.to" ? "After " + lengthWords(get(step, "limit.minutes")) : kindOf(words, step)?.fields.find(one => one.path === path && visible(step, one))?.label ?? "If it fails";
      link.asides.push({ path, label, to, back: on.includes(to) });
      later.push({ spot: after(path, label), to, label: step.title + " · " + label });
    }
    return { ...made, links: [link, ...rest?.links ?? []], end: rest?.end ?? { is: "finished" } };
  };
  const detours: Chain[] = [], loose: Chain[] = [];
  const drawDetours = () => { for (let one = later.shift(); one; one = later.shift()) if (!drawn.has(one.to)) detours.push(chain(one.label, one.spot, one.to, [])); };
  const main = chain(null, { after: null, link: "next", label: "First" }, draft.start, []);
  drawDetours();
  const problems = problemsOf(words, draft);
  const left = draft.stages.map(one => one.id).filter(id => !drawn.has(id));
  const ledTo = new Set(left.flatMap(id => waysOn(words, find(id)!).on.map(one => one.to).filter(to => to !== id)));
  for (const id of [...left.filter(one => beginsAt(one).length), ...left.filter(one => !ledTo.has(one)), ...left]) {
    if (drawn.has(id)) continue;
    const names = beginsAt(id), one = chain(names.join("\n") || "Nothing leads here yet", null, id, []);
    one.starts = names.length > 0;
    if (one.starts && one.links[0]) one.links[0].begins = [];
    loose.push(one);
    drawDetours();
  }
  const read = (one: Chain) => {
    if (one.spot) spots.push(one.spot);
    for (const link of one.links) { order.push(link.id); if (link.spot) spots.push(link.spot); link.ways.forEach(read); }
  };
  [main, ...detours, ...loose].forEach(read);

  // A loop is said where it closes, and a chain nothing leads to has a heading that says so.
  const notes = new Map<string, string[]>(), endless = new Set(problems.filter(one => one.what === "endless").map(one => one.step));
  const closes = (id: string) => waysOn(words, find(id)!).on.some(one => endless.has(one.to) && order.indexOf(one.to) <= order.indexOf(id));
  for (const one of problems) {
    if (one.what === "unreached" || one.what === "endless" && !closes(one.step) || one.what === "again" && endless.has(one.step) || one.what === "empty" && one.why === "perhaps") continue;
    notes.set(one.step, [...notes.get(one.step) ?? [], problemWords(words, one, draft)]);
  }
  const lines = [...order.flatMap(id => (notes.get(id) ?? []).map(said => quoted(words, find(id)) + ": " + said)),
    ...loose.flatMap(one => one.starts || !one.links[0] ? [] : [quoted(words, find(one.links[0].id)) + ": Nothing leads here yet."])];
  return { main, detours, loose, order, spots, places, problems, notes, warning: capped(lines, more => more + " more need putting right.").join("\n\n") };
}

// ---- What a block says ------------------------------------------------------------------------------------------

const nameOf = (words: ChainWords, step: ChainStep) => { const kind = kindOf(words, step); return kind?.block?.name ?? kind?.label ?? step.title; };
export const isNamed = (words: ChainWords, step: ChainStep) => { const kind = kindOf(words, step); return !["", kind?.label, kind?.block?.name].includes(step.title); };
const beginWords = (one: NonNullable<ChainWords["begins"]>[number]) => one.say + (one.paused ? " (paused)" : "");
/** What starts it at the first step. Any other start is named where it comes in. */
export function firstBegins(words: ChainWords, draft: ChainDraft): string[] {
  const first = (words.begins ?? []).filter(one => !one.step || one.step === draft.start).map(beginWords);
  return first.length ? first : [words.begins && words.startSteps.length ? "When you start it" : words.starts];
}

/** The parts with a path can be changed. `name` is the step's own, where the sentence doesn't already say it. */
export type Sentence = { parts: { text: string; path?: string }[]; name: string | null; gives: string | null };
const sayOf = (step: ChainStep, block: NonNullable<ChainKind["block"]>) => block.say.find(one => !one.when || one.when.is.includes(get(step, one.when.path))) ?? block.say.at(-1);
const givesOf = (words: ChainWords, step: ChainStep) => { const block = kindOf(words, step)?.block; return block ? sayOf(step, block)?.gives ?? block.gives ?? null : null; };

export function sentenceOf(words: ChainWords, step: ChainStep, draft: ChainDraft): Sentence {
  const block = kindOf(words, step)?.block;
  if (!block) return { parts: [{ text: step.title || kindOf(words, step)?.label || "Step" }], name: null, gives: null };
  const named = isNamed(words, step), done = (parts: Sentence["parts"]): Sentence =>
    ({ parts, gives: givesOf(words, step), name: named && !parts.map(one => one.text).join("").toLowerCase().includes(step.title.toLowerCase()) ? step.title : null });
  const own = block.own && ownWords(words, text(step, block.own), block.own, draft);
  if (own) return done(own);
  const say = sayOf(step, block)?.text ?? block.name, parts: Sentence["parts"] = [];
  for (const [part, path, sign, said = ""] of (named ? block.named ?? say : say).matchAll(/\{([a-zA-Z.]+)(?:([=?])([^}]*))?\}|[^{]+/g))
    parts.push(path ? { text: (sign === "=" ? said : settingWords(words, path, step, draft)) || said || "…", path } : { text: part });
  return done(parts);
}

/** "Check the receipt and note what is missing" reads as "Check" and the rest, which can be changed. */
function ownWords(words: ChainWords, own: string, path: string, draft: ChainDraft): Sentence["parts"] | null {
  const line = own.split(/[\r\n]+/).find(one => one.trim())?.trim();
  if (!line || !/\p{L}/u.test(line.replace(/\{\{[^}]*\}\}/g, ""))) return null;
  const stop = [...line.matchAll(/[.:;!?](?=\s)/g)].find(one => line.slice(0, one.index).split(" ").filter(Boolean).length > 2);
  const sentence = stop ? line.slice(0, stop.index + (stop[0] === "?" ? 1 : 0)) : line.replace(/[.:;]$/, "");
  const said = plainText(words, sentence, draft), opening = /^\p{Lu}\p{Ll}+ (?=\S+ \S)/u.exec(said)?.[0];
  return opening ? [{ text: opening }, { text: said.slice(opening.length), path }] : [{ text: said, path }];
}

function lengthWords(minutes: unknown): string {
  if (typeof minutes !== "number" || minutes <= 0) return "";
  const [size, unit] = minutes % 1440 === 0 ? [1440, "day"] : minutes % 60 === 0 ? [60, "hour"] : [1, "minute"];
  return `${minutes / size} ${unit}${minutes === size ? "" : "s"}`;
}

/** What a setting says now, as it reads in a sentence. "" when nothing is set. */
function settingWords(words: ChainWords, path: string, step: ChainStep, draft: ChainDraft): string {
  if (path === "title") return step.title;
  const fields = (kindOf(words, step)?.fields ?? []).filter(one => one.path === path), field = fields.find(one => visible(step, one)) ?? fields[0];
  const now = get(step, path), said = typeof now === "string" ? now : "";
  // The names of tools and scripts are written for a computer: "create_page" is "create page".
  const spoken = (name: string) => path !== "tool.name" && path !== "script" ? name : name.replace(/([a-z])([A-Z])/g, (_, a: string, b: string) => a + " " + b.toLowerCase()).replace(/[_-]+/g, " ");
  switch (field?.input) {
    case "choice": { const chosen = field.options?.find(one => chosenIs(one, step)); return spoken(chosen?.say ?? chosen?.label ?? said); }
    case "duration": return lengthWords(now);
    case "time": return said.replace(/^0/, "");
    case "step": return draft.stages.find(one => one.id === now)?.title ?? "";
    case "list": {
      const names = (Array.isArray(now) ? now : []).map(row => text(row, "label") || text(row, "answer")).filter(Boolean);
      return names.length > 4 ? listed([...names.slice(0, 3), `${names.length - 3} more`]) : listed(names, "or");
    }
    case "text": case "longText": case "percent": case "toggle": case "limit": case undefined: default: return /^https?:\/\/([^/?#]*)/.exec(said)?.[1] ?? spoken(plainText(words, path === "instructions" ? said.split(/[\r\n]+/).find(Boolean) ?? "" : said, draft));
  }
}
export const chosenIs = (option: { set: Record<string, unknown> }, step: ChainStep) => Object.entries(option.set).every(([path, value]) => (get(step, path) || null) === (value || null));

// ---- Fill-ins ---------------------------------------------------------------------------------------------------

const FILL_IN = /\{\{\s*(card\.(?:title|description|email|source)|note|stage\.[a-z0-9-]+(?:\.(?:items|report|brief|decisions|chosenOption|canvasPage|findings|verdict|approvalDigest|artifact))?)\s*\}\}/g;
type Piece = { raw: string; words: string | null };
/** The text and its fill-ins, in order. Joined again they are the same. Anything else in braces stays text, a fill-in of a
 * step that is gone too, so it can be seen and put right. */
export function piecesOf(words: ChainWords, said: string, draft: ChainDraft): Piece[] {
  const pieces: Piece[] = [];
  let from = 0;
  for (const match of said.matchAll(FILL_IN)) {
    const read = fillInWords(words, match[1]!, draft);
    if (read === null) continue;
    if (from < match.index) pieces.push({ raw: said.slice(from, match.index), words: null });
    pieces.push({ raw: match[0], words: read });
    from = match.index + match[0].length;
  }
  if (from < said.length) pieces.push({ raw: said.slice(from), words: null });
  return pieces;
}

/** What there is to fill in at a step: the request, and what each step before it hands on, the nearest first. */
export function fillInsAt(words: ChainWords, step: string, draft: ChainDraft): { raw: string; words: string }[] {
  const { place, on, after } = pathsOf(words, draft), here = place.get(step), found: string[] = [], seen = new Set([here]);
  const into = (to: number | undefined) => on.flatMap((ways, from) => ways.some(one => one.to === to) ? [from] : []);
  const before = into(here);
  for (let at = before.shift(); at !== undefined; at = before.shift()) {
    if (seen.has(at)) continue;
    seen.add(at);
    before.push(...into(at));
    const { id } = draft.stages[at]!, hands = kindOf(words, draft.stages[at]!)?.block?.hands;
    if (hands && here !== undefined && after(at).has(here)) found.push("stage." + id, ...hands.map(part => `stage.${id}.${part}`));
  }
  return ["card.title", "card.description", "card.email", "note", ...found].flatMap(name => {
    const read = fillInWords(words, name, draft);
    return read === null ? [] : [{ raw: `{{${name}}}`, words: read }];
  });
}

const REQUEST: Record<string, string> = { "card.title": "the request", "card.description": "the request’s details", "card.email": "the address in the request",
  "card.source": "where the request came from", note: "the latest note" };
const NTH = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];
/** Null when it names a step that isn't there, or something that step doesn't hand on. */
function fillInWords(words: ChainWords, name: string, draft: ChainDraft): string | null {
  if (REQUEST[name]) return REQUEST[name];
  const [, id, part] = name.split("."), step = draft.stages.find(one => one.id === id);
  if (!step) return null;
  const block = kindOf(words, step)?.block, named = isNamed(words, step);
  if (block && !(block.hands && (!part || block.hands.includes(part)))) return null;
  // A wait gives the request again. "The request" is what came in.
  const gives = givesOf(words, step)?.toLowerCase() ?? "result", made = gives === "request" ? "result" : gives;
  // "second" for the second of two steps that would read the same, in the order they stand.
  const alike = draft.stages.filter(one => one.kind === step.kind && isNamed(words, one) === named && (!named || one.title === step.title));
  const at = alike.length > 1 ? inOrder(draft).filter(one => alike.includes(one)).indexOf(step) : -1;
  const partLabel: Record<string, string> = {
    items: "findings",
    brief: "brief",
    decisions: "decisions",
    chosenOption: "chosen option",
    canvasPage: "canvas page",
    findings: "findings",
    verdict: "verdict",
    approvalDigest: "approval digest",
    artifact: "artifact",
  };
  return "the " + (at < 0 ? "" : (NTH[at] ?? `no. ${at + 1}`) + " ") + (part && partLabel[part] ? partLabel[part] : (part ? "whole " : "") + made) + (named ? " from " + step.title : "");
}
function inOrder(draft: ChainDraft): ChainStep[] {
  const seen = new Set<ChainStep>();
  const visit = (id: string | null) => {
    const step = draft.stages.find(one => one.id === id);
    if (!step || seen.has(step)) return;
    seen.add(step);
    for (const path of linksOf(step)) visit(targetOf(step, path));
  };
  visit(draft.start);
  for (const step of draft.stages) visit(step.id);
  return [...seen];
}

/** Text with each fill-in said as what it stands for, on one line, cut to what a block has room for. */
export function plainText(words: ChainWords, raw: string, draft: ChainDraft, room = 80): string {
  let said = "", afterFillIn = false, newLine = false;
  const add = (part: string, fillIn = false) => {
    const first = part.trimStart()[0];
    if (!first) { said += part; return; }
    const isWord = (one: string | undefined) => /[\p{L}\p{N}]/u.test(one ?? ""), end = said.trimEnd();
    if (isWord(end.at(-1)) && (newLine || fillIn && afterFillIn)) {
      // Lines and fill-ins that follow one another would run together.
      said = end + (/\p{Lu}/u.test(first) ? "… " : fillIn || afterFillIn ? ", " : " ");
    } else if (newLine || fillIn && /[\p{L}\p{N}:]$/u.test(said) || afterFillIn && isWord(part[0])) said += " ";
    said += part;
    [afterFillIn, newLine] = [fillIn, false];
  };
  for (const piece of piecesOf(words, raw, draft)) {
    if (piece.words !== null) add(piece.words, true);
    // What Toolroll doesn't fill in goes out as it is written, so it reads that way too.
    else piece.raw.replace(SOURCE, "what an earlier step made").replace(/\{\{\s*param\.[^}]*\}\}/g, "a detail").split(/\r\n|\r|\n/).forEach((line, i) => { if (i > 0) newLine = true; add(line); });
  }
  const line = said.split(/\s+/).filter(Boolean).join(" "), letters = Array.from(new Intl.Segmenter("en").segment(line), one => one.segment);
  if (letters.length <= room) return line;
  const cut = letters.slice(0, room).join("");
  return cut.slice(0, cut.includes(" ") ? cut.lastIndexOf(" ") : undefined).replace(/^\p{P}+|\p{P}+$/gu, "") + "…";
}
