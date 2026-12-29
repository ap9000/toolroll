/**
 * The tools a subagent may use (v94), and its rule for each of their actions.
 *
 * A subagent never calls a tool itself. On its turn it may ask for one call
 * ("use_tool": which action, with what input, and why), and Toolroll
 * checks the rule its manager set for that action:
 *
 * - do it: the call is made and its answer goes back to the subagent, whose
 *   turn goes on;
 * - ask first: the exact call goes to the zone's person, in their chat app
 *   and on the card. Approve makes exactly that call; Deny doesn't; words
 *   tell the subagent what to do instead;
 * - never: the action isn't offered at all.
 *
 * "Do it" can ask first above a number in the input ("refunds up to $50"),
 * so a limit holds in code, not only in the soul file's words. Every call,
 * made or not, is a receipt on the card and on the subagent's page.
 */
import { approvalWords, callWords, hiddenText, HIDDEN_QUESTION, SHORTER_INPUT } from "./helper-question.js";
import { writeOrWait } from "./busy-retry.js";
import { canonicalJson } from "./canonical-json.js";
import { redactSecretLines, scanForSecrets } from "./evidence.js";
import type { ToolCaller } from "./flow-actions.js";
import { scrubSecrets } from "./flow-secrets.js";
import { toolRefusal } from "./policy.js";
import { callProjectTool, listProjectToolActions, projectToolsOf, readToolSecrets, toolServerFor, type ProjectTool, type ToolServerStore, type ToolSpec } from "./project-tools.js";
import { ALL_CREDENTIAL_ENV } from "./provider.js";
import type { Store, SubagentCallRow, SubagentGrantRow, SubagentRow, ToolActionInfo, ToolRule } from "./store.js";

export { callWords };

/** Lists what a tool offers; injectable so tests never start a server. */
export type ToolLister = (spec: ToolSpec, values: Record<string, string>) => Promise<{ ok: true; actions: ToolActionInfo[] } | { ok: false; problem: string }>;
export type ToolIo = { callTool?: ToolCaller; listTools?: ToolLister; toolHome?: string | undefined; fenceAvailable?: () => boolean;
  /** Right before a call goes out: throws when the step it is made for is no longer this worker's. */
  go?: () => void };

/** Actions whose names say they only read start as "do it"; everything else asks first until its manager says otherwise. */
const READ_VERB = /^(get|list|search|find|read|fetch|lookup|look_up|query|show|describe|count|check|view|retrieve)([_.-]|$)/i;
export const defaultRule = (action: Pick<ToolActionInfo, "name" | "readOnly">): ToolRule => ({ use: action.readOnly || READ_VERB.test(action.name) ? "free" : "ask" });
/** How long a tool's listing is trusted before a turn lists it again. */
const LISTING_MS = 6 * 60 * 60_000;
const RESULT_CHARS = 6000;

type Done = { ok: true; said: string } | { ok: false; said: string };

/** How a turn names an action: "shop.refund_order". */
export const callName = (tool: string, action: string) => `${tool}.${action}`;

/** A fresh listing merged into a grant: rules already set are kept, new actions get the default, and gone ones drop out. */
function withActions(rules: Record<string, ToolRule>, actions: readonly ToolActionInfo[]): { actions: ToolActionInfo[]; rules: Record<string, ToolRule> } {
  return { actions: [...actions], rules: Object.fromEntries(actions.map(one => [one.name, rules[one.name] ?? defaultRule(one)])) };
}

const numberOf = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) ? value
  : typeof value === "string" && /^\s*-?\$?\d+(\.\d+)?\s*$/.test(value) ? Number(value.replace(/[$\s]/g, "")) : null;

