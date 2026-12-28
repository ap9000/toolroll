/**
 * A workflow's options: switches (a toggle, or one of a few choices) a person flips without another review, because the
 * review they signed showed each one's name, its type, every value it can take, the fixed line each value adds and the
 * steps that get it. So a value only ever picks one of those lines. It can't name a script, a project, a secret, an
 * approval or where anything goes, and only steps where an AI reads instructions take one.
 *
 * Which value is set is kept apart from that list: it isn't in the drawing's digest, a flip doesn't move the workflow's
 * revision, and a save never changes it (withStoredValues). A run copies the values when it is created, so a later flip
 * reaches only the runs after it.
 */
import type { ContractIssue } from "./contracts/contract.js";
import { FLOW_OPTION_KINDS, type FlowDefinition, type FlowOption, type FlowStage } from "./contracts/flow.js";
import { isRecord } from "./is-record.js";
import { TEXT_LIMITS } from "./text-limits.js";
import { unsafeOnPhone } from "./workflow-secrets.js";

/** Where a run keeps its values among the card's outputs. Keys that start "__" are Toolroll's own (shownOutputs), and no
 * step id or fill-in can name one. */
export const RUN_OPTIONS_KEY = "__options";

/** An option as it was reviewed: everything but the value set now. */
export const optionTerms = ({ value: _value, ...terms }: FlowOption) => terms;
export const sameTerms = (a: FlowOption, b: FlowOption) => JSON.stringify(optionTerms(a)) === JSON.stringify(optionTerms(b));

const issue = (path: string, what: string): ContractIssue => ({ path, kind: "invalid", line: `${path}: ${what}` });

/** Characters nobody sees, which would let two options look the same. Ordinary writing uses some of them (a soft hyphen, the
 * tags in a flag emoji), so only an option's few words are held to this. */
const UNSEEN = /[\u00ad\u2060\u3164\ufeff\u{e0000}-\u{e007f}]/u;
const optionLine = (option: FlowOption, says: string) => `- ${option.label}: ${says}`;
const withLines = (instructions: string, lines: string[]) => lines.length === 0 ? instructions : `${instructions}\n\nOptions set for this run:\n${lines.join("\n")}`;
/** The first step whose instructions wouldn't fit with the lines `pick` says each of its options adds. */
export const tooLongWith = (definition: Pick<FlowDefinition, "stages" | "options">, pick: (option: FlowOption) => string) => definition.stages.find(step => {
  const lines = (definition.options ?? []).flatMap(option => { const says = option.steps.includes(step.id) ? pick(option) : ""; return says ? [optionLine(option, says)] : []; });
  return lines.length > 0 && withLines(step.instructions ?? "", lines).length > TEXT_LIMITS.flowInstructions;
});
const longest = (option: FlowOption) => option.values.reduce((most, one) => one.says.length > most.length ? one.says : most, "");

/** What the schema can't say. `stored`: one saved earlier keeps working under a rule about its words added since. */
export function optionProblems(definition: FlowDefinition, stored: boolean): ContractIssue[] {
  const problems: ContractIssue[] = [], ids = new Set<string>(), labels = new Set<string>();
  definition.options?.forEach((option, index) => {
    const at = `options[${index}]`;
    if (ids.has(option.id)) problems.push(issue(`${at}.id`, `two options are called ${option.id}`));
    if (labels.has(option.label.toLowerCase())) problems.push(issue(`${at}.label`, `two options are called ${option.label}`));
    ids.add(option.id);
    labels.add(option.label.toLowerCase());
    option.steps.forEach((id, n) => {
      const step = definition.stages.find(one => one.id === id);
      if (!step) problems.push(issue(`${at}.steps[${n}]`, `there's no zone called ${id}`));
      else if (!(FLOW_OPTION_KINDS as readonly string[]).includes(step.kind)) problems.push(issue(`${at}.steps[${n}]`, "only a step where an AI follows instructions can have an option"));
    });
    if (new Set(option.steps).size !== option.steps.length) problems.push(issue(`${at}.steps`, "names a step twice"));
    const values = option.values.map(one => one.id);
    if (new Set(values).size !== values.length || new Set(option.values.map(one => one.label.toLowerCase())).size !== values.length) problems.push(issue(`${at}.values`, "each value needs a name of its own"));
    if (option.kind === "toggle" && (values.join() !== "on,off" || option.values.map(one => one.label).join() !== "On,Off")) problems.push(issue(`${at}.values`, "a switch has the values on and off, called On and Off"));
    if (!values.includes(option.value)) problems.push(issue(`${at}.value`, `${option.value} isn't one of its values`));
    if (option.values.every(one => one.says === "")) problems.push(issue(`${at}.values`, "say what at least one value asks for"));
    const words = [option.label, ...option.values.flatMap(one => [one.label, one.says])];
    if (words.some(one => one.includes("{{") || one.includes("}}"))) problems.push(issue(at, "can't use fill-ins"));
    if (!stored && (unsafeOnPhone(words) || words.some(one => UNSEEN.test(one)))) problems.push(issue(at, "can't hold a secret or hidden characters"));
  });
  const full = stored || problems.length > 0 ? undefined : tooLongWith(definition, longest);
  if (full) problems.push(issue("options", `with its options on, the instructions of ${full.title} go over ${TEXT_LIMITS.flowInstructions.toLocaleString("en")} characters. Shorten them, or an option`));
  return problems;
}

