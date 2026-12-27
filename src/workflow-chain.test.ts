/** The chain rules the web and the engine read, held to the two tables the Mac and iPhone apps are held to. */
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { consequenceOf, fillInsAt, firstBegins, isFilled, outlineOf, sentenceOf, set, WAYS, type Chain, type ChainDraft, type ChainStep, type ChainWords } from "./workflow-chain.js";
import type { WorkflowEdit } from "./workflow-edit.js";

const read = <T>(name: string) => JSON.parse(readFileSync(new URL(`../test/fixtures/${name}.json`, import.meta.url), "utf8")) as T;
type Edit = { remove?: string; start?: string; set?: [string, string, unknown][]; said: string | null };
const table = read<{ sentences: { step: ChainStep; said: string; name: string | null; gives: string | null }[];
  workflows: { name: string; start: string; stages: ChainStep[]; begins?: ChainWords["begins"]; outline: string[]; notes: Record<string, string[]>; warning: string | null; edits?: Edit[]; fillIns?: Record<string, string[]> }[] }>("workflow-chain");
const words = read<WorkflowEdit>("workflow-edit");

test("where a request can go is the table the engine proves", () => {
  const { kinds } = read<{ kinds: Record<string, { event: string; made: string; usual: boolean; rests: boolean; empty: string | null; way: string | null; when?: object }[]> }>("workflow-ways");
  const proved = Object.fromEntries(Object.entries(kinds).map(([kind, rows]) => [kind, rows.map(({ event: _, made, ...row }) => ({ ...row, made: made !== "none" }))]));
  expect(WAYS).toEqual(proved);
});

test.each(table.sentences)("a block says $said", ({ step, said, name, gives }) => {
  const look = { id: "look", title: "Triage", kind: "report", instructions: "x" };
  const sentence = sentenceOf(words, step, { start: "a", stages: [step, look] });
  expect({ said: sentence.parts.map(one => one.path ? `*${one.text}*` : one.text).join(""), name: sentence.name, gives: sentence.gives }).toEqual({ said, name, gives });
});

const lines = (chain: Chain, indent = ""): string[] => [...chain.label === null ? [] : [indent + chain.label + ":"], ...chain.links.flatMap(link => [
  indent + link.id + link.asides.map(one => ` (${one.label}${one.back ? " back" : ""} to ${one.to})`).join(""), ...link.ways.flatMap(one => lines(one, indent + "  "))]),
...{ open: [indent + "+"], finished: [], closed: [indent + "ends"], joins: [indent + "joins " + ("to" in chain.end && chain.end.to)], back: [indent + "back to " + ("to" in chain.end && chain.end.to)] }[chain.end.is]];

test.each(table.workflows)("$name", ({ start, stages, begins, outline, notes, warning, edits = [], fillIns = {} }) => {
  const said: ChainWords = { ...words, ...begins && { begins } }, draft: ChainDraft = { start, stages }, drawn = outlineOf(said, draft);
  expect([drawn.main, ...drawn.detours, ...drawn.loose].flatMap(one => lines(one))).toEqual(outline);
  expect(Object.fromEntries(drawn.notes)).toEqual(notes);
  expect(drawn.warning).toBe(warning ?? "");
  expect([...drawn.order].sort()).toEqual(stages.map(one => one.id).sort());
  for (const edit of edits) {
    const now = { start: edit.start ?? start, stages: stages.filter(one => one.id !== edit.remove).map(step => (edit.set ?? []).reduce((one, [id, path, to]) => id === one.id ? set(one, path, to) : one, step)) };
    expect(consequenceOf(said, draft, now), JSON.stringify(edit)).toBe(edit.said ?? "");
  }
  for (const [step, there] of Object.entries(fillIns)) expect(fillInsAt(said, step, draft).map(one => one.words), step).toEqual(there);
});

test("what begins it is said first, and a paused start says so", () => {
  const draft = { start: words.start, stages: words.stages }, say = (begins: NonNullable<ChainWords["begins"]>, more: Partial<ChainWords> = {}) => firstBegins({ ...words, begins, ...more }, draft);
  const one = { say: "Every day at 9:00", symbol: "", gives: "Request" };
  expect(say([one, { ...one, say: "Every hour", step: "elsewhere" }])).toEqual(["Every day at 9:00"]);
  expect(say([{ ...one, step: words.start, paused: true }])[0]).toMatch(/9:00.*paused|paused.*9:00/i);
  expect(say([], { starts: "When you start it", startSteps: [] })).toEqual(["When you start it"]);
  expect(["message", "email.body", "title", "next"].map(isFilled)).toEqual([true, true, false, false]);
});
