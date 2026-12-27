/** Two people's edits of one workflow: nothing is lost, dropped or led somewhere new without a word. */
import { readFileSync } from "node:fs";
import fc from "fast-check";
import { expect, test } from "vitest";
import type { BrowserFlowStage as Step } from "../browser-workspace.js";
import { linksOf, outlineOf, set, targetOf } from "../workflow-chain.js";
import { addStep, moveStep, type Words } from "./views/workflow-block-edits.js";
import { mergeDrafts, type Merged } from "./views/workflow-merge.js";
import { withoutStep, type Draft } from "./views/workflow-steps.js";

const words = JSON.parse(readFileSync("test/fixtures/workflow-edit.json", "utf8")) as Words;
const step = (id: string, kind: Step["kind"], next: string | null, more: Partial<Step> = {}): Step => ({ id, title: id, kind, zone: { x: 0, y: 0, w: 260, h: 220, color: "slate" },
  instructions: null, planning: null, approver: null, message: null, close: null, script: null, sort: null, next, onFail: null, ...more });
const flow = (...stages: Step[]): Draft => ({ name: "Returns", owner: "sam", start: stages[0]!.id, stages });
const find = (draft: Draft, id: string) => draft.stages.find(one => one.id === id);
const change = (draft: Draft, id: string, more: Partial<Step>): Draft => ({ ...draft, stages: draft.stages.map(one => one.id === id ? { ...one, ...more } : one) });
const without = (draft: Draft, id: string) => withoutStep(draft, find(draft, id)!);
const merge = (base: Draft, mine: Draft, theirs: Draft) => mergeDrafts(words, base, mine, theirs);
const said = (merged: Merged) => merged.notes.map(one => one.said);
const sort = (...answers: [string, string][]) => ({ question: "?", sureAt: 0.8, notes: [], answers: answers.map(([answer, to]) => ({ answer, means: "", to })) });
const chain = () => flow(step("look", "report", "ask"), step("ask", "approval", "count", { onFail: "look" }), step("count", "notify", "tell"), step("tell", "notify", "done"), step("done", "done", null));

test("setting by setting, each change is kept, and where both changed one mine is kept and named", () => {
  const base = chain();
  const theirs = { ...change(change(base, "tell", { message: "Theirs", title: "Tell" }), "look", { instructions: "Theirs" }), owner: "maya" };
  const mine = { ...change(change(base, "tell", { message: "Mine" }), "ask", { onFail: null }), name: "Refunds" };
  const { draft, both, notes } = merge(base, mine, theirs);
  expect([both, notes]).toEqual([["tell"], []]);
  expect(draft).toMatchObject({ name: "Refunds", owner: "maya" });
  expect(find(draft, "tell")).toMatchObject({ message: "Mine", title: "Tell" });
  expect([find(draft, "look")!.instructions, find(draft, "ask")!.onFail]).toEqual(["Theirs", null]);
  const renamed = merge(base, { ...base, name: "Mine", owner: "lee", start: "ask" }, { ...base, name: "Theirs", owner: "maya", start: "tell" });
  expect([renamed.both.toSorted(), renamed.draft.name, renamed.draft.owner, renamed.draft.start]).toEqual([["the first step", "the name", "the owner"], "Mine", "lee", "ask"]);
});

test("a script and what it is given are one person's, so neither gives a secret to the other's script", () => {
  const base = flow(step("ship", "check", null, { script: "count.sh", runIn: "folder" }));
  const given = change(base, "ship", { secrets: ["SHOP_KEY"], browser: true }), swapped = change(base, "ship", { script: "send.sh", title: "Send" });
  for (const [mine, theirs, script, secrets] of [[given, swapped, "count.sh", ["SHOP_KEY"]], [swapped, given, "send.sh", undefined]] as const) {
    const { draft, both } = merge(base, mine, theirs);
    expect([find(draft, "ship")!.script, find(draft, "ship")!.secrets, find(draft, "ship")!.browser]).toEqual([script, secrets, secrets && true]);
    expect(both).toEqual([find(mine, "ship")!.title]);
  }
  // Only one of them changed it: that change is taken, and nothing is asked.
  const { draft, both } = merge(base, change(base, "ship", { title: "Count" }), given);
  expect([find(draft, "ship"), both]).toEqual([{ ...find(given, "ship"), title: "Count" }, []]);
});