/** The rule that applies to one call with this input, and why, in words. */
export function ruleFor(grant: Pick<SubagentGrantRow, "actions" | "rules">, action: string, input: Record<string, unknown>): { use: ToolRule["use"]; why: string } {
  const info = grant.actions.find(one => one.name === action);
  const rule = grant.rules[action] ?? (info === undefined ? { use: "never" as const } : defaultRule(info));
  if (info === undefined || rule.use === "never") return { use: "never", why: `The rules never allow ${action}.` };
  if (rule.use === "ask") return { use: "ask", why: `${action} needs a person's approval each time.` };
  if (rule.limit !== undefined) {
    const value = numberOf(input[rule.limit.field]);
    if (value === null) return { use: "ask", why: `${action} is free only up to ${rule.limit.field} ${rule.limit.over}, and this call gives no ${rule.limit.field}.` };
    if (value > rule.limit.over) return { use: "ask", why: `${rule.limit.field} ${value} is over the limit of ${rule.limit.over}.` };
  }
  return { use: "free", why: "" };
}

/** What the receipt of a call that got no answer ends with, whether the tool or Toolroll stopped in the middle. */
export const MAY_HAVE_ACTED = "Nobody can tell whether it went through.";

/** Whether this call got no answer, so it may have gone through all the same. */
export const mayHaveGone = (call: Pick<SubagentCallRow, "state" | "result">): boolean => call.state === "failed" && (call.result === HIDDEN_QUESTION || call.result?.endsWith(MAY_HAVE_ACTED) === true);

/** Whether one of a project's tools says itself that this action only reads (`readOnlyHint`): by its last test, or by a
 * listing a subagent was given when the test doesn't know the action. A rule that lets a subagent use it freely doesn't
 * say so, and neither does its name. */
export function onlyReads(store: Store, repo: string, tool: string, action: string): boolean {
  const test = projectToolsOf(store, repo).find(one => one.name === tool)?.lastTest;
  if (test?.reads !== undefined && (test.reads.includes(action) || test.tools.includes(action))) return test.reads.includes(action);
  return store.subagents([repo]).some(mate => store.subagentGrant(mate.id, tool)?.actions.some(one => one.name === action && one.readOnly) === true);
}

/** The rule for a call on this card: an action that does more than read, once a call of it here got no answer, isn't made
 * again without a person, whatever its own rule allows and however often the card comes back; and that person is told.
 * (The receipts are the record, so a restart changes nothing.) */
export function ruleOnCard(grant: Pick<SubagentGrantRow, "tool" | "rules" | "actions">, info: ToolActionInfo, input: Record<string, unknown>, made: readonly SubagentCallRow[]): ReturnType<typeof ruleFor> {
  const rule = ruleFor(grant, info.name, input);
  const unsure = info.readOnly || rule.use === "never" ? [] : made.filter(one => one.tool === grant.tool && one.action === info.name && mayHaveGone(one));
  if (unsure.length === 0) return rule;
  const said = `${unsure.some(one => canonicalJson(one.input) === canonicalJson(input)) ? "This very call was made on this card before" : `An earlier ${info.name} call on this card was made`} and got no answer, so it may have gone through already.`;
  return { use: "ask", why: rule.use === "ask" ? `${rule.why} ${said}` : said };
}

/** A rule in words, for the subagent's turn and its page. */
export function ruleWords(rule: ToolRule): string {
  if (rule.use === "never") return "never";
  if (rule.use === "ask") return "a person approves each call first";
  return rule.limit === undefined ? "use freely" : `use freely up to ${rule.limit.field} ${rule.limit.over}; above that, a person approves first`;
}

/** Number fields an action's input declares: what a limit can be set on. */
export function numberFields(action: Pick<ToolActionInfo, "input">): string[] {
  const properties = (action.input?.["properties"] ?? {}) as Record<string, { type?: unknown }>;
  return Object.entries(properties).filter(([, one]) => one !== null && typeof one === "object" && (one.type === "number" || one.type === "integer")).map(([name]) => name).slice(0, 20);
}

