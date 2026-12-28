/**
 * Say what should happen next, and see it as a block (Mac and iPhone).
 *
 * A person says a step in their own words. Claude answers in a fixed shape, with no tools: one or two ordinary blocks, one
 * question, or why it can't. Claude never acts. Toolroll builds the blocks from the same settings a person has, holds them
 * to Save's own checks, and only then looks at a request, to fill them in and show that. Nothing runs, nothing is saved
 * and nothing leaves this computer but Claude's turns: the person keeps the block or changes it, then saves as ever.
 *
 * Two turns that never meet. The one that writes the block hears the person and the workflow, never a request
 * (src/workflow-ask.ts). Where the block writes with AI, a second one writes what it would for the example, as a real run
 * does. That text is shown and goes nowhere else: not into a block, not into the next turn.
 *
 * Asking starts the turns and reading them is a call of its own: a phone gives up on a call before Claude answers. An
 * answer is kept in memory for a few minutes, for the account that asked and the workflow as it was.
 */
import { shownOutputs } from "./contracts/stage-output.js";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { CommandRunner } from "./claude-print.js";
import { parseContract } from "./contracts/contract.js";
import { hasDisguisedText } from "./decision.js";
import { run } from "./exec.js";
import { recipientsOf } from "./flow-actions.js";
import { claudeDraftRunner, DRAFT_TIMEOUT, draftPrompt } from "./flow-draft.js";
import { draftModel } from "./flow-steps.js";
import { cardEmailOf, durationWords, filledAs, fillFlowText, fillJson, jsonText, type FlowDefinition, type FlowStage } from "./flows.js";
import { isRecord } from "./is-record.js";
import type { VerifiedApprover } from "./principal.js";
import { projectToolsOf } from "./project-tools.js";
import { findSecret, plainLines } from "./secret-shapes.js";
import { budgetHoldWords, claudeMachineBilling, monthOf } from "./spend.js";
import type { FlowCardRow, Store } from "./store.js";
import { claudeTurnRunner } from "./subagents.js";
import { ANSWER_MODEL_SCHEMA, answerSchema, clip, firstTurn, safe, settable, WRITTEN_MAX, type Answer, type Field, type Kind, type Turn } from "./workflow-ask.js";
import { withBlock } from "./workflow-blocks.js";
import { Destinations, get, quote, readObject, type Filled, type Stage } from "./workflow-destinations.js";
import { editSelection, EditProblem, prepareWorkflowEdit } from "./workflow-edit.js";
import { stepKinds, type StepSetup } from "./workflow-kinds.js";
import { unsafeOnPhone } from "./workflow-secrets.js";
import { onMac } from "./workflow-terms.js";

const SAID_MAX = 1_000;
/** How often one step can be changed or answered before it starts over. */
const TURNS_MAX = 8;
const TIMEOUT_MS = 120_000;
const KEPT_MS = 10 * 60_000;
/** Turns at once, over everyone. */
const BUSY_MAX = 4;
/** Only what the example fills in is cut. What Claude writes is always shown whole. */
const FILLED_MAX = 1_000, SHOWN_MAX = 40_000;

const link = z.string().regex(/^(?:next|onFail|limit\.to|(?:options|routes|sort\.answers)\.\d{1,2}\.to)$/);
const asking = z.strictObject({
  workflow: editSelection, said: z.string(),
  /** Where the block goes: after this step, by the setting that leads on from it. Null is the start. */
  after: z.string().nullable(), link,
  /** The answer this changes, or whose question it answers. */
  earlier: z.string().optional(),
});
const reading = z.strictObject({ id: z.string(), stop: z.literal(true).optional() });

/** One setting as it is for the example. `path` is where it is kept, and `saved` how, where the example fills something in. */
type Shown = Filled & { label: string; path?: string; saved?: string };
export type SaidReply = { id: string } & (
  | { state: "working" }
  /** `example` names what the blocks are filled in from. `stage` goes into the drawing as it is. */
  | { state: "blocks"; example: string; blocks: { stage: Record<string, unknown>; shown: Shown[] }[] }
  | { state: "question"; said: string; options: string[] }
  /** `offers`: kinds a person can add with their own words instead. */
  | { state: "cant"; said: string; offers?: string[] });