test("a deleted step stays deleted when the other only shifted it, and says why it is back when they changed it", () => {
  const base = chain(), gone = without(base, "count"), shifted = change(base, "count", { zone: { x: 40, y: 40, w: 260, h: 220, color: "slate" } });
  for (const merged of [merge(base, gone, shifted), merge(base, shifted, gone)]) {
    expect([find(merged.draft, "count"), merged.both, merged.notes]).toEqual([undefined, [], []]);
    expect(find(merged.draft, "ask")!.next).toBe("tell");
  }
  const changed = change(base, "count", { message: "Count it" });
  expect(said(merge(base, gone, changed))).toEqual(["You deleted “count”, but they changed it, so it is still here."]);
  const mine = merge(base, changed, gone);
  expect([said(mine), mine.both, find(mine.draft, "count")!.message]).toEqual([["They deleted “count”, but you changed it, so it is still here."], [], "Count it"]);
  // Said until it isn't so any more.
  expect(mine.notes[0]!.holds(mine.draft)).toBe(true);
  expect(mine.notes[0]!.holds(without(mine.draft, "count"))).toBe(false);
});

test("a new way to a step the other deleted is named, with where it leads now", () => {
  const base = flow(step("pick", "choose", null, { options: [{ label: "Repair", to: "end" }, { label: "Refund", to: "extra" }] }), step("extra", "notify", "ask"), step("ask", "approval", null));
  const repair = change(base, "pick", { options: [{ label: "Repair", to: "extra" }, { label: "Refund", to: "extra" }] });
  const theirs = merge(base, change(without(base, "extra"), "pick", { options: base.stages[0]!.options!.map(one => ({ ...one, to: one.to === "extra" ? "ask" : one.to })) }), repair);
  expect(theirs.both).toEqual(["pick"]);
  const back = change(base, "ask", { onFail: "extra" }), gone = without(base, "extra");
  expect(said(merge(base, gone, back))).toEqual(["If sent back, “ask” led to “extra”, which you deleted. It now leads nowhere."]);
  expect(said(merge(base, back, gone))).toEqual(["If sent back, “ask” led to “extra”, which they deleted. It now leads nowhere."]);
  // Where nobody else touched the buttons, the one that led there says so.
  const two = flow(step("pick", "choose", null, { options: [{ label: "Repair", to: "end" }, { label: "Refund", to: "ask" }] }), step("extra", "notify", null), step("ask", "approval", null));
  const merged = merge(two, without(two, "extra"), change(two, "pick", { options: [{ label: "Repair", to: "extra" }, { label: "Refund", to: "ask" }] }));
  expect(said(merged)).toEqual(["“Repair” on “pick” led to “extra”, which you deleted. It now closes the request."]);
  const [note] = merged.notes;
  expect([note!.holds(merged.draft), note!.holds(change(merged.draft, "pick", { options: [{ label: "Repair", to: "ask" }, { label: "Refund", to: "ask" }] }))]).toEqual([true, false]);
});

test("when both moved the same step the order is one person's, and nothing goes round anew", () => {
  const base = flow(step("x", "draft", "a"), step("a", "notify", "r"), step("r", "sort", null, { sort: sort(["Yes", "s"], ["No", "s"]) }), step("s", "notify", null));
  const start = { after: null, link: "next", label: "" };
  const mine = moveStep(base, "x", start, { after: "a", link: "next", label: "" })!, theirs = moveStep(base, "x", start, { after: "r", link: "sort.answers.0.to", label: "" })!;
  const merged = merge(base, mine, theirs);
  expect(["a", "x", "r"].map(id => find(merged.draft, id)!.next)).toEqual(["x", "r", null]);
  expect(find(merged.draft, "r")!.sort!.answers.map(one => one.to)).toEqual(["s", "s"]);
  expect(said(merged)).toEqual(["You both changed the order, and the two don’t go together, so it is yours. Their way on from “x” and “r” isn’t in it."]);
});