/** What's wrong with an input, by what the action declares: its required fields and their simple types. */
export function inputProblem(action: Pick<ToolActionInfo, "input">, input: Record<string, unknown>): string | null {
  const schema = action.input;
  if (schema === null) return null;
  const properties = (schema["properties"] ?? {}) as Record<string, { type?: unknown }>;
  const required = Array.isArray(schema["required"]) ? (schema["required"] as unknown[]).filter((one): one is string => typeof one === "string") : [];
  const missing = required.filter(one => input[one] === undefined || input[one] === null || input[one] === "");
  if (missing.length > 0) return `It needs ${missing.join(", ")}.`;
  for (const [name, value] of Object.entries(input)) {
    const type = properties[name]?.type;
    const fits = type === undefined || typeof type !== "string" ? true
      : type === "string" ? typeof value === "string" : type === "number" ? numberOf(value) !== null : type === "integer" ? Number.isInteger(numberOf(value))
      : type === "boolean" ? typeof value === "boolean" : type === "array" ? Array.isArray(value) : type === "object" ? value !== null && typeof value === "object" && !Array.isArray(value) : true;
    if (!fits) return `${name} should be ${type === "integer" ? "a whole number" : `a ${type}`}.`;
  }
  return null;
}

/** An action as a turn is offered it. */
export type OfferedTool = { name: string; about: string; input: string; rule: string };

/** What a subagent may use now: its grants' actions on tools the project still has, "never" left out. */
export function offeredTools(store: Store, mate: SubagentRow): OfferedTool[] {
  const present = new Set(projectToolsOf(store, mate.repo).map(one => one.name));
  // Sprint 8: a tool the organisation policy doesn't allow isn't offered.
  const policy = store.orgPolicy();
  return store.subagentGrants(mate.id).filter(grant => present.has(grant.tool) && toolRefusal(policy, grant.tool) === null).flatMap(grant => grant.actions.flatMap(action => {
    const rule = grant.rules[action.name] ?? defaultRule(action);
    if (rule.use === "never") return [];
    const input = action.input === null ? "any" : JSON.stringify({ properties: action.input["properties"] ?? {}, required: action.input["required"] ?? [] });
    return [{ name: callName(grant.tool, action.name), about: action.about, input: input.length > 1500 ? `${input.slice(0, 1499)}…` : input, rule: ruleWords(rule) }];
  })).slice(0, 40);
}

/** Before a turn: re-list tools whose listing is old (or never happened), so the turn sees what they offer today. A tool that can't be reached keeps its last listing. */
export async function refreshGrants(store: Store, mate: SubagentRow, now: Date, io: ToolIo): Promise<void> {
  const tools = projectToolsOf(store, mate.repo);
  for (const grant of store.subagentGrants(mate.id)) {
    if (grant.listedAt !== null && now.getTime() - Date.parse(grant.listedAt) < LISTING_MS) continue;
    const tool = tools.find(one => one.name === grant.tool);
    if (tool === undefined) continue;
    const listed = await listed_(store, tool, mate.repo, io);
    if (!listed.ok) continue;
    // The grant as it is now, after the listing's wait, in one transaction with the save: one taken away meanwhile stays
    // gone, and only the tool's list of actions is new (rules changed meanwhile, tightened ones included, stand).
    store.transact(() => {
      const current = store.subagentGrant(mate.id, grant.tool);
      if (current === null) return;
      store.saveSubagentGrant({ subagent: mate.id, tool: grant.tool, ...withActions(current.rules, listed.actions), listedAt: now.toISOString() }, current.updatedBy, now);
    });
  }
}

const listed_ = (store: ToolServerStore, tool: ProjectTool, repo: string, io: ToolIo) =>
  (io.listTools ?? ((spec, values) => listProjectToolActions(spec, values, { timeoutMs: 60_000, omitEnv: ALL_CREDENTIAL_ENV, server: serverOf(store, repo, io) })))(tool.spec, readToolSecrets(repo, tool.name, io.toolHome));

