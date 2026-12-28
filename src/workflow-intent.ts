/**
 * What a workflow is for, as an iPhone shows it first: a sentence or two in plain words, when it runs, what happens to its
 * pull request, its options, and its steps by kind. Written by fixed rules, with no AI.
 *
 * It also goes to a phone for a workflow whose settings stay on the Mac, so it says only what is safe anywhere: names a
 * phone may show, the clock a schedule keeps, and words Toolroll itself wrote. Never an instruction, an address, a script,
 * a label or another project, nor which step holds something back.
 */
import { canonicalJson, sha256 } from "./companion/webauthn.js";
import { parseSchedule } from "./flow-schedule.js";
import { reachableWithout } from "./flow-reach.js";
import { triggerConfigFrom, triggerConfigOf, type TriggerConfig } from "./flow-triggers.js";
import { readFlowDefinition, type FlowDefinition, type FlowStageKind } from "./flows.js";
import type { VerifiedApprover } from "./principal.js";
import type { FlowRow, Store } from "./store.js";
import { scheduleWords, stepBlockOf } from "./workflow-blocks.js";
import { unsafeOnPhone } from "./workflow-secrets.js";
import { manualStart } from "./workflow-terms.js";

type IntentStep = { id: string; title: string; name: string; does: string; symbol: string; color: string };
type IntentOption = { id: string; label: string; kind: "toggle" | "choice"; value: string; values: { id: string; label: string; says: string }[] };
export type WorkflowIntent = {
  brief: string;
  /** What the person saw when they change when it runs or whether it merges. A flip doesn't move it. */
  stamp: string;
  /** `schedule` as src/flow-schedule.ts writes it. `said`: why it can't be changed here. */
  when: { label: string; schedule?: string; paused?: true; pausable: boolean; editable: boolean; said?: string };
  /** Left out when no step opens a pull request. */
  /** `after`: what runs on work nobody merged once merging is off (runsUnmerged), so turning it off adds something and is signed. */
  approval?: { merges: boolean; editable: boolean; said?: string; after?: string };
  options: IntentOption[];
  steps: IntentStep[];
};

const setOnMac = "Change this on your Mac.";
export const needsDecision = "Add a step where a person decides before the pull request first.";

/** What each kind of step does, as the middle of a sentence. A step that only holds, waits or ends isn't said. */
const DOES: Partial<Record<FlowStageKind, string>> = {
  report: "looks into it", task: "builds the change", draft: "writes a draft", check: "runs a script", sort: "picks where it goes", skill: "asks what must be decided",
  subagent: "hands it to a subagent", approval: "asks a person to decide", choose: "asks a person to choose", "pull-request": "opens a pull request",
  notify: "posts a message", update: "replies where it came from", send: "sends you the result", email: "sends an email", request: "uses a web address", tool: "uses a connected app",
};
/** What starts it, without a label, an address or a name from outside. */
const STARTS: Record<Exclude<TriggerConfig["kind"], "schedule" | "plane-review">, string> = {
  button: "When someone presses its button", github: "When something happens on GitHub", linear: "When a Linear issue arrives", flow: "When another workflow hands something on",
  webhook: "When another app sends something", chat: "When someone writes in its channel", email: "When an email arrives",
};
const list = (words: string[]) => new Intl.ListFormat("en-GB", { type: "conjunction" }).format(words);
export const scheduled = (text: string) => { const read = parseSchedule(text); return scheduleWords(text) + (read && read.kind !== "every" && !read.timezone ? " UTC" : ""); };

type Start = { id: number; state: string; config: TriggerConfig | null };
export const startsOf = (store: Store, flow: FlowRow): Start[] => store.flowTriggers(flow.id).map(row => ({ id: row.id, state: row.state, config: triggerConfigOf(row) }));
export const isSchedule = (start: Start): start is Start & { config: Extract<TriggerConfig, { kind: "schedule" | "plane-review" }> } =>
  start.config?.kind === "schedule" || start.config?.kind === "plane-review";
/** One a person can set again from its clock alone: it runs no script and files no standing order. */
export const plainSchedule = (start: Start): boolean => start.config?.kind === "schedule" && start.config.script === undefined && start.config.order === undefined;