test("a step both moved is in one place, also where its own way on stayed the same", () => {
  const base = flow(step("pick", "sort", null, { sort: sort(["Refund", "refund"], ["Swap", "swap"], ["Tell", "tell"]) }),
    step("refund", "notify", "mail"), step("mail", "notify", "done"), step("swap", "notify", "done"), step("tell", "notify", "done"), step("done", "done", null));
  const after = (id: string) => ({ after: id, link: "next", label: "" }), moved = (to: string) => moveStep(base, "mail", after("refund"), after(to))!;
  const merged = merge(base, moved("swap"), moved("tell"));
  expect(["refund", "swap", "tell", "mail"].map(id => find(merged.draft, id)!.next)).toEqual(["done", "mail", "done", "done"]);
  expect(said(merged)).toEqual(["You both changed the order, and the two don’t go together, so it is yours. Their way on from “tell” isn’t in it."]);
  // Each putting a step of their own before the same end is no such thing.
  const before = (id: string, name: string) => addStep(base, { kind: "notify", label: name, about: "" }, name, find(base, id), "next");
  const both = merge(base, before("swap", "mine"), before("tell", "theirs"));
  expect([both.both, both.notes, find(both.draft, "swap")!.next, find(both.draft, "tell")!.next]).toEqual([[], [], "mine", "theirs"]);
});

test("a round that no longer waits for a person is not made without a word", () => {
  const base = flow(step("sort", "sort", null, { sort: sort(["Yes", "s1"], ["No", "s1"]) }), step("s1", "notify", "s2"), step("s2", "notify", "ask"), step("ask", "approval", null, { onFail: "sort" }));
  const mine = { ...change(change(base, "s1", { next: "ask" }), "s2", { next: "sort" }), start: "s2" };
  const theirs = change(change(base, "sort", { sort: sort(["Yes", "s2"], ["No", "s1"]) }), "s1", { next: "s2" });
  const merged = merge(base, mine, theirs);
  expect(find(merged.draft, "sort")!.sort!.answers.map(one => one.to)).toEqual(["s1", "s1"]);
  expect(said(merged)).toEqual(["You both changed the order, and the two don’t go together, so it is yours. Their way on from “sort” isn’t in it."]);
});

// ---- Any two edits ----

const KINDS: Step["kind"][] = ["notify", "draft", "report", "approval", "sort", "choose"];
const workflow = fc.tuple(fc.array(fc.record({ kind: fc.constantFrom(...KINDS), a: fc.nat(9), b: fc.nat(9), back: fc.nat(14) }), { minLength: 3, maxLength: 7 })).map(([rows]) => {
  const id = (n: number) => rows[n] ? "s" + n : null;
  return flow(...rows.map((row, i) => {
    const on = id(i + 1), any = (n: number) => id(n % rows.length)!;
    return step("s" + i, row.kind, ["sort", "choose"].includes(row.kind) ? null : on, {
      ...row.kind === "sort" && { sort: sort(["Yes", on ?? ""], ["No", any(row.a)]) },
      ...row.kind === "choose" && { options: [{ label: "Go", to: on ?? "end" }, { label: "Stop", to: row.b < 5 ? "end" : any(row.b) }] },
      onFail: row.back < rows.length ? id(row.back) : null, ...row.b > 7 && { limit: { minutes: 60, to: any(row.a) } } });
  }));
});
type Move = { does: number; at: number; to: number; way: number };
const edits = fc.array(fc.record({ does: fc.nat(6), at: fc.nat(20), to: fc.nat(20), way: fc.nat(9) }), { minLength: 1, maxLength: 4 });
function edited(from: Draft, moves: Move[], who: string): Draft {
  return moves.reduce((draft, { does, at, to, way }, n) => {
    const one = draft.stages[at % draft.stages.length]!, other = draft.stages[to % draft.stages.length]!, links = linksOf(one), path = links[way % links.length]!;
    const { places, spots } = outlineOf(words, draft);
    switch (does) {
      case 0: return draft.stages.length > 2 ? without(draft, one.id) : draft;
      case 1: return moveStep(draft, one.id, places.get(one.id), spots[to % spots.length]!) ?? draft;
      case 2: return addStep(draft, { kind: "notify", label: `${who} new ${n}`, about: "" }, `${who}-${n}`, one, one.sort || one.options ? undefined : "next");
      case 3: return path === "limit.to" && !one.limit ? draft : change(draft, one.id, set(one, path, other.id));
      case 4: return change(draft, one.id, { message: `${who} says ${n}` });
      case 5: return change(draft, one.id, { zone: { ...one.zone, x: one.zone.x + 1 + n } });
      default: return change(draft, one.id, { title: `${who} calls ${one.id} ${n}` });
    }
  }, from);
}
/** A person takes a request this way, so a round through it isn't one that goes on by itself. */
const byPerson = (kind: Step["kind"], path: string) => ["inbox", "approval", "choose"].includes(kind) && path !== "limit.to";
const reaches = (draft: Draft, from: string, to: string, alone = false): boolean => {
  const seen = new Set<string>(), left = [from];
  for (let id = left.pop(); id !== undefined; id = left.pop()) for (const path of linksOf(find(draft, id)!)) {
    if (alone && byPerson(find(draft, id)!.kind, path)) continue;
    const on = targetOf(find(draft, id)!, path);
    if (on === to) return true;
    if (on && find(draft, on) && !seen.has(on)) { seen.add(on); left.push(on); }
  }
  return false;
};