/** Where a subagent's tool server starts: in the server fence (project-tools.ts toolServerFor), never bare. */
const serverOf = (store: ToolServerStore, repo: string, io: ToolIo) => toolServerFor(store, repo, { ...(io.toolHome === undefined ? {} : { home: io.toolHome }), ...(io.fenceAvailable === undefined ? {} : { available: io.fenceAvailable }) });

/** Names only, from the tool's last test: what a grant starts with when it can't be listed right now. */
const namesOnly = (tool: ProjectTool): ToolActionInfo[] => (tool.lastTest?.tools ?? []).map(name => ({ name, about: "", input: null, readOnly: false }));

/** Let a subagent use one of the project's tools. Its actions start at their defaults: reading is free, everything else asks first.
 * A grant widens what it does unasked, so it takes the person's proof (a password, or a session under Passwordless):
 * `widening: "proved"` (chat-management.md §0a.3). */
export async function grantTool(store: Store, mate: SubagentRow, tool: string, by: string, now: Date, io: ToolIo = {},
  /** `stillProved`: the proof re-checked after the listing's wait, in the same synchronous step as the save. */
  options: { widening?: "proved"; stillProved?: () => boolean } = {}): Promise<Done> {
  if (options.widening !== "proved") return grantRefused(tool);
  const found = projectToolsOf(store, mate.repo).find(one => one.name === tool);
  if (found === undefined) return { ok: false, said: `This project has no tool called ${tool}. Add it on the Tools page first.` };
  if (store.subagentGrant(mate.id, tool) !== null) return { ok: true, said: `It can already use ${tool}.` };
  const listed = await listed_(store, found, mate.repo, io);
  if (options.stillProved !== undefined && !options.stillProved()) return grantRefused(tool);
  return grantListed(store, mate, found, listed.ok ? listed.actions : null, by, now, { widening: "proved", ...(listed.ok ? {} : { problem: listed.problem }) });
}

const grantRefused = (tool: string): Done => ({ ok: false, said: `Letting it use ${tool} takes your password. Do it on its page in Toolroll.` });

/** A grant from what the tool offers (or, not reachable now, the names its last test found). Every road to a grant
 * comes here: it takes the person's proof, and a tool it already uses keeps its rules (a grant never resets them). */
export function grantListed(store: Store, mate: SubagentRow, tool: ProjectTool, actions: ToolActionInfo[] | null, by: string, now: Date, options: { widening?: "proved"; problem?: string } = {}): Done {
  if (options.widening !== "proved") return grantRefused(tool.name);
  if (store.subagentGrant(mate.id, tool.name) !== null) return { ok: true, said: `It can already use ${tool.name}.` };
  const offered = actions ?? namesOnly(tool);
  if (offered.length === 0) return { ok: false, said: `${tool.name} didn't say what it can do. ${options.problem === undefined ? "" : `${options.problem} `}Test it on the Tools page, then try again.` };
  store.saveSubagentGrant({ subagent: mate.id, tool: tool.name, ...withActions({}, offered), listedAt: actions === null ? null : now.toISOString() }, by, now);
  const free = offered.filter(one => defaultRule(one).use === "free").length;
  return { ok: true, said: `It can use ${tool.name} now: ${free} of its ${offered.length} action${offered.length === 1 ? "" : "s"} freely (the ones that only read), and the rest after a person approves each call. Change that under Tools.` };
}

export function revokeTool(store: Store, mate: SubagentRow, tool: string, by: string, now: Date = new Date()): Done {
  for (const call of store.subagentCallsOf(mate.id, 200).filter(one => one.tool === tool && one.state === "asked")) {
    store.moveSubagentCall(call.id, ["asked"], { state: "refused", result: `It can't use ${tool} any more.` }, new Date());
    const question = store.subagentQuestionForCall(call.id);
    if (question !== null) store.dropSubagentQuestion(question.id, new Date());
  }
  return store.dropSubagentGrant(mate.id, tool, by, now) ? { ok: true, said: `It can't use ${tool} any more.` } : { ok: true, said: `It wasn't using ${tool}.` };
}