type Reply = SaidReply extends infer One ? One extends unknown ? Omit<One, "id"> : never : never;
const cant = (said: string, offers?: string[]): Reply => ({ state: "cant", said, ...(offers ? { offers } : {}) });

type Asking = z.infer<typeof asking>;
type Job = { id: string; owner: string; ask: Asking; turns: Turn[]; reply: SaidReply; until: number; stop: AbortController };

/** A pull request can merge, a script is code, a modular skill is picked by name, and the end is always there: a person adds those themselves. */
const LEFT_OUT = new Set(["done", "pull-request", "check", "skill"]);
const unusable = "That didn’t turn into a step that can be saved. Say it another way, or pick a block.";
const gone = "That was a while ago. Say it again.";

function set(value: Stage, path: string, to: unknown): void {
  const keys = path.split("."), last = keys.pop()!;
  const at = keys.reduce<unknown>((one, key) => {
    if (Array.isArray(one)) return one[Number(key)];
    if (!isRecord(one)) return undefined;
    if (!isRecord(one[key]) && !Array.isArray(one[key])) one[key] = {};
    return one[key];
  }, value);
  if (isRecord(at)) at[last] = to;
}

// ------------------------------------------------------------------ one block from Claude's settings

const lines = (text: string) => plainLines(text).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, " ").trim();
const seen = (field: Field, stage: Stage) => !field.when || field.when.is.includes(get(stage, field.when.path));

/** Claude's place at the table for words said about a workflow: whether it may be asked now, and one turn, on Spend. */
export function claudeSeat(store: Store, clock: () => Date) {
  /** Why Claude may not be asked now, or null. */
  function held(repo: string): string | null {
    const over = store.budgetGate(clock())({ project: repo, person: null, subagent: null, agents: [{ provider: "claude", billing: claudeMachineBilling(store.handle) }] });
    return over.over !== null ? `${budgetHoldWords(over, monthOf(clock()).name)}. Raise it on Spend to go on.` : store.agentPolicyRefusal("claude", draftModel(store));
  }

  /** One turn, on Spend whatever becomes of it. One that was stopped or came back broken still cost something: unless
   * Claude says how much, that is unknown there, never nothing. */
  async function turn<T extends { ok: boolean; said?: string; costUsd?: number }>(repo: string, model: string, asked: Promise<T>): Promise<T> {
    let reply: T | null = null;
    try { return reply = await asked; } finally {
      if (!reply || reply.ok || reply.costUsd !== undefined || !/installed|signed in|eval world/.test(reply.said ?? ""))
        store.recordDraftSpend({ repo, model: model === "default" ? null : model, costUsd: reply?.costUsd ?? null }, clock());
    }
  }

  return { held, turn };
}

/** What a person said, fit to ask Claude with. `empty` is what to say when it is nothing. */
export function saidWords(raw: string, empty: string): string {
  const said = lines(raw);
  if (!said) throw new EditProblem("said", empty);
  if (said.length > SAID_MAX) throw new EditProblem("said", `Say it in up to ${SAID_MAX.toLocaleString("en-US")} characters.`);
  if (hasDisguisedText(raw.replace(/\r\n?/g, "\n"))) throw new EditProblem("said", "Remove hidden characters from what you wrote.");
  // The check a chat message passes. Here there is no sending it anyway: Claude has no use for a key.
  const key = findSecret(said);
  if (key) throw new EditProblem("said", key.kind === "password-in-url" ? "This link has a password in it. Take it out first." : "This looks like a key. Take it out first.");
  return said;
}

/** A step with each text that is JSON read, however deep, and made into what `as` says. */
const inJson = (value: unknown, as: (read: unknown) => unknown): unknown => fillJson(value, one => { const read = jsonText(one); return read ? as(inJson(read, as)) : one; });

/** An approval or a choice, named by what it asks. */
const asksIn = (kind: Kind) => kind.kind === "approval" || kind.kind === "choose";