test("whatever two people do, each way on is one person's or named, nothing goes round anew, and nothing deleted returns unsaid", () => {
  let whole = 0, noted = 0;
  fc.assert(fc.property(workflow, edits, edits, (base, one, two) => {
    const mine = edited(base, one, "mine"), theirs = edited(base, two, "theirs"), merged = merge(base, mine, theirs), { draft } = merged;
    const told = [...merged.both.map(name => `“${name}”`), ...said(merged)].join(" ");
    const named = (id: string) => [base, mine, theirs, draft].flatMap(from => find(from, id) ?? []).some(s => told.includes(`“${s.title}”`));
    whole += +told.includes("so it is yours"); noted += +(merged.notes.length > 0);
    expect(new Set(draft.stages.map(s => s.id)).size).toBe(draft.stages.length);
    expect(find(draft, draft.start)).toBeDefined();
    for (const s of draft.stages) {
      const sides = [mine, theirs].flatMap(from => find(from, s.id) ?? []);
      for (const path of linksOf(s)) {
        const to = targetOf(s, path);
        if (to) expect(find(draft, to), `${s.id} ${path} leads to a step that is gone`).toBeDefined();
        if (!sides.some(from => targetOf(from, path) === to)) expect(named(s.id), `${s.id} ${path} leads somewhere new, unsaid`).toBe(true);
        if (to && !byPerson(s.kind, path) && (to === s.id || reaches(draft, to, s.id, true))) expect([mine, theirs].some(from => find(from, s.id) && find(from, to) && (to === s.id || reaches(from, s.id, to, true)) && reaches(from, to, s.id, true)),
          `${s.id} ${path} goes round anew without a person`).toBe(true);
        if (to && reaches(draft, to, s.id)) expect([mine, theirs].some(from => find(from, s.id) && find(from, to) && (to === s.id || reaches(from, s.id, to)) && reaches(from, to, s.id)), `${s.id} ${path} goes round anew`).toBe(true);
      }
      // A change of either is in it, or named.
      const was = find(base, s.id);
      if (was) for (const from of sides) for (const path of new Set([...linksOf(from), "message", "title"])) {
        const read = (step: Step) => path === "message" || path === "title" ? step[path] : targetOf(step, path);
        if (read(from) !== read(was) && read(s) !== read(from)) expect(named(s.id), `${s.id} ${path} was changed, and that is gone unsaid`).toBe(true);
      }
      // Neither led to it from more places than before, so together they don't either, but for a step that is named.
      const places = (from: Draft) => [...from.start === s.id ? [null] : [], ...from.stages.flatMap(one => linksOf(one).filter(path => targetOf(one, path) === s.id).map(() => one.id))];
      if (was && sides.length === 2 && places(draft).length > places(base).length && [mine, theirs].every(from => places(from).length <= places(base).length))
        expect(told.includes("so it is yours") || told.includes(`now starts at “${s.title}”`) || places(draft).some(id => id && named(id)), `${s.id} is in two places unsaid`).toBe(true);
      if (was && sides.length < 2) expect(told, `${s.id} is back unsaid`).toMatch(new RegExp(`(You|They) deleted “${was.title}”`));
    }
    for (const from of [mine, theirs]) for (const s of from.stages) if (!find(base, s.id)) expect(find(draft, s.id), `${s.id} was added and is gone`).toBeDefined();
    // Alone, a person's edit is taken as it is.
    for (const [a, b, wanted] of [[mine, base, mine], [base, theirs, theirs]] as const) {
      const alone = merge(base, a, b), byId = (all: Draft) => all.stages.toSorted((x, y) => x.id < y.id ? -1 : 1);
      expect([alone.both, alone.notes, alone.draft.start, byId(alone.draft)]).toEqual([[], [], wanted.start, byId(wanted)]);
    }
  }), { numRuns: 3_000, seed: 20261227 });
  expect([whole > 20, noted > 100]).toEqual([true, true]);
});