/** Check one rule: an action the tool offers, a known use, and a limit on one of its number fields. */
export function checkRule(grant: Pick<SubagentGrantRow, "tool" | "actions">, action: string, rule: { use: unknown; limit?: { field: unknown; over: unknown } | null; undo?: unknown }): { ok: true; rule: ToolRule } | { ok: false; said: string } {
  const info = grant.actions.find(one => one.name === action);
  if (info === undefined) return { ok: false, said: `${grant.tool} has no action called ${action}. Its actions: ${grant.actions.map(one => one.name).join(", ")}.` };
  if (rule.use !== "free" && rule.use !== "ask" && rule.use !== "never") return { ok: false, said: "Choose do it, ask first or never." };
  // v97: the action that undoes this one, when a person presses Undo on its receipt.
  const undo = typeof rule.undo === "string" && rule.undo !== "" ? rule.undo : null;
  if (undo !== null && (undo === action || !grant.actions.some(one => one.name === undo))) return { ok: false, said: `${grant.tool} has no other action called ${undo} to undo ${action} with.` };
  const withUndo = (made: ToolRule): { ok: true; rule: ToolRule } => ({ ok: true, rule: undo === null ? made : { ...made, undo } });
  if (rule.use !== "free" || rule.limit === undefined || rule.limit === null) return withUndo({ use: rule.use });
  const field = String(rule.limit.field ?? "");
  const over = numberOf(rule.limit.over);
  if (field === "") return { ok: false, said: `Choose which number of ${action} the limit is on.` };
  if (info.input !== null && !numberFields(info).includes(field)) return { ok: false, said: `${action} has no number called ${field}.` };
  if (over === null || over < 0 || over > 1e12) return { ok: false, said: "A limit is a number, 0 or more." };
  return withUndo({ use: "free", limit: { field, over } });
}

/** How much a rule lets a subagent do unasked: never, ask first, on its own up to a limit, on its own. */
const ruleRank = (rule: ToolRule): number => rule.use === "never" ? 0 : rule.use === "ask" ? 1 : rule.limit !== undefined ? 2 : 3;

/** Whether `next` lets the subagent do more unasked than `before` (chat-management.md §0a.3): a higher rank, or a limit
 * on another number or a higher one. The undo action is never authority. */
export function ruleLoosens(before: ToolRule, next: ToolRule): boolean {
  const was = ruleRank(before), now = ruleRank(next);
  if (now !== was) return now > was;
  return now === 2 && (next.limit!.field !== before.limit!.field || next.limit!.over > before.limit!.over);
}

/** Set the rules for some of a granted tool's actions; the others keep theirs. Loosening any of them takes the
 * person's proof (a password, or a session under Passwordless): `widening: "proved"`; tightening never does. */
export function setToolRules(store: Store, mate: SubagentRow, tool: string, changes: Record<string, { use: unknown; limit?: { field: unknown; over: unknown } | null; undo?: unknown }>, by: string, now: Date,
  options: { widening?: "proved" } = {}): Done {
  const grant = store.subagentGrant(mate.id, tool);
  if (grant === null) return { ok: false, said: `It doesn't use ${tool}. Let it use ${tool} first.` };
  const rules = { ...grant.rules };
  for (const [action, change] of Object.entries(changes)) {
    const checked = checkRule(grant, action, change);
    if (!checked.ok) return { ok: false, said: checked.said };
    const info = grant.actions.find(one => one.name === action)!;
    if (options.widening !== "proved" && ruleLoosens(grant.rules[action] ?? defaultRule(info), checked.rule)) {
      return { ok: false, said: `Letting it do more with ${action} on its own takes your password. Change the rule on its page in Toolroll.` };
    }
    rules[action] = checked.rule;
  }
  store.saveSubagentGrant({ subagent: mate.id, tool, actions: grant.actions, rules }, by, now);
  return { ok: true, said: "Saved. Its next turn uses these rules." };
}

