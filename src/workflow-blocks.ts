/** Each kind of step as a block the Mac and iPhone draw: its plain name, one sentence and what it hands to the next.
 * The one source of these words. An app that reads a reply without them falls back to the kind's label. */
import type { TriggerConfig } from "./contracts/flow.js";
import { CHAT_APP_NAMES } from "./flow-triggers.js";
import type { FlowStageKind } from "./flows.js";
import { parseSchedule, WEEKDAYS } from "./flow-schedule.js";

/** `{path}` is a setting a person can change, `{path=words}` says it in these words, `{path?words}` is said while it is empty. */
type Say = { text: string; when?: { path: string; is: unknown[] }; gives?: string };
export type StepBlock = {
  name: string; group: (typeof BLOCK_GROUPS)[number]["id"]; symbol: string;
  color: "get" | "choose" | "make" | "ask" | "send" | "end";
  /** Runs the same way each time, or an agent does it. Left out where neither is so: a person decides, or it waits. */
  how?: "fixed" | "ai";
  /** What it hands on. */
  gives?: string;
  /** The first whose `when` holds. */
  say: Say[];
  /** Said instead once a person has named the step themselves. */
  named?: string;
  /** The setting whose own first words are the sentence, when it says something of its own. */
  own?: string;
};
export type StartBlock = { say: string; symbol: string; gives: string; step?: string; paused?: true };

export const BLOCK_GROUPS = [
  { id: "get", label: "Get" }, { id: "choose", label: "Choose" }, { id: "make", label: "Make" },
  { id: "send", label: "Ask and send" }, { id: "more", label: "More" },
] as const;

const method = (...is: string[]) => ({ path: "request.method", is });
const waits = (...is: string[]) => ({ path: "wait.for", is });

/** Everyday settings a sentence has no room for. */
const ALSO: Partial<Record<FlowStageKind, string[]>> = { sort: ["sort.answers"], choose: ["options"], email: ["email.body"] };

/** A kind left out here still works: it reads by its label, with a plain tile, under More. */
const STEP_BLOCKS: Partial<Record<FlowStageKind, StepBlock>> = {
  report: { name: "Look something up", group: "get", color: "get", symbol: "magnifyingglass", how: "ai", gives: "Report",
    own: "instructions", say: [{ text: "Look into {instructions?something}" }] },
  tool: { name: "Use a connected app", group: "get", color: "get", symbol: "square.grid.2x2.fill", how: "fixed", gives: "Answer",
    say: [{ text: "Use {tool.server?an app} to {tool.name?do something}" }] },
  request: { name: "Use a web address", group: "get", color: "get", symbol: "globe", how: "fixed", gives: "Answer", say: [
    { when: method("GET"), text: "Get what’s at {request.url?a web address}" },
    { when: method("DELETE"), text: "Delete what’s at {request.url?a web address}" },
    { text: "Send the details to {request.url?a web address}" }] },
  sort: { name: "Go different ways", group: "choose", color: "choose", symbol: "arrow.triangle.branch", how: "ai", gives: "Answer",
    say: [{ text: "Decide: {sort.question?which way to go}" }] },
  wait: { name: "Wait", group: "choose", color: "choose", symbol: "clock.fill", gives: "Request", say: [
    { when: waits("time"), text: "Wait {wait.minutes?a while}" },
    { when: waits("hours"), text: "Wait until it’s between {wait.from} and {wait.to}" },
    { text: "Wait up to {wait.minutes?a while} for {wait.for=a reply}", gives: "Reply" }] },
  inbox: { name: "Hold for a person", group: "choose", color: "choose", symbol: "hand.raised.fill", gives: "Request",
    say: [{ text: "Hold until someone moves it on" }] },
  draft: { name: "Write something", group: "make", color: "make", symbol: "text.alignleft", how: "ai", gives: "Draft",
    own: "instructions", say: [{ text: "Write {instructions?something}" }] },
  task: { name: "Build something", group: "make", color: "make", symbol: "hammer.fill", how: "ai", gives: "Result",
    own: "instructions", say: [{ text: "Build {instructions?something}" }] },
  subagent: { name: "Hand to a subagent", group: "make", color: "make", symbol: "person.fill", how: "ai", gives: "Answer",
    say: [{ text: "{subagent?A subagent} handles it: {instructions?what to do}" }] },
  approval: { name: "Ask someone", group: "send", color: "ask", symbol: "person.fill.questionmark", gives: "Approval",
    named: "Ask {approver?someone}: {title}", say: [{ text: "Ask {approver?someone} to approve" }] },
  choose: { name: "Ask with buttons", group: "send", color: "ask", symbol: "hand.tap.fill", gives: "Answer",
    named: "Ask the owner: {title}", say: [{ text: "Ask the owner to choose {options?an answer}" }] },
  notify: { name: "Send a message", group: "send", color: "send", symbol: "paperplane.fill", how: "fixed", gives: "Message",
    say: [{ text: "Post “{message?a message}” to the project’s chat" }] },
  email: { name: "Send an email", group: "send", color: "send", symbol: "envelope.fill", how: "fixed", gives: "Email",
    say: [{ text: "Email {email.to?someone}: “{email.subject?no subject yet}”" }] },
  send: { name: "Send the result", group: "send", color: "send", symbol: "tray.and.arrow.up.fill", how: "fixed", gives: "Result",
    say: [{ text: "Send the owner what the last step made" }] },
  update: { name: "Reply where it came from", group: "send", color: "send", symbol: "arrowshape.turn.up.left.fill", how: "fixed", gives: "Reply", say: [
    { when: { path: "close", is: [true] }, text: "Reply where it came from: “{message?a message}” and {close=close it}" },
    { text: "Reply where it came from: “{message?a message}” and {close=leave it open}" }] },
  "pull-request": { name: "Open a pull request", group: "more", color: "make", symbol: "arrow.triangle.pull", how: "fixed", gives: "Pull request", say: [
    { when: { path: "merge", is: ["squash", "merge", "rebase"] }, text: "Open a pull request and {merge=merge it} when its checks pass" },
    { text: "Open a pull request and {merge=leave merging to a person}" }] },
  check: { name: "Run a script", group: "more", color: "get", symbol: "gearshape.fill", how: "fixed", gives: "Result",
    say: [{ text: "Run the {script?chosen} script" }] },
  done: { name: "Finish", group: "more", color: "end", symbol: "flag.fill", say: [{ text: "Finish" }] },
};