/** What a phone saw, so a change made from it can't land on a workflow that has moved on. */
export const intentStamp = (flow: FlowRow, starts: Start[]) =>
  sha256(canonicalJson({ flow: flow.id, revision: flow.revision, starts: starts.map(({ id, state, config }) => ({ id, state, config })) })).toString("hex").slice(0, 32);

/** The same drawing with every pull request merged once its checks pass, or left to a person. */
export const withMerge = (definition: FlowDefinition, on: boolean): FlowDefinition => ({ ...definition, stages: definition.stages.map(stage => {
  if (stage.kind !== "pull-request") return stage;
  const { merge, ...rest } = stage;
  return on ? { ...rest, merge: merge ?? "squash" } : rest;
}) });

type Viewer = Pick<VerifiedApprover, "name" | "repos">;
const FOLLOWERS_MAX = 500;
/** Other workflows, in any project, that start when a request reaches one of this one's steps (flow-triggers.ts
 * followFlow), by the step. Null when there are too many to read, which counts as one on every step. */
function followersOf(store: Store, flow: number): { when: string; name: string; repo: string }[] | null {
  // Workflow by workflow through the index on their triggers; the limit bounds what is read back.
  const rows = store.handle.prepare(`SELECT f.name, f.repo, t.config_json FROM flow f CROSS JOIN flow_trigger t INDEXED BY flow_trigger_live ON t.flow = f.id AND t.state = 'active'
    WHERE f.state = 'active' AND t.kind = 'flow' LIMIT ?`).all(FOLLOWERS_MAX + 1);
  return rows.length > FOLLOWERS_MAX ? null : rows.flatMap(row => {
    const config = triggerConfigFrom(String(row["config_json"]));
    return config?.kind === "flow" && config.flow === flow ? [{ when: config.when, name: String(row["name"]), repo: String(row["repo"]) }] : [];
  });
}

/**
 * What runs on work nobody merged, by name, or null for nothing. A pull request that doesn't merge moves its request on
 * as soon as its checks pass, one already waiting too (flow-pull-request.ts). So: the step after it unless that is the
 * end, and each other workflow that starts from any step the request can then reach, the end included.
 * The one answer for the tap's check, the brief, the control and the review. `losing`: the pull requests that merge now,
 * as if they didn't; otherwise those that don't merge already.
 */
export function runsUnmerged(store: Store, who: Viewer, flow: Pick<FlowRow, "id">, definition: FlowDefinition, losing: boolean): string | null {
  const next = new Set(definition.stages.flatMap(stage => stage.kind === "pull-request" && (stage.merge !== undefined) === losing && stage.next !== null ? [stage.next] : []));
  if (next.size === 0) return null;
  const steps = definition.stages.filter(stage => stage.kind !== "done" && next.has(stage.id)).map(stage => `“${unsafeOnPhone(stage.title) ? stepBlockOf(stage.kind).name : stage.title}”`);
  const reached = new Set([...next].flatMap(id => [...reachableWithout(definition.stages, id, () => false)]));
  const opens = (repo: string) => who.repos.includes(repo) && store.accountCanAccess(who.name, repo);
  const others = followersOf(store, flow.id)?.filter(one => reached.has(one.when))
    .map(one => opens(one.repo) && !unsafeOnPhone(one.name) ? `the workflow “${one.name}”` : "another workflow") ?? ["another workflow"];
  const all = [...new Set([...steps, ...others])];
  return all.length === 0 ? null : list(all);
}