/** A block as Claude set it, or null when it isn't one. */
function built(kind: Kind, block: Answer["blocks"][number], id: string, words: string): Stage | null {
  const stage: Stage = structuredClone(kind.defaults);
  const fields = kind.fields.filter(settable);
  for (const field of fields) if (field.input === "text" || field.input === "longText") set(stage, field.path, field.path === "tool.args" ? "{}" : field.path === "request.body" ? null : "");
  const given = new Map(block.settings.map(one => [one.path, one.value]));
  if (given.size !== block.settings.length || [...given.keys()].some(path => !fields.some(field => field.path === path))) return null;
  for (const field of fields) {
    const value = given.get(field.path);
    if (value === undefined || !seen(field, stage)) continue;
    if (hasDisguisedText(value)) return null;
    switch (field.input) {
      case "text": case "longText": {
        const text = lines(value);
        if (text.length > Math.min(field.max ?? SAID_MAX, WRITTEN_MAX) || field.input === "text" && text.includes("\n")) return null;
        if (text) set(stage, field.path, text);
        break;
      }
      case "choice": {
        const option = field.options?.find(one => one.label === value);
        if (!option) return null;
        for (const [path, to] of Object.entries(option.set)) set(stage, path, to);
        break;
      }
      case "toggle": if (value !== "true" && value !== "false") return null; set(stage, field.path, value === "true"); break;
      case "duration": if (!/^\d{1,6}$/.test(value)) return null; set(stage, field.path, Number(value)); break;
      case "time": set(stage, field.path, value); break;
      case "list": {
        let rows: unknown;
        try { rows = JSON.parse(value); } catch { return null; }
        const items = (field.item ?? []).filter(one => one.input === "text");
        if (!Array.isArray(rows) || rows.length < (field.min ?? 0) || rows.length > (field.max ?? 12) || items.length === 0) return null;
        const read = rows.map(row => isRecord(row) && Object.keys(row).every(key => items.some(one => one.path === key))
          && items.every(one => typeof row[one.path] === "string" && !hasDisguisedText(row[one.path] as string) && (row[one.path] as string).length <= (one.max ?? 200))
          ? { ...row, ...(field.item!.some(one => one.path === "to") ? { to: "" } : {}) } : null);
        if (read.includes(null)) return null;
        set(stage, field.path, read);
        break;
      }
      case "step": case "limit": case "percent": return null;
    }
  }
  // An approval and its buttons are named by what is asked. Any other block's sentence already says it.
  const title = lines(block.title).replace(/\s+/g, " ");
  const asks = asksIn(kind);
  if (asks && hasDisguisedText(title)) return null;
  return { ...stage, id, kind: kind.kind, title: asks && title && title.length <= 60 ? title : kind.block?.name ?? kind.label,
    // The person's own words stay with a block that doesn't run on instructions.
    ...(kind.fields.some(field => field.path === "instructions") ? {} : { instructions: words }) };
}

/** The settings of a step that lead somewhere. */
const waysOf = (stage: Stage): string[] => ["next", "onFail", "limit.to", ...["options", "routes", "sort.answers"].flatMap(list => {
  const rows = get(stage, list);
  return Array.isArray(rows) ? rows.map((_, n) => `${list}.${n}.to`) : [];
})];

/** The drawing with the blocks put in, as the app does when a person keeps them (WorkflowEdit.Draft.add). `goesOn` is
 * whether a kind has a "Then" of its own; a sort or a choice sends its answers on instead. */
function placed(edit: Asking["workflow"]["edit"], after: string | null, way: string, blocks: Stage[], goesOn: (kind: unknown) => boolean) {
  const next = structuredClone(edit), stages = next.stages as Stage[];
  let from = after, by = way;
  for (const block of structuredClone(blocks)) {
    const at = stages.findIndex(one => one["id"] === from), before = stages[at];
    const held = before ? get(before, by) : next.start;
    const to = typeof held === "string" && held !== "" && !(held === "end" && by.startsWith("options.")) ? held : null;
    if (goesOn(block["kind"])) block["next"] = to;
    else for (const [n, one] of waysOf(block).filter(one => /\d/.test(one)).entries()) {
      if (to !== null && (n === 0 || !get(block, one))) set(block, one, to);
      else if (one.startsWith("options.") && !get(block, one)) set(block, one, "end");
    }
    if (before) set(before, by, block["id"]); else next.start = block["id"] as string;
    stages.splice(at + 1, 0, block);
    from = block["id"] as string;
    by = "next";
  }
  return next;
}

