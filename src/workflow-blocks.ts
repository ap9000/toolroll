/** Each kind of step as a block the Mac and iPhone draw: its plain name, one sentence and what it hands to the next.
 * The one source of these words. An app that reads a reply without them falls back to the kind's label. */
import type { TriggerConfig } from "./contracts/flow.js";
import { STAGE_HANDOFFS, stageFieldsOf } from "./contracts/stage-output.js";
import { CHAT_APP_NAMES, githubDescription } from "./flow-triggers.js";
import { FLOW_KIND_WORDS, type FlowStageKind } from "./flows.js";
import { parseSchedule, WEEKDAYS } from "./flow-schedule.js";

/** `{path}` is a setting a person can change, `{path=words}` says it in these words, `{path?words}` is said while it is empty. */
type Say = { text: string; when?: { path: string; is: unknown[] }; gives?: string };
export type StepBlock = {
  /** What it does, for the panel beside it. */
  name: string; does: string; group: (typeof BLOCK_GROUPS)[number]["id"]; symbol: string;
  color: "get" | "choose" | "make" | "ask" | "send" | "end";
  /** Runs the same way each time, or an agent does it. Left out where neither is so: a person decides, or it waits. */
  how?: "fixed" | "ai";
  /** What it hands on. */
  gives?: string;
  /** What a later step can fill in from it: what it made, and these parts of it. Left out when it hands nothing on. */
  hands?: string[];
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
const ALSO: Partial<Record<FlowStageKind, string[]>> = { sort: ["sort.answers"], choose: ["options"], email: ["email.body"], skill: ["instructions"] };

/** A kind left out here still works: it reads by its label, with a plain tile, under More. */
const STEP_BLOCKS: Partial<Record<FlowStageKind, StepBlock>> = {
  report: { name: "Look something up", does: "An agent looks into it and writes a report. Nothing is changed.",
    group: "get", color: "get", symbol: "magnifyingglass", how: "ai", gives: "Report",
    own: "instructions", say: [{ text: "Look into {instructions?something}" }] },
  tool: { name: "Use a connected app", does: "Uses one of this project’s connected apps, like Slack or Notion.",
    group: "get", color: "get", symbol: "square.grid.2x2.fill", how: "fixed", gives: "Answer",
    say: [{ text: "Use {tool.server?an app} to {tool.name?do something}" }] },
  request: { name: "Use a web address", does: "Gets something from a web address, or sends the details there, and keeps the answer.",
    group: "get", color: "get", symbol: "globe", how: "fixed", gives: "Answer", say: [
    { when: method("GET"), text: "Get what’s at {request.url?a web address}" },
    { when: method("DELETE"), text: "Delete what’s at {request.url?a web address}" },
    { text: "Send the details to {request.url?a web address}" }] },
  sort: { name: "Go different ways", does: "AI reads the request and picks the way it goes. When it isn’t sure, the request goes where you say.",
    group: "choose", color: "choose", symbol: "arrow.triangle.branch", how: "ai", gives: "Answer",
    say: [{ text: "Decide: {sort.question?which way to go}" }] },
  wait: { name: "Wait", does: "Waits for a reply, for a while, or for set hours, then goes on.",
    group: "choose", color: "choose", symbol: "clock.fill", gives: "Request", say: [
    { when: waits("time"), text: "Wait {wait.minutes?a while}" },
    { when: waits("hours"), text: "Wait until it’s between {wait.from} and {wait.to}" },
    { text: "Wait up to {wait.minutes?a while} for {wait.for=a reply}", gives: "Reply" }] },
  inbox: { name: "Hold for a person", does: "Requests wait here until a person moves them on.",
    group: "choose", color: "choose", symbol: "hand.raised.fill", gives: "Request",
    say: [{ text: "Hold until someone moves it on" }] },
  draft: { name: "Write something", does: "AI writes a reply, a summary or a note. Nothing is sent until a later block sends it.",
    group: "make", color: "make", symbol: "text.alignleft", how: "ai", gives: "Draft",
    own: "instructions", say: [{ text: "Write {instructions?something}" }] },
  task: { name: "Build something", does: "An agent does the work as a task, with your usual approvals and checks.",
    group: "make", color: "make", symbol: "hammer.fill", how: "ai", gives: "Result",
    own: "instructions", say: [{ text: "Build {instructions?something}" }] },
  subagent: { name: "Hand to a subagent", does: "One of your subagents reads the request and handles it within its rules.",
    group: "make", color: "make", symbol: "person.fill", how: "ai", gives: "Answer",
    say: [{ text: "{subagent?A subagent} handles it: {instructions?what to do}" }] },
  skill: { name: "Run a skill", does: "Claude asks what must be decided, or offers options, and a person answers.",
    group: "make", color: "make", symbol: "sparkles", how: "ai", gives: "Outputs",
    say: [{ text: "Run {skill.name?a skill}" }] },
  approval: { name: "Ask someone", does: "A person approves, or sends it back with a note.",
    group: "send", color: "ask", symbol: "person.fill.questionmark", gives: "Approval",
    named: "Ask {approver?someone}: {title}", say: [{ text: "Ask {approver?someone} to approve" }] },
  choose: { name: "Ask with buttons", does: "Shows the owner what was done, with a button for each answer.",
    group: "send", color: "ask", symbol: "hand.tap.fill", gives: "Answer",
    named: "Ask the owner: {title}", say: [{ text: "Ask the owner to choose {options?an answer}" }] },
  notify: { name: "Send a message", does: "Posts a message to the project’s chat.",
    group: "send", color: "send", symbol: "paperplane.fill", how: "fixed", gives: "Message",
    say: [{ text: "Post “{message?a message}” to the project’s chat" }] },
  email: { name: "Send an email", does: "Sends an email from your address.",
    group: "send", color: "send", symbol: "envelope.fill", how: "fixed", gives: "Email",
    say: [{ text: "Email {email.to?someone}: “{email.subject?no subject yet}”" }] },
  send: { name: "Send the result", does: "Sends the owner what the last step made, in their chat app.",
    group: "send", color: "send", symbol: "tray.and.arrow.up.fill", how: "fixed", gives: "Result",
    say: [{ text: "Send the owner what the last step made" }] },
  update: { name: "Reply where it came from", does: "Answers where the request came from: a comment on its issue, or a reply in its chat.",
    group: "send", color: "send", symbol: "arrowshape.turn.up.left.fill", how: "fixed", gives: "Reply", say: [
    { when: { path: "close", is: [true] }, text: "Reply where it came from: “{message?a message}” and {close=close it}" },
    { text: "Reply where it came from: “{message?a message}” and {close=leave it open}" }] },
  "pull-request": { name: "Open a pull request", does: "Opens a pull request for what was built and waits for its checks.",
    group: "more", color: "make", symbol: "arrow.triangle.pull", how: "fixed", gives: "Pull request", say: [
    { when: { path: "merge", is: ["squash", "merge", "rebase"] }, text: "Open a pull request and {merge=merge it} when its checks pass" },
    { text: "Open a pull request and {merge=leave merging to a person}" }] },
  check: { name: "Run a script", does: "Runs one of this project’s scripts. No AI.",
    group: "more", color: "get", symbol: "gearshape.fill", how: "fixed", gives: "Result",
    say: [{ text: "Run the {script?chosen} script" }] },
  done: { name: "Finish", does: "The end of the workflow.",
    group: "more", color: "end", symbol: "flag.fill", say: [{ text: "Finish" }] },
};

/** The words and icon of any kind, for a screen that shows a step and never its settings. */
export const stepBlockOf = (kind: FlowStageKind): Pick<StepBlock, "name" | "does" | "symbol" | "color"> =>
  STEP_BLOCKS[kind] ?? { name: FLOW_KIND_WORDS[kind].label, does: FLOW_KIND_WORDS[kind].about, symbol: "square.stack.fill", color: "end" };

/** A hint calls the other steps what the blocks are called. The apps have an Insert menu for the {{fill-ins}}. */
const blockHint = (hint: string, everyday: boolean) => hint
  .replace(/ ?(?:Use|Fill-ins include) \{\{.*/, everyday ? "" : " Insert adds the request, its details or what an earlier block made.").trim()
  .replace("the host. Fill-ins can", "the site’s address. What you insert can").replace("with fill-ins inside its strings", "with what you insert inside its quotes").replace("the note there ({{note}})", "the latest note there")
  .replace(/\bthe card\b/g, "the request").replace(/\ba “([^”]+)” step\b/g, (words, label: string) => {
  const kind = (Object.keys(STEP_BLOCKS) as FlowStageKind[]).find(one => FLOW_KIND_WORDS[one].label === label);
  const name = kind && STEP_BLOCKS[kind]?.name;
  return name ? `${/^[AEIOU]/.test(name) ? "an" : "a"} “${name}” block` : words;
});

/** A kind with its block. Settings its sentence doesn't name are for Details. */
export function withBlock<K extends { kind: FlowStageKind; fields: { path: string; hint?: string; advanced?: boolean }[] }>(kind: K): K & { block?: StepBlock } {
  const block = STEP_BLOCKS[kind.kind];
  if (!block) return kind;
  const said = [...block.say.map(one => one.text), block.named ?? ""].join().matchAll(/\{([a-zA-Z.]+)/g);
  const everyday = new Set([...[...said].map(one => one[1]), block.own, ...ALSO[kind.kind] ?? []]);
  const hands = STAGE_HANDOFFS[kind.kind] === null ? {} : { hands: stageFieldsOf(kind.kind) };
  return { ...kind, block: { ...block, ...hands }, fields: kind.fields.map(({ hint, ...field }) => {
    const said = hint && blockHint(hint, everyday.has(field.path));
    return { ...field, ...(said ? { hint: said } : {}), ...(everyday.has(field.path) ? {} : { advanced: true }) };
  }) };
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
    case "github": if (!["checks", "pulls", "issues"].includes(config.watch) || config.subject || config.textContains || config.exceptFrom || !["team","anyone"].includes(String(config.from)) || Array.isArray(config.from))
      return made(githubDescription(config), "bolt.fill", "GitHub event");
      return config.watch === "checks" ? made(`When checks fail on ${config.branch} in ${config.repo}`, "bolt.fill", "Failed check")
      : config.watch === "pulls" ? made(`When a pull request${about(config.label)} opens in ${config.repo}`, "bolt.fill", "Pull request")
      : made(`When an issue${about(config.label)} opens in ${config.repo}`, "bolt.fill", "Issue");
    case "linear": return made(`When a Linear issue${about(config.label)}${config.team === null ? "" : ` in ${config.team}`} ${config.state === null ? "arrives" : `moves to ${config.state}`}`, "bolt.fill", "Issue");
    case "flow": return made("When another workflow hands something on", "arrow.right.circle.fill", "Request");
    case "webhook": return made("When another app sends something", "bolt.fill", "Request");
    case "chat": return made(`When someone writes in ${CHAT_APP_NAMES[config.app]}`, "bubble.left.fill", "Message");
    case "email": return made(`When an email arrives${config.sender === null ? "" : ` from ${config.sender}`}${config.subject === null ? "" : ` about “${config.subject}”`}`, "envelope.fill", "Email");
  }
}

export function scheduleWords(text: string): string {
  const schedule = parseSchedule(text);
  if (schedule === null) return "On a schedule";
  if (schedule.kind === "every") {
    const [count, unit] = schedule.minutes % 1440 === 0 ? [schedule.minutes / 1440, "day"] : schedule.minutes % 60 === 0 ? [schedule.minutes / 60, "hour"] : [schedule.minutes, "minute"];
    return count === 1 ? "Every " + unit : `Every ${count} ${unit}s`;
  }
  const day = schedule.kind === "daily" ? "day" : schedule.kind === "weekdays" ? "weekday" : WEEKDAYS[schedule.day];
  return `Every ${day} at ${schedule.hhmm.replace(/^0/, "")}`;
}