const blank = (text: string) => redactSecretLines(text, scanForSecrets(text));

/**
 * Make one call now: a free one, or one a person approved (exactly as they
 * saw it). What the tool said is kept on the receipt, secrets scrubbed; a
 * tool that says it failed is an answer the subagent reads, not trouble.
 */
export async function makeCall(store: Store, call: SubagentCallRow, repo: string, io: ToolIo, now: Date, options: { byPerson?: boolean } = {}): Promise<SubagentCallRow> {
  /** The call is over. An undo that certainly wasn't made leaves the original as it was, in the same write. */
  const end = (from: SubagentCallRow["state"][], state: "done" | "failed" | "refused", result: string): SubagentCallRow => store.transact(() => {
    if (store.moveSubagentCall(call.id, from, { state, result }, now) && call.undoOf !== null && state !== "done" && !mayHaveGone({ state, result })) store.clearSubagentCallUndone(call.undoOf, now);
    return store.subagentCall(call.id)!;
  });
  // A masked receipt must never become a different call with empty arguments.
  if (hiddenText(call.why) || callWords(call.tool, call.action, call.input) === HIDDEN_QUESTION)
    return end(["approved", "running"], "refused", HIDDEN_QUESTION);
  // A queued approval from an older version may have shown only the start of the input.
  if (call.rule === "ask" && approvalWords(call.tool, call.action, call.input) === null)
    return end(["approved"], "refused", SHORTER_INPUT);
  // Its rules are read again at the moment of the call: a tool taken away, or an action set to never, since it was approved stops it.
  // (A person's own undo (v97) needs the tool still granted, not the subagent's rule for that action.)
  const grant = store.subagentGrant(call.subagent, call.tool);
  if (grant === null || (options.byPerson !== true && ruleFor(grant, call.action, call.input).use === "never")) {
    return end(["approved", "running"], "refused", "Its rules changed before the call was made.");
  }
  // Sprint 8: nor does a call to a tool the organisation policy doesn't allow (a person's undo included).
  const disallowed = toolRefusal(store.orgPolicy(), call.tool);
  if (disallowed !== null) return end(["approved", "running"], "refused", disallowed);
  // An undo's `decided_at` becomes when it began, so one Toolroll stopped in the middle of is found (subagent-week.ts).
  if (call.state !== "running" && !store.moveSubagentCall(call.id, ["approved"], { state: "running", ...(call.undoOf === null || call.decidedBy === null ? {} : { decidedBy: call.decidedBy }) }, now)) return store.subagentCall(call.id)!;
  const tool = projectToolsOf(store, repo).find(one => one.name === call.tool);
  if (tool === undefined) return end(["running"], "failed", `There's no tool called ${call.tool} in this project any more.`);
  const values = readToolSecrets(repo, tool.name, io.toolHome);
  try { io.go?.(); } catch (error) {
    end(["running"], "refused", "Another worker had this step by then.");
    throw error;
  }
  let answer;
  try {
    answer = await (io.callTool ?? ((spec, secrets, name, given) => callProjectTool(spec, secrets, name, given, { timeoutMs: 120_000, omitEnv: ALL_CREDENTIAL_ENV, server: serverOf(store, repo, io) })))(tool.spec, values, call.action, call.input);
  } catch (error) {
    answer = { ok: false as const, problem: error instanceof Error ? error.message : "It couldn't be reached." };
  }
  const output = answer.ok ? scrubSecrets(answer.text, values) : answer.problem;
  const text = hiddenText(output) ? HIDDEN_QUESTION : answer.ok ? blank(output).trim()
    : answer.unanswered === true ? `${answer.problem} ${MAY_HAVE_ACTED}` : answer.problem;
  const kept = text.length <= RESULT_CHARS ? text : `${text.slice(0, RESULT_CHARS - 1)}…`;
  // The call was made: how it ended is worth waiting out a busy database for.
  return writeOrWait(store, () => end(["running"], answer.ok && !answer.isError ? "done" : "failed", kept || (answer.ok ? "(no answer)" : "It couldn't be reached.")));
}