// ------------------------------------------------------------------ the example

type Example = { words: string; card: Pick<FlowCardRow, "title" | "description" | "note" | "outputs" | "source"> };
const MADE_UP: Example = { words: "Using a made-up example", card: { title: "The export is slow", note: null, outputs: {}, source: null,
  description: "Exporting the March report takes ten minutes. Can you look into it? sam@example.com" } };
const DESKS = /^(?:info|support|sales|hello|hi|team|help|admin|office|contact|noreply|mail|billing|orders|service|newsletter|notifications?|someone|customer)$/i;

/** The newest request here. On a phone, one it may show. */
function exampleOf(store: Store, flow: number | null, phone: boolean): Example {
  const found = flow === null ? undefined : store.flowCards(flow, true).find(one => one.state !== "cancelled"
    && (!phone || !unsafeOnPhone([one.title, one.description, one.note, one.outputs])));
  if (!found) return MADE_UP;
  // Taken out here, once, so nothing below ever holds a key from a request. This copy is only for showing: what a real
  // run sends comes from the request itself.
  const { title: name, description, note, outputs, source } = fillJson({ title: found.title, description: found.description, note: found.note, outputs: found.outputs, source: found.source }, safe) as Example["card"];
  const card = { ...found, title: name, description, note, outputs, source };
  const from = (card.source?.mail?.from ?? cardEmailOf(card)).split("@")[0]!;
  const who = [DESKS.test(from) ? "" : from, card.createdKind === "person" ? card.createdBy : ""].find(one => /^\p{L}{2,20}$/u.test(one));
  const title = quote(card.title, 60);
  return { card, words: who ? `Using ${who[0]!.toUpperCase()}${who.slice(1)}’s request, ${title}` : `Using the request ${title}` };
}

/** "post_message" is a name for a computer. */
const plainName = (name: string) => name.replace(/[_-]+/g, " ");

/** What the block says for this example, as a run fills it in. `sample`: what a block that writes wrote for it. */
function shownOf(kind: Kind, stage: Stage, sample: string | null, card: Example["card"], places: Destinations): Shown[] {
  const short = { ...card, title: clip(card.title, FILLED_MAX), description: clip(card.description ?? "", FILLED_MAX), note: clip(card.note ?? "", FILLED_MAX),
    outputs: Object.fromEntries(shownOutputs(card.outputs).map(([step, made]) => [step, clip(made, FILLED_MAX)])) };
  const words = (label: string, path: string, value: string, encode?: (value: string) => string): Shown => {
    const { parts, ...filled } = places.filled(value, short, encode ?? filledAs(value)), text = safe(filled.text);
    return { label, path, ...filled, text, ...(parts && text === filled.text ? { parts } : {}), ...(filled.text === value ? {} : { saved: value }) };
  };
  const shown = kind.fields.flatMap((field): Shown[] => {
    const { label, path } = field, value = get(stage, path);
    if (!settable(field) || !seen(field, stage)) return [];
    if (path === "request.url") return [words(label, path, String(value), encodeURIComponent)];
    if (path === "email.to") return [{ ...words(label, path, String(value)), text: recipientsOf(fillFlowText(String(value), card)).join(", ") || "No address in this example" }];
    switch (field.input) {
      case "choice": {
        const chosen = field.options?.find(one => Object.entries(one.set).every(([at, to]) => (get(stage, at) || null) === (to || null)))
          ?? field.options?.find(one => one.set[path] === value);
        // Left as it comes, this one says nothing.
        return chosen && !(path === "planning" && value === kind.defaults["planning"]) ? [{ label, path, text: path === "tool.name" ? plainName(chosen.label) : chosen.label }] : [];
      }
      case "toggle": return [{ label, path, text: value ? "Yes" : "No" }];
      case "duration": return typeof value === "number" && value > 0 ? [{ label, path, text: durationWords(value) }] : [];
      case "time": return typeof value === "string" ? [{ label, path, text: value }] : [];
      case "list": return Array.isArray(value) ? [words(label, path, value.map(row => [row.answer ?? row.label, row.means].filter(Boolean).join(": ")).join("\n"))] : [];
      case "text": case "longText": {
        if (typeof value !== "string" || value === "") return [];
        const read = path === "request.body" || path === "tool.args" ? readObject(value) : null;
        // Inside a list or a group it is shown as it is sent, so what fills it in is written the same way.
        return read ? Object.entries(read).map(([name, one]) => typeof one === "string" ? words(plainName(name), `${path}.${name}`, one)
          : words(plainName(name), `${path}.${name}`, JSON.stringify(one), text => JSON.stringify(text).slice(1, -1))) : path === "tool.name" ? [{ label, path, text: plainName(value) }] : [words(label, path, value)];
      }
      case "step": case "limit": case "percent": return [];
    }
  });
  return [...(asksIn(kind) ? [words("Question", "title", String(stage["title"]))] : []), ...(sample === null ? [] : [{ label: "Written for this example", text: sample }]), ...shown,
    // Who answers buttons can't be set (flowPersonOf), so it is said.
    ...(kind.kind === "choose" ? [{ label: "Who decides", text: "The request's owner, or the workflow's" }] : [])];
}