/** `restricted`: its settings are only on the Mac, so from here power can be taken away but not added. */
export function workflowIntent(store: Store, who: Viewer, flow: FlowRow, definition: FlowDefinition, restricted: boolean): WorkflowIntent {
  const starts = startsOf(store, flow), schedules = starts.filter(isSchedule), live = starts.filter(one => one.state === "active");
  const one = schedules.length === 1 ? schedules[0]! : null, running = schedules.some(start => start.state === "active");
  const words = live.map(start => isSchedule(start) ? scheduled(start.config.schedule) : start.config ? STARTS[start.config.kind as keyof typeof STARTS] : "On a start only your Mac can read");
  const label = words.length === 0 ? manualStart : words.length === 1 ? words[0]! : `${words[0]!}, and ${words.length === 2 ? "one other start" : `${words.length - 1} other starts`}`;
  const editable = !restricted && schedules.length <= 1 && (one === null || plainSchedule(one));
  const when: WorkflowIntent["when"] = { label, ...(one ? { schedule: one.config.schedule } : {}), ...(schedules.length > 0 && !running ? { paused: true as const } : {}),
    pausable: running, editable, ...(editable ? {} : { said: setOnMac }) };

  const opens = definition.stages.filter(stage => stage.kind === "pull-request"), merges = opens.some(stage => stage.merge !== undefined);
  const decided = readFlowDefinition(withMerge(definition, true), { stored: true }).ok;
  const after = runsUnmerged(store, who, flow, definition, merges);
  const approval = opens.length === 0 ? undefined : { merges, editable: !restricted && decided, ...(restricted ? { said: setOnMac } : decided ? {} : { said: needsDecision }), ...(after === null ? {} : { after }) };

  // One a phone can't show is one a person here can't have read: it stays as it is until someone changes it on the Mac.
  // Where the settings stay on the Mac, so does what an option tells the AI: its name and state are enough to switch it.
  const options = (definition.options ?? []).filter(option => !unsafeOnPhone(option)).map(({ id, label, kind, value, values }) =>
    ({ id, label, kind, value, values: restricted ? values.map(one => ({ ...one, says: "" })) : values }));
  // Where it ends isn't a step anyone does.
  const steps = definition.stages.filter(stage => stage.kind !== "done").map(({ id, title, kind }) => {
    const { name, does, symbol, color } = stepBlockOf(kind);
    return { id, title: unsafeOnPhone(title) ? name : title, name, does, symbol, color };
  });
  return { brief: briefOf(definition, label, options, runsUnmerged(store, who, flow, definition, false)), stamp: intentStamp(flow, starts), when, ...(approval ? { approval } : {}), options, steps };
}

/** The options that are on, or set to something, by name. "" for none. */
function activeOptions(options: readonly IntentOption[]): string {
  const on = options.filter(option => option.kind === "toggle" && option.value === "on").map(option => option.label);
  const set = options.filter(option => option.kind === "choice").map(option => `${option.label} set to ${option.values.find(one => one.id === option.value)?.label ?? option.value}`);
  if (on.length + set.length > 3) return set.length > 0 ? `${on.length + set.length} options set` : `${list([...on.slice(0, 2), `${on.length - 2} more`])} on`;
  return [...(on.length > 0 ? [`${list(on)} on`] : []), ...(set.length > 0 ? [list(set)] : [])].join(on.length > 1 ? ", and " : " and ");
}

/** What happens to its pull requests, true for each of them. */
function mergeWords(definition: FlowDefinition, unmerged: string | null): string {
  const opens = definition.stages.filter(stage => stage.kind === "pull-request"), kept = opens.filter(stage => stage.merge === undefined).length;
  if (kept === 0) return "It merges once it’s approved and its checks pass";
  if (unmerged === null) return kept === opens.length ? "It waits for you to merge" : `It merges some pull requests once approved, and leaves ${kept === 1 ? "one" : "the others"} for you to merge`;
  return `It ${kept === opens.length ? "goes" : "merges some pull requests, and goes"} on to ${unmerged} once checks pass, without waiting for a merge`;
}

function briefOf(definition: FlowDefinition, start: string, options: readonly IntentOption[], unmerged: string | null): string {
  const does = [...new Set(definition.stages.flatMap(stage => DOES[stage.kind] ?? []))];
  // A long one is cut short, never by its pull request: the next sentence says what happens to that.
  const opens = DOES["pull-request"]!, pulls = does.includes(opens);
  const said = does.length <= 4 ? does : [...does.slice(0, 3).includes(opens) || !pulls ? does.slice(0, 3) : [...does.slice(0, 2), opens], "more"];
  const steps = does.length === 0 ? "keeps each request for a person" : list(said);
  const set = activeOptions(options);
  const second = pulls ? `${mergeWords(definition, unmerged)}${set === "" ? "" : `, with ${set}`}.` : set === "" ? "" : `It runs with ${set}.`;
  return `${start}, this ${steps}.${second === "" ? "" : ` ${second}`}`;
}