/** A kind with its block. Settings its sentence doesn't name are for Details. */
export function withBlock<K extends { kind: FlowStageKind; fields: { path: string; advanced?: boolean }[] }>(kind: K): K & { block?: StepBlock } {
  const block = STEP_BLOCKS[kind.kind];
  if (!block) return kind;
  const said = [...block.say.map(one => one.text), block.named ?? ""].join().matchAll(/\{([a-zA-Z.]+)/g);
  const everyday = new Set([...[...said].map(one => one[1]), block.own, ...ALSO[kind.kind] ?? []]);
  return { ...kind, block, fields: kind.fields.map(field => everyday.has(field.path) ? field : { ...field, advanced: true }) };
}

/** What sets the workflow off, in one sentence. Its full terms stay in `starts`. */
export function startBlock(config: TriggerConfig, paused: boolean): StartBlock {
  const made = (say: string, symbol: string, gives: string): StartBlock =>
    ({ say, symbol, gives, ...(config.zone ? { step: config.zone } : {}), ...(paused ? { paused } : {}) });
  const about = (label: string | null) => label === null ? "" : ` labeled ${label}`;
  switch (config.kind) {
    case "button": return made(`When someone presses “${config.label}”`, "hand.tap.fill", "Request");
    case "schedule": case "plane-review": {
      const when = scheduleWords(config.schedule);
      return config.kind === "schedule" ? made(when, "alarm.fill", config.script || /\{\{/.test(config.title) ? "Request" : config.title)
        : made(when + ", look over the last day", "alarm.fill", "Problem");
    }
    case "github": return config.watch === "checks" ? made(`When checks fail on ${config.branch} in ${config.repo}`, "bolt.fill", "Failed check")
      : config.watch === "pulls" ? made(`When a pull request${about(config.label)} opens in ${config.repo}`, "bolt.fill", "Pull request")
      : made(`When an issue${about(config.label)} opens in ${config.repo}`, "bolt.fill", "Issue");
    case "linear": return made(`When a Linear issue${about(config.label)}${config.team === null ? "" : ` in ${config.team}`} ${config.state === null ? "arrives" : `moves to ${config.state}`}`, "bolt.fill", "Issue");
    case "flow": return made("When another workflow hands something on", "arrow.right.circle.fill", "Request");
    case "webhook": return made("When another app sends something", "bolt.fill", "Request");
    case "chat": return made(`When someone writes in ${CHAT_APP_NAMES[config.app]}`, "bubble.left.fill", "Message");
    case "email": return made(`When an email arrives${config.sender === null ? "" : ` from ${config.sender}`}${config.subject === null ? "" : ` about “${config.subject}”`}`, "envelope.fill", "Email");
  }
}

function scheduleWords(text: string): string {
  const schedule = parseSchedule(text);
  if (schedule === null) return "On a schedule";
  if (schedule.kind === "every") {
    const [count, unit] = schedule.minutes % 1440 === 0 ? [schedule.minutes / 1440, "day"] : schedule.minutes % 60 === 0 ? [schedule.minutes / 60, "hour"] : [schedule.minutes, "minute"];
    return count === 1 ? "Every " + unit : `Every ${count} ${unit}s`;
  }
  const day = schedule.kind === "daily" ? "day" : schedule.kind === "weekdays" ? "weekday" : WEEKDAYS[schedule.day];
  return `Every ${day} at ${schedule.hhmm.replace(/^0/, "")}`;
}