/** One for the console and one for the phones, each with its own answers. */
export function workflowTries({ store, clock, setup, phone, runner = run }: {
  store: Store; clock: () => Date; setup: () => StepSetup; phone: boolean; runner?: CommandRunner;
}): { say(who: VerifiedApprover, raw: unknown): SaidReply } {
  const jobs = new Map<string, Job>();
  const { held, turn } = claudeSeat(store, clock);
  const claude = claudeTurnRunner(runner, ANSWER_MODEL_SCHEMA), writes = claudeDraftRunner(runner);
  const forget = (job: Job) => { job.stop.abort(); jobs.delete(job.id); };
  /** Save's own checks on the drawing as it is, or with the blocks in it. */
  const check = (who: VerifiedApprover, ask: Asking, edit = ask.workflow.edit) => prepareWorkflowEdit(store, who, { ...ask.workflow, edit }, clock(), phone);
  const flowOf = (id: string) => /^\d/.test(id) ? Number(id.split("-")[0]) : null;

  function kindsOf(repo: string): Kind[] {
    return stepKinds(store, repo, { projects: [repo], owners: store.listApprovers().filter(one => store.accountCanAccess(one.name, repo)).map(({ name }) => ({ value: name, label: name })), phone, setup: setup() })
      .filter(kind => !LEFT_OUT.has(kind.kind)).map(withBlock);
  }

  /** Every step a request can have been through when it gets here. */
  function before(stages: Stage[], after: string | null): Stage[] {
    const ids = new Set<unknown>(after === null ? [] : [after]);
    for (let size = -1; size !== ids.size;) {
      size = ids.size;
      for (const one of stages) if (waysOf(one).some(way => ids.has(get(one, way)))) ids.add(one["id"]);
    }
    return stages.filter(one => ids.has(one["id"]));
  }

  type Made = { kind: Kind; stage: Stage };
  /** The blocks Claude answered with, held to every rule, or the answer that says why there are none. */
  function read(who: VerifiedApprover, ask: Asking, turns: Turn[], kinds: Kind[], ids: string[], repo: string, value: unknown): Reply | { made: Made[]; places: Destinations; trial: Asking["workflow"]["edit"] } {
    const parsed = parseContract(answerSchema, value);
    if (!parsed.ok) return cant(unusable);
    const { answer, blocks, question, options, app, why } = parsed.value, said = turns.flatMap(one => "said" in one ? [one.said] : []);
    const line = (text: string, most: number) => { const one = safe(lines(text).replace(/\s+/g, " ")); return one && one.length <= most && !hasDisguisedText(one) ? one : null; };
    if (answer === "question") {
      const asked = line(question, 300);
      if (asked === null) return cant(unusable);
      turns.push({ asked });
      return { state: "question", said: asked, options: [...new Set(options.flatMap(one => line(one, 60) ?? []))].slice(0, 4) };
    }
    if (answer === "app") return cant(`${line(app, 40) ?? "The app this needs"} isn’t connected to this project. Connect it in Settings, then send this again.`);
    if (answer === "cant") return cant(line(why, 300) ?? "No block can do that yet.", ["report", "task"].filter(kind => kinds.some(one => one.kind === kind)));
    if (blocks.length < 1 || blocks.length > 2) return cant(unusable);
    const places = new Destinations(said, ask.workflow.edit.stages as Stage[]), made: Made[] = [];
    for (const [n, block] of blocks.entries()) {
      const kind = kinds.find(one => one.kind === block.kind), one = kind && built(kind, block, ids[n]!, said.join("\n"));
      if (!kind || !one) return cant(unusable);
      if (kind.needs) return cant(kind.needs);
      // What is shown is what is kept, so nothing in it may be something that is never shown.
      // Read as it is sent, too: an escape in JSON can hide a key.
      if ([one, inJson(one, read => read), inJson(one, read => JSON.stringify(read))].some(all => JSON.stringify(fillJson(all, safe)) !== JSON.stringify(all))) return cant("This step has something in it that looks like a key or a password. Say it without, then add it under Details.");
      const checked = places.check(one);
      if ("refused" in checked) return cant(checked.refused);
      if (kind.kind === "tool") {
        const tool = projectToolsOf(store, repo).find(t => t.name === get(one, "tool.server"));
        if (!tool?.lastTest?.ok || !tool.lastTest.tools.includes(String(get(one, "tool.name")))) return cant(`Check ${tool?.name ?? "the app"} in Settings first, so Toolroll knows what it can do.`);
      }
      made.push({ kind, stage: checked.stage });
    }
    const trial = placed(ask.workflow.edit, ask.after, ask.link, made.map(one => one.stage), kind => kinds.find(one => one.kind === kind)?.fields.some(field => field.path === "next") ?? false);
    try { check(who, ask, trial); }
    catch (error) {
      if (error instanceof EditProblem && error.path === "revision") return cant(error.message);
      return cant(error instanceof Error && error.message === onMac ? "This step can only be made on your Mac." : unusable);
    }
    turns.push({ made: blocks });
    return { made, places, trial };
  }

  /** The blocks filled in from an example. Whatever is in it ends here, in what is shown. */
  async function filledIn(job: Job, repo: string, { made, places, trial }: { made: Made[]; places: Destinations; trial: Asking["workflow"]["edit"] }): Promise<Reply> {
    const { ask, stop } = job, example = exampleOf(store, flowOf(ask.workflow.id), phone), stages = trial.stages as Stage[];
    // Only what a run has by then, and what isn't there for this example is named, not made up.
    const outputs = Object.fromEntries(before(stages, String(made[0]!.stage["id"])).filter(one => one["id"] !== made[0]!.stage["id"])
      .map(one => [String(one["id"]), example.card.outputs[String(one["id"])] ?? `[what “${String(one["title"])}” made]`]));
    const card = { ...example.card, outputs }, samples = new Map<Stage, string>();
    for (const { kind, stage } of made) {
      if (kind.kind === "draft") {
        const model = draftModel(store), written = held(repo) !== null ? null : await turn(repo, model, writes({ model, timeoutMs: DRAFT_TIMEOUT, signal: stop.signal,
          prompt: draftPrompt(stage as unknown as FlowStage, { ...card, description: card.description ?? null, source: card.source ?? null }, trial as unknown as FlowDefinition) }));
        const text = written?.ok ? clip(safe(lines(written.text)), WRITTEN_MAX) : "", kept = text !== "" && !(phone && unsafeOnPhone(text));
        samples.set(stage, kept ? text : "Claude didn’t write this one. The block is still ready to keep.");
        outputs[String(stage["id"])] = kept ? text : `[what “${String(stage["title"])}” made]`;
      } else outputs[String(stage["id"])] = `[what “${String(stage["title"])}” made]`;
    }
    const reply: Reply = { state: "blocks", example: example.words, blocks: made.map(({ kind, stage }) => ({ stage, shown: shownOf(kind, stage, samples.get(stage) ?? null, card, places) })) };
    if (JSON.stringify(reply).length > SHOWN_MAX) return cant(unusable);
    return phone && unsafeOnPhone(reply) ? cant("This step can only be made on your Mac.") : reply;
  }

  async function answer(job: Job, who: VerifiedApprover, repo: string): Promise<Reply> {
    const { ask, turns } = job, kinds = kindsOf(repo), stages = ask.workflow.edit.stages as Stage[], used = new Set(stages.map(one => one["id"]));
    const ids = [0, 1].map(() => { for (;;) { const id = "step-" + randomBytes(4).toString("hex"); if (!used.has(id)) return id; } });
    const model = draftModel(store), apps = projectToolsOf(store, repo).map(tool => ({ name: tool.name, does: tool.lastTest?.ok ? tool.lastTest.tools.filter(name => /^[\w./-]{1,64}$/.test(name)) : [] }));
    const prompt = firstTurn({ turns, workflow: ask.workflow.edit.name, ids, before: before(stages, ask.after), kinds, apps });
    const said = await turn(repo, model, claude({ model, prompt, timeoutMs: TIMEOUT_MS, signal: job.stop.signal }));
    if (!said.ok) return cant(/installed|signed in|usage limit/.test(said.said) ? said.said + " Your words are still here." : "Claude didn’t answer. Try again.");
    const blocks = read(who, ask, turns, kinds, ids, repo, said.value);
    return "made" in blocks ? filledIn(job, repo, blocks) : blocks;
  }

  function start(who: VerifiedApprover, ask: Asking): SaidReply {
    const said = saidWords(ask.said, "Say what should happen next.");
    const earlier = ask.earlier === undefined ? null : jobs.get(ask.earlier);
    if (earlier !== null && (!earlier || earlier.owner !== who.name || earlier.reply.state === "working" || earlier.ask.workflow.id !== ask.workflow.id || earlier.ask.workflow.project !== ask.workflow.project))
      throw new EditProblem("earlier", gone);
    const turns: Turn[] = [...(earlier?.turns ?? []), { said }];
    if (turns.filter(turn => "said" in turn).length > TURNS_MAX) throw new EditProblem("earlier", "Let’s start this step again. Say all of it at once.");
    let repo: string;
    try { ({ repo } = check(who, ask)); }
    catch (error) {
      if (error instanceof EditProblem && error.path !== "revision") throw new EditProblem(error.path, "Put this right first. " + error.message, error.step);
      throw error;
    }
    const at = (ask.workflow.edit.stages as Stage[]).find(one => one["id"] === ask.after);
    if (at ? ask.link !== "next" && !waysOf(at).includes(ask.link) : ask.after !== null) throw new EditProblem("after", gone);
    const refused = held(repo);
    if (refused !== null) throw new EditProblem("said", refused);
    for (const job of [...jobs.values()]) if (job.owner === who.name && job.id !== ask.earlier) forget(job);
    if ([...jobs.values()].filter(job => job.reply.state === "working").length >= BUSY_MAX) throw new EditProblem("said", "Claude is busy with other steps. Try again in a minute.");
    const id = randomBytes(16).toString("hex");
    const job: Job = { id, owner: who.name, ask, turns, reply: { id, state: "working" }, until: clock().getTime() + TIMEOUT_MS + 2 * DRAFT_TIMEOUT + KEPT_MS, stop: new AbortController() };
    jobs.set(id, job);
    void answer(job, who, repo).catch(() => cant("Claude didn’t answer. Try again.")).then(reply => { job.reply = { ...reply, id }; job.until = clock().getTime() + KEPT_MS; });
    return job.reply;
  }

  return { say(who, raw) {
    for (const job of [...jobs.values()]) if (clock().getTime() > job.until) forget(job);
    const wanted = reading.safeParse(raw);
    if (!wanted.success) return start(who, asking.parse(raw));
    const job = jobs.get(wanted.data.id);
    if (!job || job.owner !== who.name) throw new EditProblem("earlier", gone);
    if (wanted.data.stop) { forget(job); return { id: job.id, state: "cant", said: "Stopped." }; }
    // An answer is for the workflow as it was, and for someone who may still save it.
    if (job.reply.state !== "working") check(who, job.ask);
    return job.reply;
  } };
}