/** A receipt in words: what happened to the call. */
export function callOutcome(call: SubagentCallRow): string {
  switch (call.state) {
    case "asked": return "waiting for approval";
    case "approved": return `${call.decidedBy} approved it; making it`;
    case "running": return "making it";
    case "done": return call.decidedBy === null ? "done" : `${call.decidedBy} approved it; done`;
    case "failed": return call.decidedBy === null ? "failed" : `${call.decidedBy} approved it; it failed`;
    case "denied": return `${call.decidedBy ?? "A person"} denied it`;
    default: return "not made";
  }
}

/** The undo a person asked for of this call, the latest. */
const undoing = (store: Store, call: SubagentCallRow): SubagentCallRow | null => store.subagentCallsOn(call.card, call.entry).filter(one => one.undoOf === call.id).at(-1) ?? null;
/** Whether a call was undone for certain, not only asked to be. */
export const wasUndone = (store: Store, call: SubagentCallRow): boolean => call.undoneBy !== null && (undoing(store, call)?.state ?? "done") === "done";

/** A receipt as a person reads it on the card: what happened, and who decided. */
export function receiptWords(store: Store, call: SubagentCallRow): string {
  switch (call.state) {
    case "asked": { const question = store.subagentQuestionForCall(call.id); return `Waiting for ${question?.askedOf ?? "a person"} to approve`; }
    case "approved": case "running": return call.decidedBy === null ? "Making it now" : `${call.decidedBy} approved · making it now`;
    case "done": {
      if (call.undoneBy === null || wasUndone(store, call)) return call.undoneBy !== null ? `Done · undone by ${call.undoneBy}` : call.undoOf !== null ? `Undid ${store.subagentCall(call.undoOf)?.action ?? "a call"} · done` : call.decidedBy === null ? "Done" : `${call.decidedBy} approved · done`;
      const undo = undoing(store, call);
      return undo !== null && mayHaveGone(undo) ? `Done · ${call.undoneBy} asked to undo it, and no answer came: it may be undone. Look in ${call.tool}` : `Done · being undone by ${call.undoneBy}`;
    }
    case "failed": if (mayHaveGone(call)) return `${call.decidedBy === null ? "" : `${call.decidedBy} ${call.undoOf === null ? "approved" : "asked"} · `}No answer: it may have gone through. Look in ${call.tool}`;
      return call.decidedBy === null ? "Failed" : `${call.decidedBy} approved · failed`;
    case "denied": { const said = store.subagentQuestionForCall(call.id)?.answer; return `${call.decidedBy ?? "A person"} said no${said ? `: ${said}` : ""}`; }
    default: return `Not made: ${call.result ?? "outside its rules"}`;
  }
}

/** The Tools section's form, read into rule changes: every action the grant knows. */
export function rulesFromForm(grant: Pick<SubagentGrantRow, "actions">, field: (key: string) => string | null): Record<string, { use: unknown; limit?: { field: unknown; over: unknown }; undo?: unknown }> {
  return Object.fromEntries(grant.actions.flatMap(action => {
    const use = field(`use.${action.name}`);
    if (use === null) return [];
    const undo = field(`undo.${action.name}`) ?? "";
    return [[action.name, { ...(use === "limit" ? { use: "free", limit: { field: field(`field.${action.name}`) ?? "", over: field(`over.${action.name}`) ?? "" } } : { use }), undo }]];
  }));
}