/** A redrawn workflow's options when the editor sent none (one from before options, or a list of steps): those it had,
 * for the steps that still take them. */
export function keptOptions(previous: FlowDefinition | null, stages: readonly Pick<FlowStage, "id" | "kind">[]): Pick<FlowDefinition, "options"> {
  const options = (previous?.options ?? []).flatMap(option => {
    const steps = option.steps.filter(id => stages.some(one => one.id === id && (FLOW_OPTION_KINDS as readonly string[]).includes(one.kind)));
    return steps.length === 0 ? [] : [{ ...option, steps }];
  });
  return options.length === 0 ? {} : { options };
}

const parsed = (json: string): Record<string, unknown> | null => {
  try { const raw: unknown = JSON.parse(json); return isRecord(raw) ? raw : null; } catch { return null; }
};
const optionsIn = (raw: Record<string, unknown> | null): FlowOption[] => Array.isArray(raw?.["options"]) ? raw["options"].filter(isRecord) as unknown as FlowOption[] : [];

/** A drawing about to be saved, with each option it doesn't change set as it is now: an editor opened before someone
 * flipped one can't flip it back without a word. */
export function withStoredValues(savedJson: string, nextJson: string): string {
  const next = parsed(nextJson);
  return next === null ? nextJson : JSON.stringify({ ...next, ...storedValues(optionsIn(parsed(savedJson)), optionsIn(next)) });
}
export const storedValues = (before: readonly FlowOption[] = [], options: readonly FlowOption[] = []): { options?: FlowOption[] } => options.length === 0 ? {} : { options: options.map(option => {
  const old = before.find(one => one.id === option.id);
  return old && sameTerms(old, option) ? { ...option, value: old.value } : option;
}) };

export type OptionFlip = { option: string; from: string; to: string };
/** The drawing with one option set to another of its own values. "already" when it is set that way; null when the option,
 * the value, or what the person saw it set to isn't there any more. */
export function flippedJson(savedJson: string, { option: id, from, to }: OptionFlip): { json: string; option: FlowOption } | "already" | null {
  const raw = parsed(savedJson), option = optionsIn(raw).find(one => one.id === id);
  if (!option || !option.values.some(one => one.id === to)) return null;
  if (option.value === to) return "already";
  if (option.value !== from) return null;
  const flipped = { ...option, value: to };
  return { json: JSON.stringify({ ...raw, options: optionsIn(raw).map(one => one === option ? flipped : one) }), option: flipped };
}

/** The values a new run starts with, as its card keeps them. Null for a workflow without options. */
export function runOptions(definitionJson: string): string | null {
  const options = optionsIn(parsed(definitionJson));
  return options.length === 0 ? null : JSON.stringify(Object.fromEntries(options.map(one => [one.id, one.value])));
}

/** A step's instructions with the fixed line of each value its run started with. The lines come from the reviewed list,
 * never from the card: a value that isn't on it, or an option added since the run began, says nothing. */
export function withRunOptions(instructions: string, definition: FlowDefinition, step: string, outputs: Readonly<Record<string, string>>): string {
  const values = parsed(outputs[RUN_OPTIONS_KEY] ?? "");
  const lines = values === null ? [] : (definition.options ?? []).flatMap(option => {
    const says = option.steps.includes(step) ? option.values.find(one => one.id === values[option.id])?.says : undefined;
    return says ? [optionLine(option, says)] : [];
  });
  return withLines(instructions, lines);
}
