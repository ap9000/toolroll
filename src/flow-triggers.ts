import { pollExternalCommitments } from "./lead-commitments.js";
import { adapterPolicy } from "./server/route-policy.js";
import { viewerZone } from "./when.js";
import { bareInlineDocument } from "./server/bare-document.js";
import { html, htmlString, postForm, type Html } from "./html.js";
/**
 * Flow triggers (v82): what starts cards in a flow without someone adding
 * them by hand.
 *
 * - button   — a named button with questions; pressing it makes a card from the answers.
 * - schedule — a card on a schedule (every N minutes, daily, weekdays, weekly), or a standing order's task;
 *              v90: or a project script run on the schedule, each item it prints a card.
 * - github   — issues, pull requests, reviews, conflicts, CI, security alerts and deployments.
 * - linear   — Linear issues in a team, moving into a state, and/or with a label.
 * - flow     — another flow's cards reaching one of its zones.
 * - webhook  — anything that can post JSON to the trigger's secret address.
 * - email    — mail arriving in a folder of the account set up in Settings → Email (v89),
 *              read-only over IMAP; optionally only from some senders or with words in the subject.
 * - chat     — messages in a Slack, Discord or Teams channel (v89), connected from the
 *              channel itself (chat-inbox.ts), never from here.
 * - plane-review — every day at a set time (07:30 in the computer's time zone unless it says),
 *              the plane's last 24 hours read straight from the store (plane-review.ts): one card
 *              per distinct problem worth fixing, and the same problem on a later day joins its
 *              card while that card is still open. A clean day makes nothing. Waits only a person
 *              can end make no card; ones over three days are mentioned once in its summary line,
 *              linked to Needs you. Its row is kept as a
 *              'schedule' (the table's kinds are fixed); its settings say what it is.
 *
 * GitHub and Linear are checked by the worker's pass — `gh` and one HTTPS
 * request, never a model — or pushed to a secret webhook address when the
 * console has a public one. Either way one outside thing makes at most one
 * card; outside text is checked for keys before it becomes a card; GitHub
 * text from outside the team is left out unless the trigger says anyone;
 * and a card's work is an ordinary task under the usual approvals.
 */
import { z } from "zod";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { SecretStoreError, readHeldSecret, writeHeldSecret } from "./tool-secret-store.js";
import { join } from "node:path";
import type { Runner } from "./backend.js";
import { scanForSecrets } from "./evidence.js";
import { AGENT_CARD, flowCardText, flowDefinitionOf, type FlowAct } from "./flow-engine.js";
import { isDrafted, seesFlow } from "./flow-visible.js";
import { decidingAuthority } from "./flow-approved.js";
import { FlowContractError, type FlowDefinition } from "./flows.js";
import { identityOf, looksSecret, readDelivery, safeLink } from "./webhook-readers.js";
import { CARDS_PER_HOUR, countUnproven, HELD_AT_MOST, UNKNOWN_ADDRESS } from "./webhook-limits.js";
import { makesSecret, makeSecret, proveDelivery, secretShapeOk, SENDER_WORDS, WEBHOOK_SENDERS, type DistinctHeaders, type SigningSender, type WebhookSender } from "./webhook-signing.js";
import { parseContract, type ContractResult } from "./contracts/contract.js";
import { FLOW_ALIASES, FLOW_TRIGGER_KINDS, SECRETS_MAX, triggerConfigSchema, triggerInputSchema, type ChatApp, type FlowTriggerKind, type TriggerConfig, type TriggerInput } from "./contracts/flow.js";
import { describeSchedule, fileStandingOrder, firstFireAt, nextFireAt, parseSchedule, StandingOrderRefused, WEEKDAYS, type StandingOrder } from "./flow-schedule.js";
import { takeReply } from "./flow-replies.js";
import { mailboxAccess, mailCursorOf, mailCursorText, readThroughImap, type MailReader } from "./mailbox.js";
import type { CodeResult } from "./flow-code.js";
import { heldUntil, whileHeld } from "./flow-hold.js";
import { readFlowSecrets } from "./flow-secrets.js";
import { prepareUnattendedCandidates, grantSignsScriptOf, scriptProvenanceOf, scriptRanDigestOf } from "./flow-unattended.js";
import { tmpdir } from "node:os";
import type { FlowCardSource, FlowReceipt, FlowRow, FlowTriggerRow, FlowWords, Store } from "./store.js";
import { envValue } from "./names.js";
import { recordBranchCheckRun, unprovenNoticeRuns } from "./tidy.js";
import { linearLabelNames, readFormSubmission, readGithubEvent, readGithubIssue, readGithubIssueEventList, readGithubIssueList, readGithubRun, readGithubRunList, readInboundMail, readLinearAnswer, readLinearEvent, readLinearIssue, readWebhookPayload } from "./contracts/trigger-payloads.js";
import { isRecord } from "./is-record.js";
import { githubRepoOf as githubFromRemote } from "./github-import.js";
import { followedSource, keepTaskOrigin } from "./task-source.js";
import { workSourceOf } from "./recipe-origin.js";

/** What a button asks when nobody wrote its questions. */
const BUTTON_QUESTIONS = ["What needs doing?", "Details"] as const;

export { FLOW_TRIGGER_KINDS };
export type { ChatApp, FlowTriggerKind, TriggerConfig, TriggerInput };
export const CHAT_APP_NAMES: Record<ChatApp, string> = { slack: "Slack", discord: "Discord", teams: "Teams", telegram: "Telegram" };

/** What each kind is called on the canvas. */
export const FLOW_TRIGGER_WORDS: Record<FlowTriggerKind, string> = {
  button: "Button", schedule: "Schedule", github: "GitHub", linear: "Linear", flow: "Another flow", webhook: "Webhook", email: "Email inbox", chat: "Chat channel", "plane-review": "Plane review",
};

/** How often the worker checks GitHub and Linear, and how it backs off when they don't answer. */
const POLL_EVERY_MS = 2 * 60_000;
const BACKOFF_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000];
/** At most this many cards from one check or one delivery; the rest wait for the next. */
const CARDS_PER_CHECK = 10;
const HOOK_BYTES = 1_000_000;
/** Authors GitHub says have write access to the repository. */
const TEAM = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

// ------------------------------------------------------------ the terms

const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/;

/**
 * A trigger's settings read by their one schema (`label: required`, `unknown key 'flows'`). A setting given as null is
 * left out, and a button's blank question lines are dropped, as every release has read them. Then what the schema can't
 * say, named by its path: no hidden characters and nothing that looks like a key, anywhere in the settings.
 */
export function readTriggerSettings(raw: unknown): ContractResult<TriggerInput> {
  const body = isRecord(raw) ? Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== null).map(([key, value]) =>
    [key, key === "questions" && Array.isArray(value) ? value.filter(one => typeof one !== "string" || one.trim() !== "") : value])) : raw;
  const read = parseContract(triggerInputSchema, body, FLOW_ALIASES);
  if (!read.ok) return read;
  for (const [key, value] of Object.entries(read.value)) {
    for (const [n, one] of (Array.isArray(value) ? value : [value]).entries()) {
      if (typeof one !== "string") continue;
      const path = Array.isArray(value) ? `${key}[${n}]` : key;
      if (HIDDEN.test(one)) return { ok: false, issues: [{ path, kind: "bad-value", line: `${path}: can't contain hidden characters` }] };
      if (scanForSecrets(one).length > 0) return { ok: false, issues: [{ path, kind: "bad-value", line: `${path}: looks like a key or password; keys never go in a trigger's settings` }] };
    }
  }
  return read;
}

/** A schedule said in words ("every 2 hours", "daily 09:00 Europe/London", "monday 09:00") or in its stored form ("daily:09:00"). */
export function scheduleFromWords(text: string): string | null {
  const raw = text.trim().replace(/\s+/g, " ");
  if (parseSchedule(raw) !== null) return raw;
  const zone = (value: string | undefined) => value === undefined || /^utc$/i.test(value) ? "" : `@${value}`;
  const pad = (hour: string) => hour.padStart(2, "0");
  let match = /^every (\d{1,5}) ?(minutes?|mins?|m|hours?|hrs?|h|days?|d)$/i.exec(raw);
  if (match !== null) {
    const n = Number(match[1]), unit = match[2]!.toLowerCase()[0];
    const text = `every:${unit === "m" ? n : unit === "h" ? n * 60 : n * 1440}`;
    return parseSchedule(text) === null ? null : text;
  }
  match = /^(?:every day|daily)(?: at)? (\d{1,2}):(\d{2})(?: (\S+))?$/i.exec(raw);
  if (match !== null) {
    const text = `daily:${pad(match[1]!)}:${match[2]}${zone(match[3])}`;
    return parseSchedule(text) === null ? null : text;
  }
  match = /^(?:every )?(?:weekdays?|weekday mornings?)(?: at)? (\d{1,2}):(\d{2})(?: (\S+))?$/i.exec(raw);
  if (match !== null) {
    const text = `weekdays:${pad(match[1]!)}:${match[2]}${zone(match[3])}`;
    return parseSchedule(text) === null ? null : text;
  }
  match = /^(?:every |weekly on |weekly |on )?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)s?(?: at)? (\d{1,2}):(\d{2})(?: (\S+))?$/i.exec(raw);
  if (match !== null) {
    const day = WEEKDAYS.findIndex(one => one.toLowerCase() === match![1]!.toLowerCase());
    const text = `weekly:${day}:${pad(match[2]!)}:${match[3]}${zone(match[4])}`;
    return parseSchedule(text) === null ? null : text;
  }
  return null;
}

/** Only the remote recorded on admission can supply a project's GitHub identity. */
export function githubRepoOf(store: Store, repo: string): string | null {
  return githubFromRemote(store.projectRemote(repo));
}

/** A trigger's settings, checked whole against the flow it starts cards in (readTriggerSettings, then the flow, its zones,
 * the project's scripts and the schedule). Throws FlowContractError, each line naming its setting. */
export function validateTriggerConfig(raw: unknown, context: { store: Store; flow: Pick<FlowRow, "id" | "repo">; definition: FlowDefinition; actor: string }): TriggerConfig {
  if (context.definition.dynamic) throw Error("This workflow covers one request.");
  // Connecting a channel proves it's one the person is in: it happens in the channel, not here.
  if (isRecord(raw) && raw["kind"] === "chat") throw new FlowContractError([`kind: connect a chat channel from the channel itself: where Toolroll is in Slack, Discord, Teams or a Telegram group, send “flow ${context.flow.id}”`]);
  // The reviewed daily start carries its time zone. Revalidate that value without consulting the viewer.
  if (isRecord(raw) && raw["kind"] === "plane-review" && "schedule" in raw) {
    const saved = triggerConfigSchema.safeParse(raw);
    if (saved.success && saved.data.kind === "plane-review") {
      const when = parseSchedule(saved.data.schedule);
      if (when?.kind === "daily") raw = { kind: "plane-review", zone: saved.data.zone, at: when.hhmm, timeZone: when.timezone ?? "UTC" };
    }
  }
  const read = readTriggerSettings(raw);
  if (!read.ok) throw new FlowContractError(read.issues.map(one => one.line));
  const input = read.value;
  const refuse = (path: string, what: string): never => { throw new FlowContractError([`${path}: ${what}`]); };
  /** A setting's words, trimmed; blank is left out. */
  const said = (value: string | undefined): string | null => value === undefined || value.trim() === "" ? null : value.trim();
  const named = said(input.zone);
  const zoneStage = named === null ? null : context.definition.stages.find(one => one.id === named) ?? context.definition.stages.find(one => one.title.toLowerCase() === named.toLowerCase());
  if (named !== null && zoneStage === undefined) refuse("zone", `this flow has no zone called ${named}`);
  const zone = zoneStage?.id ?? null;
  switch (input.kind) {
    case "button": {
      const label = said(input.label) ?? refuse("label", "required");
      const questions = (Array.isArray(input.questions) ? input.questions : typeof input.questions === "string" ? input.questions.split("\n") : []).map(one => one.trim()).filter(one => one !== "");
      if (questions.length > 6) refuse("questions", "at most 6 items");
      questions.forEach((question, n) => { if (question.length > 80) refuse(`questions[${n}]`, "at most 80 characters"); });
      return { kind: "button", label, questions: questions.length === 0 ? [...BUTTON_QUESTIONS] : questions, zone };
    }
    case "schedule": {
      const said_ = said(input.schedule) ?? refuse("schedule", "required");
      const schedule = scheduleFromWords(said_) ?? refuse("schedule", "say it like “every 2 hours”, “daily 09:00 Europe/London”, “weekdays 09:00” or “monday 09:00”");
      // A script on a schedule (v90): each item it prints becomes a card.
      const script = said(input.script);
      if (script !== null) {
        if (context.store.flowScript(context.flow.repo, script) === null) refuse("script", `there's no script called ${script} in this project; make it on the flow's Scripts panel first`);
        const secrets = input.secrets === undefined ? [] : Array.isArray(input.secrets) ? input.secrets : input.secrets.split(/[\s,]+/).filter(one => one !== "");
        if (secrets.length > SECRETS_MAX || secrets.some(one => !/^[A-Z][A-Z0-9_]{0,39}$/.test(one))) refuse("secrets", "name up to 10 saved secrets in capitals, like API_TOKEN");
        return { kind: "schedule", schedule, title: `Items from ${script}`, description: null, zone, script, ...(secrets.length === 0 ? {} : { secrets: [...new Set(secrets)] }) };
      }
      return { kind: "schedule", schedule, title: said(input.title) ?? refuse("title", "required"), description: said(input.description), zone };
    }
    case "github": {
      const repo = said(input.repo) ?? githubRepoOf(context.store, context.flow.repo);
      if (repo === null || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || repo.split("/").some(part => part === "." || part === "..")) refuse("repo", "name the GitHub repository as owner/name");
      const watch = input.watch ?? "issues";
      const machine = ["ci_failed", "security_alert", "deploy_finished"].includes(watch);
      if ((machine || watch === "review_comment") && said(input.label)) refuse("label", "this event has no labels");
      if (watch === "review_comment" && input.from === "anyone") refuse("from", "review comments require write access");
      const label = watch === "checks" ? null : said(input.label);
      const branch = watch === "checks" ? said(input.branch) ?? "main" : watch === "ci_failed" ? said(input.branch) : null;
      if (branch !== null && !/^[A-Za-z0-9._/-]+$/.test(branch)) refuse("branch", "that branch name isn't valid");
      return { kind: "github", repo: repo!, watch, label, branch, from: input.from ?? "team",
        ...(input.exceptFrom !== undefined && { exceptFrom: input.exceptFrom }), ...(input.textContains && { textContains: input.textContains }),
        ...(input.subject && { subject: input.subject }), delivery: input.delivery ?? "poll", zone };
    }
    case "linear": {
      const team = said(input.team), state = said(input.state), label = said(input.label);
      if (team !== null && !/^[A-Za-z0-9]+$/.test(team)) refuse("team", "a Linear team is its short key, like ENG");
      if (team === null && label === null) refuse("team", "name a Linear team or a label, so the trigger doesn't take every issue in the workspace");
      return { kind: "linear", team: team?.toUpperCase() ?? null, state, label, delivery: input.delivery ?? "poll", zone };
    }
    case "flow": {
      const flow = context.store.getFlow(input.flow);
      const sourceDefinition = flow === null ? null : flowDefinitionOf(flow);
      if (flow === null || flow.state !== "active" || sourceDefinition === null || !context.store.accountCanAccess(context.actor, flow.repo) || !seesFlow(flow, context.actor)) return refuse("flow", "choose another flow in your projects");
      if (flow.id === context.flow.id) refuse("flow", "a flow can't start cards in itself; move them with a zone's next step instead");
      const when = said(input.when);
      const stage = when === null ? sourceDefinition.stages.find(one => one.kind === "done") : sourceDefinition.stages.find(one => one.id === when) ?? sourceDefinition.stages.find(one => one.title.toLowerCase() === when.toLowerCase());
      if (stage === undefined) return refuse("when", `${flow.name} has no zone called ${when ?? "Done"}`);
      return { kind: "flow", flow: flow.id, when: stage.id, zone };
    }
    case "webhook":
    {
      // v126: Sentry and Vercel deliveries are read by their own readers, scoped by project (and Vercel's by team); the
      // others pick their fields from the JSON by dot-paths. A setting that the sender doesn't read is refused, not kept.
      const sender = input.sender ?? "none";
      const provider = sender === "sentry" || sender === "vercel";
      const project = said(input.project), team = said(input.team), idField = said(input.idField), urlField = said(input.urlField);
      const titleField = said(input.titleField), bodyField = said(input.bodyField);
      if (provider) {
        for (const [path, value] of [["titleField", titleField], ["bodyField", bodyField], ["idField", idField], ["urlField", urlField]] as const) {
          if (value !== null) refuse(path, `${SENDER_WORDS[sender]} deliveries are read by Toolroll's own ${SENDER_WORDS[sender]} reader; leave it out`);
        }
      } else if (project !== null) refuse("project", "only a Sentry or Vercel webhook is scoped to a project");
      if (team !== null && sender !== "vercel") refuse("team", "only a Vercel webhook is scoped to a team");
      for (const [path, value] of [["titleField", titleField], ["bodyField", bodyField], ["idField", idField], ["urlField", urlField]] as const) {
        if (value !== null && !/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/.test(value)) refuse(path, "a dot-path like data.issue.id");
      }
      return { kind: "webhook", title: said(input.title) ?? "Webhook", titleField, bodyField, sender, project, team, idField, urlField, zone };
    }
    case "plane-review": {
      const at = said(input.at) ?? "07:30";
      const clock = /^(\d{1,2}):(\d{2})$/.exec(at);
      const zoneName = said(input.timeZone) ?? viewerZone();
      const schedule = clock === null ? null : scheduleFromWords(`daily ${clock[1]}:${clock[2]} ${zoneName}`);
      if (schedule === null) return refuse("at", "say the time it reviews the day as HH:MM, like 07:30, and a time zone like Europe/London");
      return { kind: "plane-review", schedule, zone };
    }
    case "email": {
      const folder = said(input.folder) ?? "INBOX";
      const sender = said(input.sender);
      if (sender !== null && sendersOf(sender).length === 0) refuse("sender", "say whom mail comes from as addresses or domains, like priya@example.com or example.com");
      return { kind: "email", folder: /^inbox$/i.test(folder) ? "INBOX" : folder, sender: sender === null ? null : sendersOf(sender).join(", "), subject: said(input.subject), zone };
    }
  }
}

/** Addresses and domains from "priya@example.com, @shop.com, example.org". */
function sendersOf(text: string): string[] {
  return [...new Set(text.split(/[\s,;]+/).map(one => one.trim().toLowerCase().replace(/^@/, "")).filter(one => /^([a-z0-9._%+-]+@)?[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(one)))].slice(0, 20);
}

/** Whether an email is one this trigger takes: from a named sender (or domain), with the words in its subject. */
function mailMatches(config: Extract<TriggerConfig, { kind: "email" }>, mail: { from: string; subject: string }): boolean {
  const from = mail.from.toLowerCase();
  const senders = config.sender === null ? [] : sendersOf(config.sender);
  if (senders.length > 0 && !senders.some(one => one.includes("@") ? from === one : from.endsWith(`@${one}`) || from.endsWith(`.${one}`))) return false;
  return config.subject === null || mail.subject.toLowerCase().includes(config.subject.toLowerCase());
}

/** The workflow a trigger follows, for words this person reads: one they may not see goes unnamed, like one that is gone. */
function followedFlow(store: Store, id: number, viewer: string | null): FlowRow | null {
  const flow = store.getFlow(id);
  return flow !== null && seesFlow(flow, viewer) ? flow : null;
}

/** The trigger in the words the canvas and its cards use. */
export function describeTrigger(config: TriggerConfig, store: Store, viewer: string | null = null): string {
  const way = (delivery: "poll" | "webhook") => delivery === "poll" ? " (checked every 2 minutes)" : " (sent to its webhook address)";
  switch (config.kind) {
    case "button": return `The “${config.label}” button asks: ${config.questions.join(" · ")}`;
    case "schedule": {
      const schedule = parseSchedule(config.schedule);
      const when = schedule === null ? config.schedule : describeSchedule(schedule);
      // Its limits and terms are said once, in "What each run files" (describeStandingOrder).
      if (config.order !== undefined) return `${when.charAt(0).toUpperCase()}${when.slice(1)}: files the task “${config.title}”`;
      return config.script !== undefined ? `${when.charAt(0).toUpperCase()}${when.slice(1)}: runs the ${config.script} script, and each item it prints becomes a card` : `${when.charAt(0).toUpperCase()}${when.slice(1)}: “${config.title}”`;
    }
    case "github": return githubDescription(config) + way(config.delivery);
    case "linear":
      return `Linear issues${config.team === null ? "" : ` in ${config.team}`}${config.state === null ? "" : ` that move to ${config.state}`}${config.label === null ? "" : ` labeled ${config.label}`}${way(config.delivery)}`;
    case "flow": {
      const flow = followedFlow(store, config.flow, viewer);
      const zone = flow === null ? null : flowDefinitionOf(flow)?.stages.find(one => one.id === config.when)?.title ?? null;
      return `Runs reaching ${zone ?? "the end"} in ${flow?.name ?? "another workflow"}`;
    }
    case "webhook": return webhookWords(config);
    case "chat": return `New messages in ${CHAT_APP_NAMES[config.app]} channel ${config.chat} (workspace ${config.installation}). Replies join the discussion.`;
    case "plane-review": {
      const schedule = parseSchedule(config.schedule);
      return `Every day at ${schedule !== null && schedule.kind !== "every" ? schedule.hhmm : config.schedule}: reviews the last 24 hours of runs, tasks, sign-ins, chat, integrations and checks, and makes a card for each problem worth fixing (time zone: ${schedule && schedule.kind !== "every" ? schedule.timezone ?? "UTC" : "UTC"})`;
    }
    case "email": return `Email arriving in ${config.folder === "INBOX" ? "the inbox" : config.folder}${config.sender === null ? "" : ` from ${config.sender}`}${config.subject === null ? "" : ` with “${config.subject}” in the subject`} (checked every 2 minutes)`;
  }
}

/** The trigger in two short lines for the canvas: what it is, and the one detail that tells it apart. */
export function triggerHeadline(config: TriggerConfig, store: Store, viewer: string | null = null): { name: string; detail: string } {
  switch (config.kind) {
    case "button": return { name: config.label, detail: `Asks ${config.questions.length} question${config.questions.length === 1 ? "" : "s"}` };
    case "schedule": {
      const schedule = parseSchedule(config.schedule);
      const when = schedule === null ? config.schedule : schedule.kind === "every" ? describeSchedule(schedule) : `${schedule.kind === "daily" ? "daily" : schedule.kind === "weekdays" ? "weekdays" : `${WEEKDAYS[schedule.day]}s`} at ${schedule.hhmm}`;
      return { name: `${when.charAt(0).toUpperCase()}${when.slice(1)}`, detail: config.script !== undefined ? `Runs ${config.script}` : config.order !== undefined ? `Files “${config.title}”` : `“${config.title}”` };
    }
    case "github": if (lifecycle(config.watch)) return { name: watchNames[config.watch], detail: githubDescription(config) };
      return { name: config.watch === "checks" ? `Failed checks on ${config.branch}` : config.watch === "pulls" ? `New pull requests${config.label === null ? "" : ` labeled ${config.label}`}` : config.label === null ? "New issues" : `Issues labeled ${config.label}`, detail: `GitHub · ${config.repo}` };
    case "linear": return { name: `Linear${config.team === null ? "" : ` ${config.team}`}${config.state === null ? "" : ` → ${config.state}`}`, detail: config.label === null ? "Linear issues" : `Labeled ${config.label}` };
    case "flow": {
      const flow = followedFlow(store, config.flow, viewer);
      return { name: `From ${flow?.name ?? "another flow"}`, detail: `When a card reaches ${flow === null ? "the end" : flowDefinitionOf(flow)?.stages.find(one => one.id === config.when)?.title ?? "the end"}` };
    }
    case "webhook": return { name: senderOf(config) === "sentry" ? "Sentry" : senderOf(config) === "vercel" ? "Vercel" : "Webhook", detail: webhookWords(config) };
    case "chat": return { name: `${CHAT_APP_NAMES[config.app]} channel`, detail: "Each message is a card" };
    case "plane-review": {
      const schedule = parseSchedule(config.schedule);
      return { name: `Plane review at ${schedule !== null && schedule.kind !== "every" ? schedule.hhmm : "a set time"}`, detail: "Problems from the last 24 hours" };
    }
    case "email": return { name: config.folder === "INBOX" ? "New email" : `New email in ${config.folder}`, detail: config.sender !== null ? `From ${config.sender}` : config.subject !== null ? `Subject has “${config.subject}”` : "Email inbox" };
  }
}

export function triggerConfigOf(trigger: FlowTriggerRow): TriggerConfig | null { return triggerConfigFrom(trigger.configJson); }
export function triggerConfigFrom(configJson: string): TriggerConfig | null {
  let raw: unknown;
  try { raw = JSON.parse(configJson); } catch { return null; }
  const read = readTriggerConfig(raw);
  return read.ok ? read.value : null;
}

/** What a saved trigger leaves out, it had as these (every release has saved them whole; a hand-made row may not). */
const SAVED_DEFAULTS: Partial<Record<FlowTriggerKind, Record<string, unknown>>> = {
  button: { questions: [...BUTTON_QUESTIONS] }, schedule: { description: null }, github: { label: null, branch: null, from: "team", delivery: "poll" },
  linear: { team: null, state: null, label: null, delivery: "poll" }, webhook: { title: "Webhook", titleField: null, bodyField: null, sender: "none", project: null, team: null, idField: null, urlField: null }, email: { folder: "INBOX", sender: null, subject: null },
};

/** A saved trigger's config (`configJson`, which carries no version) read by its one schema, what it leaves out filled. */
export function readTriggerConfig(raw: unknown): ContractResult<TriggerConfig> {
  const kind = isRecord(raw) ? raw["kind"] : undefined;
  const body = isRecord(raw) ? { zone: null, ...SAVED_DEFAULTS[kind as FlowTriggerKind], ...raw } : raw;
  return parseContract(triggerConfigSchema, body);
}

/** v126: what a webhook trigger takes, in words: what its sender sends it, or anything posted when it's unsigned. */
function webhookWords(config: Extract<TriggerConfig, { kind: "webhook" }>): string {
  const sender = senderOf(config);
  const scope = config.project == null ? "" : ` from ${config.project}`;
  return sender === "sentry" ? `Sentry issue alerts and new issues${scope}` : sender === "vercel" ? `Failed Vercel deployments${scope}`
    : sender === "none" ? "Anything posted to its webhook address" : `Requests signed ${sender === "standard" ? "the Standard Webhooks way" : "GitHub-style"} to its webhook address`;
}

/** v126: who signs a webhook trigger's deliveries; one saved before senders were chosen is unsigned. */
export const senderOf = (config: Extract<TriggerConfig, { kind: "webhook" }>): WebhookSender => config.sender ?? "none";

/** Whether this trigger takes deliveries at a secret address rather than being checked. */
/** Whether a raw trigger the caller is about to add would take deliveries (an address): read leniently, before validation. */
export function rawTakesDeliveries(raw: unknown): boolean {
  if (raw === null || typeof raw !== "object") return false;
  const one = raw as Record<string, unknown>;
  return one["kind"] === "webhook" || ((one["kind"] === "github" || one["kind"] === "linear") && one["delivery"] === "webhook");
}

/** Whether a trigger brings in items from anyone (chat-management.md §0a.3): GitHub issues or pull requests from anyone,
 * or mail from any sender. A widening: it takes a person's password, on every road that adds one. */
function admitsAnyone(config: TriggerConfig): boolean {
  return (config.kind === "github" && config.from === "anyone") || (config.kind === "email" && config.sender === null);
}

/** The same, read leniently from a raw trigger before validation (so the form can ask for the password first). */
export function rawAdmitsAnyone(raw: unknown): boolean {
  if (raw === null || typeof raw !== "object") return false;
  const one = raw as Record<string, unknown>;
  return (one["kind"] === "github" && one["from"] === "anyone") || (one["kind"] === "email" && (typeof one["sender"] !== "string" || one["sender"].trim() === ""));
}

export function takesDeliveries(config: TriggerConfig): boolean {
  return config.kind === "webhook" || ((config.kind === "github" || config.kind === "linear") && config.delivery === "webhook");
}

// ------------------------------------------------------ secrets on disk

const hookHash = (token: string) => createHash("sha256").update(token).digest("hex");
/**
 * A webhook's signing secret: kept by Toolroll (tool-secret-store.ts) as `flow-hook.<trigger>`, in a file of that name
 * before. v126: each secret has its own address, named by an id made for the one change that writes it, so no two
 * changes ever write the same place; the trigger points at it (flow_trigger.hook_credential) only once it is whole.
 * "legacy" is the address every secret saved before v126 has, so those keep authenticating with nothing moved; ""
 * (or an id that isn't one) has no address at all.
 */
const hookSecret = (trigger: number, credential: string) => credential === "legacy"
  ? { name: `flow-hook.${trigger}`, file: ["flow-hooks", `${trigger}.json`] }
  : /^[0-9a-f]{32}$/.test(credential) ? { name: `flow-hook.${trigger}.${credential}`, file: ["flow-hooks", `${trigger}.${credential}.json`] } : null;

/** A webhook's signing secret (made here, or pasted from its sender). In the keychain (or an owner-only file where there's none), never a column. */
export function saveHookSecret(dir: string, trigger: number, secret: string, credential = "legacy"): void {
  const held = hookSecret(trigger, credential);
  if (held === null) throw new Error("not a credential id");
  writeHeldSecret(dir, held.name, held.file, `${JSON.stringify({ secret })}\n`);
}
/** Exactly this credential's secret, or null: never another's. */
export function readHookSecret(dir: string, trigger: number, credential = "legacy"): string | null {
  const held = hookSecret(trigger, credential);
  if (held === null) return null;
  try { const parsed = JSON.parse(readHeldSecret(dir, held.name, held.file) ?? "null") as { secret?: unknown } | null; return typeof parsed?.secret === "string" && parsed.secret !== "" ? parsed.secret : null; } catch { return null; }
}
/** Cleanup only: a secret no trigger points at is never read, whether or not its file is gone. */
function dropHookSecret(dir: string, trigger: number, credential: string): void {
  const held = hookSecret(trigger, credential);
  if (held === null) return;
  try { writeHeldSecret(dir, held.name, held.file, null); } catch { /* never read: nothing points at it */ }
}

const LINEAR = { name: "linear-key", file: ["linear-key"] };
/** The Linear API key the worker checks Linear with: the environment, or kept by Toolroll (the keychain, or an owner-only file beside the database). */
export function readLinearKey(dir: string | null): string | null {
  const env = envValue(process.env, "LINEAR_KEY")?.trim();
  if (env) return env;
  if (dir === null) return null;
  try { const key = (readHeldSecret(dir, LINEAR.name, LINEAR.file) ?? "").trim(); return key === "" ? null : key; } catch { return null; }
}
export function saveLinearKey(dir: string, key: string): { ok: true } | { ok: false; message: string } {
  const clean = key.trim();
  if (!/^lin_(api|oauth)_[A-Za-z0-9]{20,}$/.test(clean)) return { ok: false, message: "That doesn't look like a Linear API key. Copy it from Linear → Settings → Security & access → Personal API keys." };
  try { writeHeldSecret(dir, LINEAR.name, LINEAR.file, `${clean}\n`); } catch (error) { return { ok: false, message: error instanceof SecretStoreError ? error.message : "The key couldn't be saved." }; }
  return { ok: true };
}
export function removeLinearKey(dir: string): void { writeHeldSecret(dir, LINEAR.name, LINEAR.file, null); }

const HOOKS_FILE = "hooks-url";
/** The public address webhooks reach this console at (a reverse proxy such as Caddy, exposing /hooks/ only). */
export function readHooksBase(dir: string | null): string | null {
  if (dir === null) return null;
  try { const base = readFileSync(join(dir, HOOKS_FILE), "utf8").trim(); return base === "" ? null : base; } catch { return null; }
}
export function saveHooksBase(dir: string, value: string): { ok: true; base: string | null } | { ok: false; message: string } {
  const clean = value.trim().replace(/\/+$/, "");
  if (clean === "") { rmSync(join(dir, HOOKS_FILE), { force: true }); return { ok: true, base: null }; }
  let url: URL;
  try { url = new URL(clean); } catch { return { ok: false, message: "Give the address as https://your-domain." }; }
  if (url.protocol !== "https:" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") return { ok: false, message: "Give the address as https://your-domain, without a path's query or a password." };
  writeFileSync(join(dir, HOOKS_FILE), `${url.origin}${url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "")}\n`, { mode: 0o600 });
  return { ok: true, base: readHooksBase(dir) };
}
export const HOOK_PATH = "/hooks/flow/";

// ------------------------------------------------------------- setting up

type TriggerReveal = { path: string; address: string | null; secret: string | null };
export type TriggerMade = { ok: true; id: number; said: string; reveal: TriggerReveal | null } | { ok: false; message: string };

/** Add a trigger to a flow. A webhook trigger's address (and GitHub's signing secret) is returned once and never stored readable. */
/**
 * `ingress: "proved"`: the caller proved a password typed now (a credential act, docs/plans/passwordless.md) — only then
 * may a trigger that takes deliveries be made with an address. Without it a webhook is made with none (its panel's
 * set-up, which asks for the password, makes one), and GitHub/Linear webhook delivery is refused.
 */
export function addFlowTriggerTo(store: Store, flow: FlowRow, raw: unknown, actor: string, now: Date, dir: string | null, options: { shown?: boolean; ingress?: "proved";
  /** The person proved themselves for this act (a password, or a session under Passwordless): a trigger that admits
   * anyone is added only then. */
  widening?: "proved";
  /** Whose words a schedule's title and details, or a button's questions, are (store.ts keepFlowWords). Left out, an agent's or a remote session's when it is one. */
  words?: FlowWords } = {}): TriggerMade {
  const definition = flowDefinitionOf(flow);
  if (definition === null || flow.state !== "active") return { ok: false, message: "This flow can't take triggers right now." };
  let config: TriggerConfig;
  try { config = validateTriggerConfig(raw, { store, flow, definition, actor }); } catch (error) { return { ok: false, message: error instanceof Error ? error.message : "That trigger isn't valid." }; }
  if (takesDeliveries(config) && dir === null) return { ok: false, message: "Webhook addresses are set up on the console." };
  if (takesDeliveries(config) && config.kind !== "webhook" && options.ingress !== "proved") return { ok: false, message: "Webhook delivery is set up on the flow's trigger panel, with your password." };
  // Items from anyone come in only on a person's proof (chat-management.md §0a.3): never from a card, an import or a template alone.
  if (admitsAnyone(config) && options.ingress !== "proved" && options.widening !== "proved") return { ok: false, message: "A trigger that brings in items from anyone takes your password. Add it on the flow's Triggers panel." };
  // v126: a webhook made where no one is shown its address (the gallery, an import) is made with none: its first
  // set-up or New address makes one and shows it. A webhook made on its panel is shown its address now.
  const token = takesDeliveries(config) && options.ingress === "proved" && (options.shown !== false || config.kind !== "webhook") ? randomBytes(24).toString("base64url") : null;
  const schedule = config.kind === "schedule" || config.kind === "plane-review" ? parseSchedule(config.schedule) : null;
  const id = store.addFlowTrigger({
    // The table's kinds were fixed before plane reviews: one is kept as the daily schedule it is.
    flow: flow.id, kind: config.kind === "plane-review" ? "schedule" : config.kind, configJson: JSON.stringify(config), hookHash: token === null ? null : hookHash(token),
    // Only what happens from now on: never the backlog of issues, runs or finished cards.
    cursor: config.kind === "flow" ? String(store.latestFlowEvent()) : config.kind === "github" || config.kind === "linear" ? now.toISOString() : null,
    // Email: the first check notes where the mailbox stands (no cursor yet), so only mail after this becomes cards.
    nextAt: schedule !== null ? firstFireAt(schedule, now) : polled(config) ? now.toISOString() : null,
    by: actor,
  }, now);
  // A schedule's words and a button's questions become its cards'. Every other start brings none, or outside ones each card keeps.
  if (config.kind === "schedule" && config.script === undefined || config.kind === "button" && config.questions.join("\n") !== BUTTON_QUESTIONS.join("\n")) store.keepFlowWords(flow.id, options.words, now);
  let secret: string | null = null;
  if (config.kind === "github" && config.delivery === "webhook") { secret = randomBytes(24).toString("hex"); saveHookSecret(dir!, id, secret); }
  // v126: a webhook starts with no secret at all (not the legacy address): it is set up on its panel, never here.
  if (config.kind === "webhook") store.swapFlowHookCredential(id, { credential: "legacy", configJson: JSON.stringify(config), hookHash: token === null ? null : hookHash(token) }, { credential: "" }, null, now);
  const reveal = token === null ? null : { path: `${HOOK_PATH}${token}`, address: dir === null || readHooksBase(dir) === null ? null : `${readHooksBase(dir)}${HOOK_PATH}${token}`, secret };
  return { ok: true, id, said: token === null ? "Trigger added." : "Trigger added. Copy its address now; it isn't shown again.", reveal };
}

/** A new secret address for a webhook trigger (the old one stops working at once). */
export function renewFlowHook(store: Store, trigger: FlowTriggerRow, now: Date, dir: string): TriggerMade {
  const config = triggerConfigOf(trigger);
  if (config === null || !takesDeliveries(config) || trigger.state === "removed") return { ok: false, message: "That trigger has no webhook address." };
  const token = randomBytes(24).toString("base64url");
  let secret: string | null = null;
  // GitHub's own trigger gets a new secret with its new address (as it always has); a webhook keeps its secret. Either
  // way the address moves in one conditional write with the secret it is proven by, from the pair read here: a renewal
  // that fails (or loses to another) leaves the working address and its secret exactly as they were.
  if (config.kind === "github") {
    secret = randomBytes(24).toString("hex");
    const saved = nextHookCredential(store, trigger, secret, null, now, dir, hookHash(token));
    if (!saved.ok) return saved;
  } else if (!store.swapFlowHookCredential(trigger.id, { credential: trigger.hookCredential, configJson: trigger.configJson, hookHash: trigger.hookHash }, { credential: trigger.hookCredential, hookHash: hookHash(token) }, null, now)) {
    return { ok: false, message: "That trigger changed meanwhile. Open it again." };
  }
  const base = readHooksBase(dir);
  return { ok: true, id: trigger.id, said: "New address made; the old one no longer works. Copy it now; it isn't shown again.", reveal: { path: `${HOOK_PATH}${token}`, address: base === null ? null : `${base}${HOOK_PATH}${token}`, secret } };
}

/**
 * Pause a trigger, or turn it on again. A schedule whose time passed while it was off, or that never had one (a routine
 * moved to a flow while it waited for approval, v115), counts from now, as a new schedule does: turning it on runs nothing.
 */
export function setFlowTriggerOn(store: Store, trigger: FlowTriggerRow, on: boolean, now: Date, by?: string): void {
  const config = on && (trigger.nextAt === null || Date.parse(trigger.nextAt) <= now.getTime()) ? triggerConfigOf(trigger) : null;
  const schedule = config !== null && (config.kind === "schedule" || config.kind === "plane-review") ? parseSchedule(config.schedule) : null;
  store.updateFlowTrigger(trigger.id, { state: on ? "active" : "paused", ...(schedule === null ? {} : { nextAt: firstFireAt(schedule, now) }) }, now, by);
}

export function removeFlowTrigger(store: Store, trigger: FlowTriggerRow, now: Date, dir: string | null, by?: string): void {
  store.updateFlowTrigger(trigger.id, { state: "removed", hookHash: null }, now, by);
  if (dir !== null) dropHookSecret(dir, trigger.id, trigger.hookCredential);
}

/** Checked by the worker's pass (rather than pushed, fired on a schedule or followed). */
function polled(config: TriggerConfig): config is Extract<TriggerConfig, { kind: "github" | "linear" | "email" }> {
  return config.kind === "email" || ((config.kind === "github" || config.kind === "linear") && config.delivery === "poll");
}

/** Whether Check now / Run now can run this trigger (checkFlowTriggerNow): a polled GitHub, Linear or email trigger, a
 * schedule that runs a script, or a plane review. A plain schedule has no manual run: it fires only when it is due. */
export function canCheckTrigger(config: TriggerConfig): boolean {
  return polled(config) || (config.kind === "schedule" && config.script !== undefined) || config.kind === "plane-review";
}

/** Whether a person can press this trigger now (pressFlowButton): an active button. */
export function canPressTrigger(trigger: FlowTriggerRow): boolean {
  return trigger.state === "active" && triggerConfigOf(trigger)?.kind === "button";
}

// ---------------------------------------------------------- making cards

/** `onTime`: the clock's own firing of a schedule (never Run now or Check now); only those can run on their own.
 * `ranScript`: for a script's, what code it ran (scriptRanDigestOf), which must be the code a grant signed. */
export type Incoming = { key: string; title: string; description: string | null; source: FlowCardSource; onTime?: boolean; ranScript?: string | null };
type Made = "added" | "seen" | "skipped";

export function startZone(config: TriggerConfig, definition: FlowDefinition): string {
  return config.zone !== null && definition.stages.some(one => one.id === config.zone) ? config.zone : definition.start;
}

/** The active flow that already made a card for this failing commit in a project, if any. */
function checksCardOf(store: Store, repo: string, key: string): string | null {
  const row = store.handle.prepare(`SELECT f.name FROM flow_trigger_event e JOIN flow_trigger t ON t.id = e.trigger JOIN flow f ON f.id = t.flow
    WHERE f.repo = ? AND f.state = 'active' AND e.key = ? AND e.card IS NOT NULL LIMIT 1`).get(repo, key);
  return row === undefined ? null : `“${String(row["name"])}”`;
}

/** One outside thing into one card, at most once per trigger (a failing run, once per project). Keys and control characters never reach a card. */
function makeCard(store: Store, trigger: FlowTriggerRow, config: TriggerConfig, item: Incoming, by: string, now: Date, byKind: "person" | "automation" = "automation"): { made: Made; note: string | null; card: number | null } {
  const flow = store.getFlow(trigger.flow);
  const definition = flow === null ? null : flowDefinitionOf(flow);
  if (flow === null || definition === null || flow.state !== "active") return { made: "skipped", note: "the flow isn't active", card: null };
  if (store.flowTriggerSaw(trigger.id, item.key)) return { made: "seen", note: null, card: null };
  const text = flowCardText(item.title, item.description);
  if ("problem" in text) {
    const note = text.problem.startsWith("That looks like a key") ? "it looked like it held a key or password" : text.problem;
    store.recordFlowTriggerEvent(trigger.id, item.key, null, note, now);
    return { made: "skipped", note: `${item.source.label}: ${note}`, card: null };
  }
  // Claimed inside the write lock: a worker and a console (or an old and a new worker) checking at once make one card.
  return store.transact(() => {
    if (store.flowTriggerSaw(trigger.id, item.key)) return { made: "seen" as const, note: null, card: null };
    if (config.kind === "github") {
      const live = store.getFlowTrigger(trigger.id);
      if (live?.state !== "active" || live.configJson !== trigger.configJson)
        return { made: "skipped" as const, note: "the GitHub trigger changed", card: null };
    }
    // One failing run is one fix: a second trigger watching the same checks in this project leaves it to the first.
    const filed = item.key.startsWith("checks:") ? checksCardOf(store, flow.repo, item.key) : null;
    if (filed !== null) {
      const note = `already a card in ${filed}`;
      store.recordFlowTriggerEvent(trigger.id, item.key, null, note, now);
      return { made: "skipped" as const, note: `${item.source.label}: ${note}`, card: null };
    }
    const card = store.addFlowCard({ flow: flow.id, title: text.title, description: text.description, stage: startZone(config, definition), by, byKind, source: item.source }, now);
    store.recordFlowTriggerEvent(trigger.id, item.key, card, null, now, null, item.onTime === true, item.ranScript ?? null);
    return { made: "added" as const, note: null, card };
  });
}

/**
 * v115: a schedule with a standing order (what a routine was) files its task and the card that follows it, together or
 * not at all; a slot it skips says why on the trigger. The card starts in the schedule's build step, which follows the
 * task it was filed with.
 */
function fileOrderCard(store: Store, trigger: FlowTriggerRow, config: Extract<TriggerConfig, { kind: "schedule" }>, order: StandingOrder, item: Incoming, slot: string, now: Date): { made: Made; note: string | null; card: number | null } {
  const flow = store.getFlow(trigger.flow);
  const definition = flow === null ? null : flowDefinitionOf(flow);
  if (flow === null || definition === null || flow.state !== "active") return { made: "skipped", note: "the flow isn't active", card: null };
  const zone = startZone(config, definition);
  if (definition.stages.find(one => one.id === zone)?.kind !== "task") return { made: "skipped", note: "Skipped: the schedule's first step isn't a build step.", card: null };
  if (store.flowTriggerSaw(trigger.id, item.key)) return { made: "seen", note: null, card: null };
  const text = flowCardText(item.title, item.description);
  if ("problem" in text) return { made: "skipped", note: `Skipped: ${text.problem}`, card: null };
  try {
    return store.transact(() => {
      if (store.flowTriggerSaw(trigger.id, item.key)) return { made: "seen" as const, note: null, card: null };
      const fired = fileStandingOrder(store, { flowId: flow.id, repo: flow.repo, trigger: trigger.id, schedule: config.schedule, order, title: text.title, slot }, now);
      if (fired.made === "skipped") {
        store.recordFlowTriggerEvent(trigger.id, item.key, null, fired.note, now);
        return { made: "skipped" as const, note: fired.note, card: null };
      }
      const card = store.addFlowCard({ flow: flow.id, title: text.title, description: text.description, stage: zone, by: "Schedule", byKind: "automation", source: item.source }, now);
      store.updateFlowCard(card, { task: fired.taskId, primaryTask: fired.taskId, waiting: "Filed as a task" }, now);
      const added = store.getFlowCard(card)!;
      keepTaskOrigin(store, fired.taskId, workSourceOf(store, flow, added), { flow: flow.id, card, entry: added.entry }, now);
      // The firing keeps its task: one-at-a-time and the weekly limit count it however the card moves later.
      store.recordFlowTriggerEvent(trigger.id, item.key, card, null, now, fired.taskId);
      return { made: "added" as const, note: fired.note ?? (fired.approved ? `Filed ${fired.taskId}, approved.` : `Filed ${fired.taskId}; it waits for approval.`), card };
    });
  } catch (error) {
    if (!(error instanceof StandingOrderRefused)) throw error;
    return { made: "skipped", note: `Skipped: ${error.message}. Nothing was filed.`, card: null };
  }
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
function outcomeWords(results: { made: Made; note: string | null }[], more: boolean): string {
  const added = results.filter(one => one.made === "added").length;
  const skipped = results.filter(one => one.made === "skipped");
  const parts = [added > 0 ? `Added ${plural(added, "card")}.` : skipped.length > 0 ? "No new cards." : "Nothing new."];
  if (skipped.length > 0) parts.push(`Left out ${plural(skipped.length, "item")}: ${skipped[0]!.note}${skipped.length > 1 ? ", and others" : ""}.`);
  if (more) parts.push("More on the next check.");
  return parts.join(" ");
}

/** One outside thing into one card through a trigger (a chat channel's message, v89): at most once per key. */
export function addTriggerCard(store: Store, trigger: FlowTriggerRow, item: Incoming, by: string, now: Date): { made: Made; note: string | null; card: number | null } {
  const config = triggerConfigOf(trigger);
  if (config === null || trigger.state !== "active") return { made: "skipped", note: "the trigger isn't active", card: null };
  // A channel's message is the app's word for who sent it, not a signed-in account: automation (v126).
  return makeCard(store, trigger, config, item, by, now, "automation");
}

/** Press a button trigger: the first answer is the card's title, the rest its details. */
export function pressFlowButton(store: Store, trigger: FlowTriggerRow, answers: readonly unknown[], actor: string, now: Date): FlowAct {
  const prepared = prepareFlowButton(store, trigger, answers, actor, now);
  return prepared.ok ? prepared.press() : prepared;
}

export function prepareFlowButton(store: Store, trigger: FlowTriggerRow, answers: readonly unknown[], actor: string, now: Date) {
  const config = triggerConfigOf(trigger);
  if (config?.kind !== "button" || trigger.state !== "active") return { ok: false as const, message: "That button isn't available." };
  const said = config.questions.map((_question, index) => typeof answers[index] === "string" ? (answers[index] as string).trim() : "");
  if (said[0] === "") return { ok: false as const, message: `Answer “${config.questions[0]}”.` };
  const details = config.questions.slice(1).map((question, index) => said[index + 1] === "" ? null : `${question}\n${said[index + 1]}`).filter(one => one !== null).join("\n\n");
  const press = (): FlowAct => {
    const own = decidingAuthority() === "person";
    const result = makeCard(store, trigger, config, { key: `press:${now.toISOString()}:${randomUUID().slice(0, 8)}`, title: said[0]!, description: details === "" ? null : details, source: own ? { kind: "button", label: config.label, url: null } : AGENT_CARD }, actor, now, own ? "person" : "automation");
    if (result.made !== "added") return { ok: false, message: result.note ?? "That didn't make a card." };
    store.setFlowCardWatcher(result.card!, actor, true, now);
    store.updateFlowTrigger(trigger.id, { lastAt: now.toISOString(), lastOutcome: `Pressed by ${actor}.` }, now);
    return { ok: true, said: "Card added.", card: result.card! };
  };
  return { ok: true as const, config, title: said[0]!, description: details, press };
}

// -------------------------------------------------- the worker's pass

export type TriggerIo = { gh: Runner; fetch: typeof fetch; dir: string | null;
  /** The time as a schedule's script starts and ends: it may run for an hour (default: the pass's own time). */
  clock?: () => Date;
  /** How mail is read (default: IMAP; tests pass a scripted mailbox). */
  mail?: MailReader;
  /** v90: how a schedule's script runs (default: the same runner as gh) and where (default: beside the database). */
  shell?: Runner; scratch?: string;
  /** Whether this machine can confine a script (tests only; default: the macOS sandbox or bubblewrap is here). */
  fenceAvailable?: () => boolean;
  /** The home folder a launch is fenced around (tests only; default: this user's). */
  home?: string };
export type TriggerPass = { added: number; checked: number; problems: string[] };

/** Every trigger in one project that is due: schedules and other flows here, GitHub, Linear and email by asking them. */
export async function runFlowTriggers(store: Store, repo: string, now: Date, io: TriggerIo): Promise<TriggerPass> {
  const pass: TriggerPass = { added: 0, checked: 0, problems: [] };
  const triggers = store.activeFlowTriggers(repo);
  for (const flow of new Set(triggers.map(one => one.flow))) await prepareUnattendedCandidates(store, flow);
  for (const trigger of triggers) {
    const config = triggerConfigOf(trigger);
    if (config === null) continue;
    try {
      // v126: deliveries held over the hourly limit become their cards as the hour makes room.
      if (takesDeliveries(config)) pass.added += drainHeldDeliveries(store, trigger, now);
      if (config.kind === "schedule" && config.script !== undefined && trigger.nextAt !== null && Date.parse(trigger.nextAt) <= now.getTime()) {
        const fired = await fireScript(store, trigger, config, now, io, true);
        pass.added += fired.added;
        if (!fired.ok) pass.problems.push(`trigger ${trigger.id}: ${fired.said}`);
      }
      else if (config.kind === "schedule" && trigger.nextAt !== null && Date.parse(trigger.nextAt) <= now.getTime()) pass.added += fireSchedule(store, trigger, config, now);
      else if (config.kind === "plane-review" && trigger.nextAt !== null && Date.parse(trigger.nextAt) <= now.getTime()) pass.added += (await firePlaneReview(store, trigger, config, now, true)).added;
      else if (config.kind === "flow") pass.added += followFlow(store, trigger, config, now);
      else if (polled(config) && (trigger.nextAt === null || Date.parse(trigger.nextAt) <= now.getTime())) {
        pass.checked++;
        const checked = await checkTrigger(store, trigger, config, now, io);
        pass.added += checked.added;
        if (!checked.ok) pass.problems.push(`trigger ${trigger.id}: ${checked.said}`);
      }
    } catch (error) {
      pass.problems.push(`trigger ${trigger.id}: ${error instanceof Error ? error.message : "could not run"}`);
    }
  }
  await pollExternalCommitments(store, repo, io.clock?.() ?? now, async (condition, source, since) => {
    if (condition.kind === "linear-issue") {
      const key = readLinearKey(io.dir);
      if (!key) throw Error("Linear is unavailable.");
      const response = await io.fetch(LINEAR_URL, { method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
        headers: { "content-type": "application/json", authorization: key },
        body: JSON.stringify({ query: "query Wait($id:String!){issue(id:$id){identifier state{name}}}", variables: { id: condition.identifier } }) });
      const body = await response.json();
      const issue = body?.data?.issue;
      if (!response.ok || body?.errors || issue?.identifier !== condition.identifier || typeof issue.state?.name !== "string") throw Error("Unreadable Linear status.");
      return issue.state.name.toLowerCase() === condition.state.toLowerCase();
    }
    const path = "repos/" + source + "/pulls/" + condition.number;
    const comments = condition.event === "review_comment";
    const answer = await io.gh("gh", ["api", comments ? path + "/comments?sort=created&direction=desc&per_page=30" : path], { timeoutMs: 10_000 });
    if (answer.code !== 0) throw Error("GitHub is unavailable.");
    const data = JSON.parse(answer.stdout);
    const url = "https://api.github.com/" + path.toLowerCase();
    if (comments) {
      if (!Array.isArray(data)) throw Error("Unreadable review.");
      return data.slice(0, 30).some(item => item?.pull_request_url?.toLowerCase() === url && TEAM.has(item.author_association)
        && item.user?.login && Date.parse(item.created_at) > Date.parse(since) && !looksSecret(JSON.stringify(item)));
    }
    if (data?.url?.toLowerCase() !== url || data.number !== condition.number || typeof data.merged !== "boolean"
      || !["open", "closed"].includes(data.state)) throw Error("Unreadable pull request.");
    return condition.event === "merged" ? data.merged : data.state === "closed" && !data.merged;
  }, io.clock ?? (() => now));
  return pass;
}

/** "Check now" on the canvas: one trigger, right away, in words. */
export async function checkFlowTriggerNow(store: Store, trigger: FlowTriggerRow, now: Date, io: TriggerIo): Promise<{ ok: boolean; said: string }> {
  const config = triggerConfigOf(trigger);
  const refused = { ok: false, said: "Only GitHub, Linear and email triggers that are checked, schedules that run a script, and plane reviews can be run now." };
  if (config === null || !canCheckTrigger(config)) return refused;
  // A schedule's script runs now, once; its schedule stays as it is.
  if (config.kind === "schedule" && config.script !== undefined) { const fired = await fireScript(store, trigger, config, now, io, false); return { ok: fired.ok, said: fired.said }; }
  if (config.kind === "plane-review") { const fired = await firePlaneReview(store, trigger, config, now, false); return { ok: true, said: fired.said }; }
  if (!polled(config)) return refused;
  const checked = await checkTrigger(store, trigger, config, now, io);
  return { ok: checked.ok, said: checked.said };
}

function fireSchedule(store: Store, trigger: FlowTriggerRow, config: Extract<TriggerConfig, { kind: "schedule" }>, now: Date): number {
  const schedule = parseSchedule(config.schedule);
  if (schedule === null || trigger.nextAt === null) return 0;
  const slot = trigger.nextAt;
  const next = nextFireAt(schedule, slot, now);
  // One card at a time: while the last one still waits where it started, the slot is skipped, not piled up.
  const last = config.order === undefined ? store.lastFlowTriggerCard(trigger.id) : null;
  const card = last === null ? null : store.getFlowCard(last);
  const flow = store.getFlow(trigger.flow);
  const definition = flow === null ? null : flowDefinitionOf(flow);
  // A standing order says itself when it waits (its last task unfinished); other schedules wait on their last card.
  if (card !== null && definition !== null && card.state === "active" && card.stage === startZone(config, definition) && card.entry === 1) {
    store.recordFlowTriggerEvent(trigger.id, `slot:${slot}`, null, "the last one hadn't been picked up", now);
    store.updateFlowTrigger(trigger.id, { nextAt: next, lastAt: now.toISOString(), lastOutcome: "Skipped: the last card hasn't been picked up yet." }, now);
    return 0;
  }
  const day = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: schedule.kind === "every" ? "UTC" : schedule.timezone ?? "UTC" }).format(new Date(slot));
  const fill = (text: string) => text.replace(/\{\{\s*date\s*\}\}/g, day);
  const title = /\{\{\s*date\s*\}\}/.test(config.title) ? fill(config.title) : `${config.title} — ${day}`;
  const item: Incoming = { key: `slot:${slot}`, title, description: config.description === null ? null : fill(config.description), source: { kind: "schedule", label: "Schedule", url: null }, onTime: true };
  const made = config.order === undefined ? makeCard(store, trigger, config, item, "Schedule", now) : fileOrderCard(store, trigger, config, config.order, item, slot, now);
  store.updateFlowTrigger(trigger.id, { nextAt: next, lastAt: now.toISOString(), lastOutcome: made.made === "added" ? made.note ?? "Added a card." : made.note ?? "Nothing new." }, now);
  return made.made === "added" ? 1 : 0;
}

/** The problem a plane review's event key names, and the day: `plane:<problem>:<YYYY-MM-DD>`. */
const planeKey = (problem: string, day: string) => `plane:${problem}:${day}`;

/** The card a plane review last made or joined for one problem, if any. */
function planeCardOf(store: Store, trigger: number, problem: string): number | null {
  const prefix = `plane:${problem}:`;
  const row = store.handle.prepare("SELECT card FROM flow_trigger_event WHERE trigger = ? AND substr(key, 1, ?) = ? AND card IS NOT NULL ORDER BY rowid DESC LIMIT 1").get(trigger, prefix.length, prefix);
  return row === undefined ? null : Number(row["card"]);
}

/**
 * A plane review: the last 24 hours, one card per problem worth fixing. Each problem is noted once a day; a problem
 * whose card is still open joins it (a note with the day's counts and evidence) instead of making another, and one
 * whose card is finished starts a new card, since it came back. A clean day adds nothing and tells nobody.
 * `scheduled` moves the trigger to its next morning; "Run now" leaves its times alone.
 */
async function firePlaneReview(store: Store, trigger: FlowTriggerRow, config: Extract<TriggerConfig, { kind: "plane-review" }>, now: Date, scheduled: boolean): Promise<{ added: number; joined: number; said: string }> {
  const schedule = parseSchedule(config.schedule);
  const next = scheduled && schedule !== null && trigger.nextAt !== null ? nextFireAt(schedule, trigger.nextAt, now) : trigger.nextAt;
  const flow = store.getFlow(trigger.flow);
  const done = (said: string, added = 0, joined = 0) => {
    store.updateFlowTrigger(trigger.id, { nextAt: next, lastAt: now.toISOString(), lastOutcome: said }, now);
    return { added, joined, said };
  };
  if (flow === null || flow.state !== "active") return done("The flow isn't active.");
  // Loaded when a review first runs: the reader reaches the integrations and task status, which reach back to these triggers.
  const { longPersonWaits, longWaitWords, problemCard, problemText, reviewPlane } = await import("./plane-review.js");
  // Only the projects the flow's owner may see: a flow's cards are read by everyone on its project.
  const owner = store.accountOf(flow.owner);
  const canSee = (repo: string | null) => owner === null || (repo !== null && store.accountCanAccess(flow.owner, repo)) || (repo === null && owner.projects === null);
  const problems = reviewPlane(store, now, canSee);
  // Long waits on a person are said here once, linked to Needs you (planeStatusLink), and file nothing.
  const waited = longWaitWords(longPersonWaits(store, now, canSee));
  const said = (words: string) => waited === null ? words : `${words} ${waited}`;
  const timeZone = schedule !== null && schedule.kind !== "every" ? schedule.timezone ?? "UTC" : "UTC";
  const day = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone }).format(now);
  const dayWords = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone }).format(now);
  let added = 0, joined = 0;
  const skipped: string[] = [];
  for (const problem of problems) {
    const key = planeKey(problem.key, day);
    if (store.flowTriggerSaw(trigger.id, key)) continue;
    const had = planeCardOf(store, trigger.id, problem.key);
    const card = had === null ? null : store.getFlowCard(had);
    if (card !== null && card.state === "active") {
      store.transact(() => {
        store.addFlowComment({ card: card.id, author: "Plane review", body: `Again — ${problemText(problem, dayWords)}`.slice(0, 4000), mentions: [] }, now);
        store.recordFlowTriggerEvent(trigger.id, key, card.id, problem.summary, now);
      });
      joined++;
      continue;
    }
    const text = problemCard(problem, dayWords);
    const made = makeCard(store, trigger, config, { key, title: text.title, description: text.description, source: { kind: "plane-review", label: "Plane review", url: null }, onTime: scheduled }, "Plane review", now);
    if (made.made === "added") added++;
    else if (made.note !== null) skipped.push(made.note);
  }
  if (problems.length === 0) return done(said("A clean day: nothing to fix."));
  const parts = [added > 0 ? `Added ${plural(added, "card")}.` : null, joined > 0 ? `${plural(joined, "problem")} came back and joined ${joined === 1 ? "its card" : "their cards"}.` : null,
    skipped.length > 0 ? `Left out ${plural(skipped.length, "problem")}: ${skipped[0]}.` : null].filter(one => one !== null);
  return done(said(parts.length === 0 ? "Nothing new since this morning's review." : parts.join(" ")), added, joined);
}

/** Where a person sees everything that waits on them. */
const NEEDS_YOU_HREF = "/tasks?view=needs-you";

/** A plane review whose summary mentions long waits on a person links to Needs you. */
export function planeStatusLink(config: TriggerConfig | null, status: string | null): { label: string; href: string } | null {
  return config?.kind === "plane-review" && status !== null && /waited over \d+ days for you\.$/.test(status) ? { label: "Needs you", href: NEEDS_YOU_HREF } : null;
}

/** v96: a schedule (a subagent's routine) makes its card now, once per press, and keeps its own times. */
export function runScheduleNow(store: Store, trigger: FlowTriggerRow, actor: string, now: Date): { ok: true; card: number } | { ok: false; said: string } {
  const config = triggerConfigOf(trigger);
  if (config?.kind !== "schedule" || config.script !== undefined) return { ok: false, said: "Only a schedule without a script runs this way." };
  if (trigger.state !== "active") return { ok: false, said: "It's paused." };
  const item: Incoming = { key: `now:${now.toISOString()}`, title: config.title.replace(/\{\{\s*date\s*\}\}/g, "today"), description: config.description, source: { kind: "schedule", label: `Run now by ${actor}`, url: null } };
  const made = config.order === undefined ? makeCard(store, trigger, config, item, "Schedule", now) : fileOrderCard(store, trigger, config, config.order, item, now.toISOString(), now);
  if (made.made !== "added" || made.card === null) return { ok: false, said: made.note ?? "Nothing was added." };
  store.updateFlowTrigger(trigger.id, { lastAt: now.toISOString(), lastOutcome: `${made.note ?? "Added a card."} (run now)` }, now);
  return { ok: true, card: made.card };
}

/** What a schedule keeps in its cursor while its script runs: the time it runs for, and until when it is its worker's
 * own (that worker says so again well within it). */
type ScriptRun = { slot: string; until: string };
function scriptRunOf(trigger: FlowTriggerRow): ScriptRun | null {
  try {
    const run = JSON.parse(trigger.cursor ?? "null") as Partial<ScriptRun> | null;
    return typeof run?.slot === "string" && typeof run.until === "string" ? run as ScriptRun : null;
  } catch { return null; }
}

/** Take a due time for this worker. "held": another worker is running it. "asked": Toolroll stopped in the middle of its
 * run. A script may have acted by then, so it never runs twice for one time: the schedule goes on to its next, and its
 * owner hears. */
function takeScriptRun(store: Store, trigger: FlowTriggerRow, config: Extract<TriggerConfig, { kind: "schedule" }>, flow: FlowRow, next: string | null, now: Date): { run: string } | { asked: string } | "held" {
  const slot = trigger.nextAt!, left = scriptRunOf(trigger);
  if (left !== null && Date.parse(left.until) > now.getTime()) return "held";
  if (left !== null) {
    const said = `Toolroll stopped while ${config.script} ran, so it can't tell whether ${config.script} finished. Look at what it changes; Run now runs it again.`;
    return store.transact(() => {
      if (!store.swapFlowScriptRun(trigger.id, trigger.cursor!, null)) return "held";
      // Turned off and on since, the schedule may be due for another time by now: that one still runs, on the next pass.
      store.updateFlowTrigger(trigger.id, { ...(left.slot === slot ? { nextAt: next } : {}), lastAt: now.toISOString(), lastOutcome: said, failures: trigger.failures + 1 }, now);
      if (store.accountCanAccess(flow.owner, flow.repo)) store.enqueueNotification({ dedupeKey: `flow-script:${trigger.id}:${left.slot}`, kind: "flow-card", recipient: flow.owner, pushClass: "attention",
        subject: `${flow.name}: Did ${config.script} finish?`.slice(0, 200), body: said, link: `/flows/${flow.id}`, source: { project: flow.repo } }, now);
      return { asked: said };
    });
  }
  const run = JSON.stringify({ slot, until: heldUntil(now).toISOString() } satisfies ScriptRun);
  return store.takeFlowScriptRun(trigger.id, slot, trigger.cursor, run) ? { run } : "held";
}

/** A schedule's script (v90): it runs in a clean folder inside the agents' fence; each item it prints is a card, once. */
async function fireScript(store: Store, trigger: FlowTriggerRow, config: Extract<TriggerConfig, { kind: "schedule" }>, now: Date, io: TriggerIo, scheduled: boolean): Promise<{ ok: boolean; said: string; added: number }> {
  const schedule = parseSchedule(config.schedule);
  const next = scheduled && schedule !== null && trigger.nextAt !== null ? nextFireAt(schedule, trigger.nextAt, now) : trigger.nextAt;
  const flow = store.getFlow(trigger.flow), clock = io.clock ?? (() => now);
  // The time this worker took, once it has: it ends only its own run (Run now takes none, and leaves the schedule as it is).
  let run: string | null = null;
  const done = (ok: boolean, said: string, added = 0) => store.transact(() => {
    if (run === null || store.swapFlowScriptRun(trigger.id, run, null))
      store.updateFlowTrigger(trigger.id, { ...(scheduled && store.getFlowTrigger(trigger.id)?.nextAt === trigger.nextAt ? { nextAt: next } : {}), lastAt: clock().toISOString(), lastOutcome: said, failures: ok ? 0 : trigger.failures + 1 }, clock());
    return { ok, said, added };
  });
  const script = flow === null ? null : store.flowScript(flow.repo, config.script!);
  if (flow === null || script === null) return done(false, `There's no script called ${config.script} in this project any more.`);
  if (script.held !== null) return done(false, `The ${script.name} script came with an imported flow. Approve it on the Scripts panel to run it.`);
  const saved = readFlowSecrets(io.dir, flow.repo);
  const missing = (config.secrets ?? []).filter(name => saved[name] === undefined);
  if (missing.length > 0) return done(false, `${script.name} needs the secret${missing.length === 1 ? "" : "s"} ${missing.join(", ")}. Save ${missing.length === 1 ? "it" : "them"} on the flow first.`);
  if (scheduled) {
    const taken = takeScriptRun(store, trigger, config, flow, next, clock());
    if (taken === "held") return { ok: true, said: `${script.name} is running already.`, added: 0 };
    if ("asked" in taken) return { ok: false, said: taken.asked, added: 0 };
    run = taken.run;
  }
  /** False when this time is no longer this worker's. */
  const hold = (until: Date): boolean => {
    if (run === null) return true;
    const held = JSON.stringify({ ...JSON.parse(run) as ScriptRun, until: until.toISOString() });
    if (!store.swapFlowScriptRun(trigger.id, run, held)) return false;
    run = held;
    return true;
  };
  // Loaded when a script first runs: the runner reaches the builder's modules, which reach back to these triggers.
  const { cardsFromOutput, cleanFolder, flowLaunch, runCode } = await import("./flow-code.js");
  const scratch = io.scratch ?? join(io.dir ?? tmpdir(), "flow-scratch");
  const folder = cleanFolder(scratch, `flow-trigger-${trigger.id}`);
  // Its cards run on their own only if it ran the very code a grant signed: pinned just before and just after the run.
  const pin = scheduled && grantSignsScriptOf(store, flow.id, trigger.id, now) ? () => scriptProvenanceOf(store, flow.repo, script.name) : null;
  const before = pin === null ? null : await pin();
  let ran: CodeResult;
  // A full boundary around its clean folder, though it has no checkout (flow-code.ts flowLaunch).
  const launch = await flowLaunch(store, { repo: flow.repo, folder, scratch, copy: false, policy: store.flowFencePolicy(flow.id), ...(io.fenceAvailable === undefined ? {} : { available: io.fenceAvailable }), ...(io.home === undefined ? {} : { home: io.home }) });
  try {
    if (launch !== null && "problem" in launch) return done(false, launch.problem);
    // Right before it starts: this time is still ours (this computer may have slept past the hold), or it doesn't.
    if (!hold(heldUntil(clock()))) return { ok: true, said: `${script.name} was taken up by another worker.`, added: 0 };
    ran = await whileHeld(() => hold(heldUntil(clock())), () => runCode({ script, cwd: folder, root: flow.repo, scratch, shell: io.shell ?? io.gh,
      input: { flow: { id: flow.id, name: flow.name }, trigger: trigger.id, lastRun: trigger.lastAt }, secrets: Object.fromEntries((config.secrets ?? []).map(name => [name, saved[name]!])),
      env: { FLOW_NAME: flow.name, FLOW_TRIGGER_ID: String(trigger.id), FLOW_PROJECT: flow.repo, FLOW_LAST_RUN: trigger.lastAt ?? "" },
      launch }));
  } finally {
    if (launch !== null && !("problem" in launch)) launch.dispose();
    rmSync(folder, { recursive: true, force: true });
  }
  // Toolroll's own stop ended it: left like a run it stopped in the middle of, for the next pass to take up.
  if (ran.state === "stopped" && scheduled) { hold(clock()); return { ok: true, said: ran.said, added: 0 }; }
  if (ran.state !== "passed") return done(false, ran.said.split("\n")[0]!);
  const ranScript = pin === null ? null : scriptRanDigestOf(before, await pin(), script);
  const items = cardsFromOutput(ran.printed);
  const results = items.slice(0, CARDS_PER_CHECK).map(item => makeCard(store, trigger, config, {
    key: `script:${item.key}`, title: item.title, description: item.description, source: { kind: "script", label: `The ${script.name} script`, url: null }, onTime: scheduled, ranScript,
  }, `The ${script.name} script`, now));
  return done(true, items.length === 0 ? `${script.name} ran and printed nothing to add.` : outcomeWords(results, items.length > CARDS_PER_CHECK), results.filter(one => one.made === "added").length);
}

function followFlow(store: Store, trigger: FlowTriggerRow, config: Extract<TriggerConfig, { kind: "flow" }>, now: Date): number {
  const source = store.getFlow(config.flow);
  const after = Number(trigger.cursor ?? 0);
  const arrivals = source === null ? [] : store.flowArrivals(source.id, config.when, after, CARDS_PER_CHECK);
  if (arrivals.length === 0) return 0;
  const results = arrivals.map(({ card }) => makeCard(store, trigger, config, {
    key: `card:${card.id}`, title: card.title, description: card.description,
    source: followedSource(source!, card, workSourceOf(store, source!, card)),
  }, isDrafted(source!) ? "another workflow" : `the ${source!.name} flow`, now));
  store.updateFlowTrigger(trigger.id, { cursor: String(arrivals.at(-1)!.event), lastAt: now.toISOString(), lastOutcome: outcomeWords(results, arrivals.length === CARDS_PER_CHECK) }, now);
  return results.filter(one => one.made === "added").length;
}

type Checked = { ok: boolean; said: string; added: number };

async function checkTrigger(store: Store, trigger: FlowTriggerRow, config: Extract<TriggerConfig, { kind: "github" | "linear" | "email" }>, now: Date, io: TriggerIo): Promise<Checked> {
  const fetched = config.kind === "github" ? await fetchGitHub(config, trigger, io.gh) : config.kind === "linear" ? await fetchLinear(config, trigger, io) : await fetchMail(store, config, trigger, io, now);
  if (!fetched.ok) {
    const failures = trigger.failures + 1;
    store.updateFlowTrigger(trigger.id, { failures, lastAt: now.toISOString(), lastOutcome: fetched.problem, nextAt: new Date(now.getTime() + BACKOFF_MS[Math.min(failures, BACKOFF_MS.length) - 1]!).toISOString() }, now);
    return { ok: false, said: fetched.problem, added: 0 };
  }
  // Tidy's CI evidence (task-tidy.md): the watched branch's completed runs, green and red, beside the failures it carded.
  if (config.kind === "github" && config.watch === "checks") await observeBranchRuns(store, trigger, config, io.gh, now);
  const by = config.kind === "github" ? "GitHub" : config.kind === "linear" ? "Linear" : "Email";
  // Known items are left out before the batch is taken (v126): a page of things already received can't keep the unseen
  // ones behind it waiting.
  const fresh = fetched.items.filter(item => !store.flowTriggerSaw(trigger.id, item.key));
  const due = fresh.slice(0, CARDS_PER_CHECK);
  const results = due.map(item => "skip" in item
    ? (store.recordFlowTriggerEvent(trigger.id, item.key, null, item.skip, now) ? { made: "skipped" as Made, note: `${item.label}: ${item.skip}`, card: null } : { made: "seen" as Made, note: null, card: null })
    : makeCard(store, trigger, config, item, by, now));
  // A mailbox says itself whether more is waiting; its cursor is already just past what it read.
  const more = fetched.more ?? fresh.length > CARDS_PER_CHECK;
  // The cursor moves past what was handled, never past what is still waiting.
  const cursor = fetched.more !== undefined ? fetched.cursor ?? trigger.cursor : more ? due.at(-1)?.at ?? trigger.cursor : fetched.cursor ?? trigger.cursor;
  const said = results.length === 0 && fetched.said !== undefined ? fetched.said : outcomeWords(results, more);
  // The cursor moves only from where this check started. Two checks of one trigger can overlap (the worker's pass and
  // a Check now): a first look that reached the inbox after mail came would otherwise move the watch past that mail.
  store.transact(() => {
    const moved = store.getFlowTrigger(trigger.id)?.cursor !== trigger.cursor;
    store.updateFlowTrigger(trigger.id, { failures: 0, ...(moved ? {} : { cursor }), lastAt: now.toISOString(), lastOutcome: said, nextAt: new Date(now.getTime() + POLL_EVERY_MS).toISOString() }, now);
  });
  return { ok: true, said, added: results.filter(one => one.made === "added").length };
}

type Found = (Incoming & { at: string | null }) | { key: string; skip: string; label: string; at: string | null };
type Fetched = { ok: true; items: Found[]; cursor: string | null; more?: boolean; said?: string } | { ok: false; problem: string };

/** New mail in the folder since the last check, each message a card (or why it was left out). */
async function fetchMail(store: Store, config: Extract<TriggerConfig, { kind: "email" }>, trigger: FlowTriggerRow, io: TriggerIo, now: Date): Promise<Fetched> {
  const signed = await mailboxAccess(io.dir, io.fetch);
  if (!signed.ok) return { ok: false, problem: signed.said };
  const after = mailCursorOf(trigger.cursor);
  const read = await (io.mail ?? readThroughImap)(signed.access, config.folder, after, CARDS_PER_CHECK);
  if (!read.ok) return { ok: false, problem: read.said };
  const own = signed.address.toLowerCase();
  const items: Found[] = read.mails.map(readInboundMail).filter(mail => mailMatches(config, mail)).map(mail => {
    const key = `mail:${read.at.validity}:${mail.uid}`, at = mailCursorText({ validity: read.at.validity, uid: mail.uid });
    const label = `Email from ${mail.from || "an unknown sender"}`.slice(0, 120);
    // Machines and this account itself never start cards: a flow that answers mail mustn't answer them.
    if (mail.automatic) return { key, skip: "an automatic reply", label, at };
    if (mail.from === own) return { key, skip: "sent from this account", label, at };
    if (mail.from === "") return { key, skip: "it had no sender", label, at };
    // A reply to a card's email (v91) joins that card instead of starting another.
    const reply = takeReply(store, mail, own, now);
    if (reply !== null) return { key, skip: `a reply to “${reply.card.title}”`, label, at };
    const who = mail.fromName === null ? mail.from : `${mail.fromName} <${mail.from}>`;
    return { key, at, title: mail.subject || `Email from ${mail.fromName ?? mail.from}`, description: `From: ${who}${mail.text === "" ? "" : `\n\n${mail.text}`}`,
      source: { kind: "email", label, url: null, mail: { id: mail.messageId, references: mail.references, subject: mail.subject, from: mail.from } } };
  });
  const said = after === null ? `Watching ${config.folder === "INBOX" ? "the inbox" : config.folder} of ${signed.address}: new email from now on becomes cards.`
    : read.renumbered ? "The mail server renumbered this folder; watching it from now." : undefined;
  return { ok: true, items, cursor: mailCursorText(read.at), more: read.more, ...(said === undefined ? {} : { said }) };
}

type GithubConfig = Extract<TriggerConfig, { kind: "github" }>;
const watchNames = {
  review_requested: "Review requested", review_comment: "Review comment", pr_conflicted: "Merge conflict",
  ci_failed: "Failed CI run", pr_merged: "Merged pull request", security_alert: "Security alert", deploy_finished: "Deployment finished",
};
function lifecycle(watch: GithubConfig["watch"]): watch is keyof typeof watchNames {
  return Object.hasOwn(watchNames, watch);
}
const loginList = (names: string | string[]) => (Array.isArray(names) ? names : [names]).map(name => name.replace(/^@/, "").toLowerCase());
export function githubDescription(c: GithubConfig): string {
  const name = lifecycle(c.watch) ? watchNames[c.watch] : c.watch === "checks" ? "Failed checks" : c.watch === "issues" ? "GitHub issues" : "Pull requests";
  const machine = ["checks", "ci_failed", "security_alert", "deploy_finished"].includes(c.watch);
  const from = c.from == null || c.from === "team" ? machine ? "" : ", from people with write access" : c.from === "anyone" ? ", from anyone"
    : ", from " + loginList(c.from).map(s => "@" + s).join(", ") + (machine ? "" : " with write access");
  return name + (c.branch ? " on " + c.branch : "") + " in " + c.repo + (c.label ? " labeled " + c.label : "") + from
    + (c.exceptFrom ? ", excluding " + loginList(c.exceptFrom).map(s => "@" + s).join(", ") : "")
    + (c.subject ? ", subject contains “" + c.subject + "”" : "") + (c.textContains ? ", text contains “" + c.textContains + "”" : "");
}

function matchesGithub(c: GithubConfig, login?: string, subject = "", body = ""): boolean {
  const author = login?.toLowerCase();
  if (c.from !== "team" && c.from !== "anyone" && (!author || !loginList(c.from).includes(author))) return false;
  if (c.exceptFrom && (!author || loginList(c.exceptFrom).includes(author))) return false;
  if (c.subject && !subject.toLowerCase().includes(c.subject.toLowerCase())) return false;
  if (c.textContains && !(subject + "\n" + body).toLowerCase().includes(c.textContains.toLowerCase())) return false;
  return !looksSecret([login, subject, body].join("\n"));
}

// Read the same fields from a signed event and a project poll. Machine facts have no
// commenter. Never turn a comment into a machine event or inherit a PR author's standing.
const githubActor = z.object({ login: z.string().min(1).max(100) }).nullish();
const eventId = z.int().positive();
const prEvent = z.object({
  number: eventId, title: z.string(), body: z.string().nullish(), user: githubActor, author_association: z.string().optional(),
  labels: z.array(z.object({ name: z.string() })).optional(), updated_at: z.string().optional(),
  head: z.object({ sha: z.string() }).optional(), mergeable: z.boolean().nullish(), mergeable_state: z.string().optional(),
  merged: z.boolean().optional(), merged_at: z.string().nullish(), state: z.string().optional(),
});
const githubLifecycle = z.object({
  action: z.string().optional(), sender: githubActor, requested_reviewer: githubActor,
  requested_team: z.object({ slug: z.string() }).nullish(),
  pull_request: prEvent.optional(),
  comment: z.object({ id: eventId, body: z.string(), user: githubActor, author_association: z.string(),
    created_at: z.string().optional(), pull_request_url: z.string().optional(), path: z.string().optional() }).optional(),
  workflow_run: z.object({ id: eventId, name: z.string(), conclusion: z.string(), head_branch: z.string().nullish(),
    head_repository: z.object({ full_name: z.string() }), updated_at: z.string().optional(), actor: githubActor }).optional(),
  alert: z.object({ number: eventId, created_at: z.string().optional(), security_advisory: z.object({ summary: z.string() }).optional(),
    rule: z.object({ description: z.string() }).optional() }).optional(),
  deployment_status: z.object({ id: z.union([eventId, z.string().regex(/^[\w=-]{1,100}$/)]), state: z.string(), environment: z.string(), created_at: z.string().optional(), creator: githubActor }).optional(),
});

function lifecycleItem(c: GithubConfig, event: string, raw: unknown): Found | null {
  if (!lifecycle(c.watch) || looksSecret(JSON.stringify(raw) ?? "")) return null;
  const item = githubLifecycle.safeParse(raw).data;
  if (!item) return null;
  const { action, pull_request: pr, comment, workflow_run: run, alert, deployment_status: deployment } = item;
  const label = watchNames[c.watch];
  const card = (id: string, at: string | undefined, path: string, login: string | undefined, subject: string, body = ""): Found | null => {
    if (!identityOf(id).ok || !matchesGithub(c, login, subject, body)) return null;
    return { key: c.watch + ":" + id, at: at ?? null, title: (label + ": " + subject).slice(0, 160),
      description: body.slice(0, 4000) || null, source: { kind: "github", label, url: "https://github.com/" + c.repo + "/" + path } };
  };
  if (c.watch === "review_comment" && event === "pull_request_review_comment" && action === "created" && comment) {
    if (!TEAM.has(comment.author_association) || !comment.user) return null;
    const url = comment.pull_request_url ?? "";
    const number = pr?.number ?? Number(url.split("/").at(-1));
    if (!Number.isSafeInteger(number) || number < 1 || (url && url.toLowerCase() !== "https://api.github.com/repos/" + c.repo.toLowerCase() + "/pulls/" + number)) return null;
    return card(String(comment.id), comment.created_at, "pull/" + number + "#discussion_r" + comment.id, comment.user.login,
      "PR #" + number + (comment.path ? " · " + comment.path : ""), comment.body);
  }
  if (event === "pull_request" && pr) {
    if (c.from !== "anyone" && !TEAM.has(pr.author_association ?? "")) return null;
    if (c.label && !pr.labels?.some(one => one.name.toLowerCase() === c.label!.toLowerCase())) return null;
    const subject = "#" + pr.number + " " + pr.title, path = "pull/" + pr.number;
    if (c.watch === "pr_merged" && action === "closed" && pr.merged === true)
      return card(String(pr.number), pr.merged_at ?? undefined, path, pr.user?.login, subject, pr.body ?? "");
    if (c.watch === "pr_conflicted" && ["opened", "reopened", "synchronize", "edited", "ready_for_review"].includes(action ?? "")
      && pr.state === "open" && (pr.mergeable === false || pr.mergeable_state === "dirty") && pr.head?.sha)
      return card(pr.number + ":" + pr.head.sha, pr.updated_at, path, pr.user?.login, subject, pr.body ?? "");
    if (c.watch === "review_requested" && action === "review_requested") {
      const reviewer = item.requested_reviewer?.login ?? item.requested_team?.slug;
      if (reviewer) return card(pr.number + ":" + reviewer + ":" + (pr.head?.sha ?? ""), pr.updated_at, path, pr.user?.login, subject, "Review requested from " + reviewer + (pr.body ? "\n" + pr.body : ""));
    }
  }
  if (c.watch === "ci_failed" && event === "workflow_run" && action === "completed" && run?.conclusion === "failure"
    && run.head_repository.full_name.toLowerCase() === c.repo.toLowerCase() && (!c.branch || run.head_branch === c.branch))
    return card(String(run.id), run.updated_at, "actions/runs/" + run.id, run.actor?.login, run.name, run.head_branch ?? "");
  if (c.watch === "security_alert" && action === "created" && alert) {
    if (event === "dependabot_alert" && alert.security_advisory)
      return card("dependency:" + alert.number, alert.created_at, "security/dependabot/" + alert.number, item.sender?.login, alert.security_advisory.summary);
    if (event === "code_scanning_alert" && alert.rule)
      return card("code:" + alert.number, alert.created_at, "security/code-scanning/" + alert.number, item.sender?.login, alert.rule.description);
  }
  if (c.watch === "deploy_finished" && event === "deployment_status" && action === "created" && deployment
    && ["success", "failure", "error"].includes(deployment.state))
    return card(String(deployment.id), deployment.created_at, "deployments", deployment.creator?.login, deployment.environment, deployment.state);
  return null;
}

// Bound each pass to one page. Query mergeability and the latest deployment status
// directly: the REST lists omit them and per-item requests would multiply the work.
async function pollLifecycle(c: GithubConfig, trigger: FlowTriggerRow, gh: Runner): Promise<Fetched> {
  const [owner, name] = c.repo.split("/");
  const rest = c.watch === "review_comment" ? "pulls/comments?sort=created&direction=desc"
    : c.watch === "security_alert" ? "dependabot/alerts?state=open" : c.watch === "ci_failed" ? "actions/runs?status=failure" : null;
  const fields = c.watch === "deploy_finished"
    ? "items: deployments(first:30,orderBy:{field:CREATED_AT,direction:DESC}) { nodes { latestStatus { id state environment created_at:createdAt creator { login } } } }"
    : "items: pullRequests(first:30, orderBy:{field:UPDATED_AT,direction:DESC}, states:[" + (c.watch === "pr_merged" ? "MERGED" : "OPEN") + "]) { nodes { number title body user:author { login } author_association:authorAssociation updated_at:updatedAt merged merged_at:mergedAt mergeable headRefOid labels(first:50) { nodes { name } } reviewRequests(first:20) { nodes { requestedReviewer { ... on User { login } ... on Team { slug } } } } } }";
  const args = rest ? ["repos/" + c.repo + "/" + rest + "&per_page=30"] : ["graphql", "-f", "owner=" + owner, "-f", "name=" + name,
    "-f", "query=query($owner:String!,$name:String!){repository(owner:$owner,name:$name){" + fields + "}}"];
  const failed = { ok: false as const, problem: "Couldn’t read GitHub events. Check the repository and access for this event." };
  let rows: unknown[];
  try {
    const reply = await gh("gh", ["api", ...args], { timeoutMs: 20_000 });
    if (reply.code !== 0) return failed;
    const data = JSON.parse(reply.stdout);
    if (data?.errors) return failed;
    rows = rest === null ? data?.data?.repository?.items?.nodes : c.watch === "ci_failed" ? data?.workflow_runs : data;
    if (!Array.isArray(rows)) return failed;
  } catch { return failed; }
  const items: Found[] = [];
  const add = (event: string, payload: unknown) => {
    const one = lifecycleItem(c, event, payload);
    if (one?.at && Date.parse(one.at) > Date.parse(trigger.createdAt)) items.push(one);
  };
  for (const row of rows.slice(0, 30)) {
    if (!isRecord(row)) continue;
    if (c.watch === "review_comment") add("pull_request_review_comment", { action: "created", comment: row });
    else if (c.watch === "security_alert") add("dependabot_alert", { action: "created", alert: row });
    else if (c.watch === "ci_failed") add("workflow_run", { action: "completed", workflow_run: row });
    else if (c.watch === "deploy_finished") {
      const status = row.latestStatus;
      if (isRecord(status) && typeof status.state === "string")
        add("deployment_status", { action: "created", deployment_status: { ...status, state: status.state.toLowerCase() } });
    } else {
      const pr = { ...row, labels: isRecord(row.labels) ? row.labels.nodes : [], head: { sha: row.headRefOid },
        state: "open", mergeable: row.mergeable === "CONFLICTING" ? false : null };
      if (c.watch === "review_requested") {
        const requests = isRecord(row.reviewRequests) ? row.reviewRequests.nodes : null;
        if (Array.isArray(requests)) for (const request of requests.slice(0, 20)) {
          const reviewer = request?.requestedReviewer;
          if (reviewer) add("pull_request", { action: "review_requested", pull_request: pr,
            ...(reviewer.login ? { requested_reviewer: reviewer } : { requested_team: reviewer }) });
        }
      } else add("pull_request", { action: c.watch === "pr_merged" ? "closed" : "synchronize", pull_request: pr });
    }
  }
  return { ok: true, items: unique(items.sort((a, b) => Date.parse(a.at!) - Date.parse(b.at!))), cursor: trigger.cursor };
}

/** A GitHub issue or pull request as a card, or why it is left out; null when it doesn't match. */
export function githubItem(config: Extract<TriggerConfig, { kind: "github" }>, raw: unknown, what: "issue" | "pull"): Found | null {
  const item = readGithubIssue(raw);
  const number = Number(item.number);
  if (!Number.isSafeInteger(number)) return null;
  if (what === "issue" && item.pull_request !== undefined) return null;
  if (what === "pull" && item.draft === true) return null;
  const labels = (item.labels ?? []).map(one => (one.name ?? "").toLowerCase());
  if (config.label !== null && !labels.includes(config.label.toLowerCase())) return null;
  const label = what === "issue" ? `GitHub issue #${number}` : `Pull request #${number}`;
  const key = `${what}:${number}`, at = item.updated_at || null;
  if (config.from !== "anyone" && !TEAM.has(item.author_association ?? "")) return { key, skip: "opened by someone without write access", label, at };
  if (!matchesGithub(config, item.user?.login, item.title, item.body)) return null;
  const login = item.user?.login || "someone";
  const branches = what === "pull" ? ` (${item.head?.ref ?? ""} → ${item.base?.ref ?? ""})` : "";
  return { key, at, title: item.title || label,
    description: `From ${what === "issue" ? "GitHub issue" : "pull request"} #${number} by @${login}${branches}:\n\n${item.body ?? ""}`.trim().slice(0, 4000),
    source: { kind: "github", label, url: item.html_url || null } };
}

/** A failed workflow run as a card: one card per failing commit on the watched branch. */
export function githubRunItem(config: Extract<TriggerConfig, { kind: "github" }>, raw: unknown): Found | null {
  const run = readGithubRun(raw);
  if (run.conclusion !== "failure" || (config.branch !== null && (run.head_branch ?? "") !== config.branch)) return null;
  const sha = run.head_sha ?? "";
  if (sha === "") return null;
  const name = run.name || "Checks";
  const commit = run.display_title ?? "";
  if (!matchesGithub(config, run.actor?.login, name, commit)) return null;
  return { key: `checks:${sha}`, at: run.created_at || null, title: `Checks failed on ${config.branch}: ${name}`,
    description: `From GitHub: “${name}” failed on ${config.branch} at ${sha.slice(0, 7)}${commit === "" ? "" : ` (${commit})`}.\nRun: ${run.html_url ?? ""}`,
    source: { kind: "github", label: `Failed check on ${config.branch}`, url: run.html_url || null } };
}

async function fetchGitHub(config: Extract<TriggerConfig, { kind: "github" }>, trigger: FlowTriggerRow, gh: Runner): Promise<Fetched> {
  if (lifecycle(config.watch)) return pollLifecycle(config, trigger, gh);
  const since = trigger.cursor ?? trigger.createdAt;
  // A label trigger follows the moment the label is added (issue events), so an old labeled issue that merely gets a comment makes no card.
  const labelEvents = config.watch === "issues" && config.label !== null;
  const path = labelEvents ? `repos/${config.repo}/issues/events?per_page=50`
    : config.watch === "issues" ? `repos/${config.repo}/issues?state=open&sort=created&direction=desc&per_page=30`
    : config.watch === "pulls" ? `repos/${config.repo}/pulls?state=open&sort=created&direction=desc&per_page=30`
    : `repos/${config.repo}/actions/runs?branch=${encodeURIComponent(config.branch ?? "main")}&status=failure&per_page=20`;
  let result;
  try { result = await gh("gh", ["api", "-H", "Accept: application/vnd.github+json", path], { timeoutMs: 20_000 }); }
  catch { return { ok: false, problem: "Couldn't run gh, GitHub's command-line tool. Install it and sign in with gh auth login." }; }
  if (result.code !== 0) {
    const line = `${result.stderr}\n${result.stdout}`.split("\n").map(one => one.trim()).find(one => one !== "") ?? "";
    return { ok: false, problem: /404|not found/i.test(line) ? `GitHub can't find ${config.repo}, or your GitHub login can't see it.`
      : /401|auth|login/i.test(line) ? "GitHub needs you to sign in again: run gh auth login." : `GitHub didn't answer: ${line.replace(/[^\x20-\x7e]/g, "").slice(0, 160)}` };
  }
  let body: unknown;
  try { body = JSON.parse(result.stdout); } catch { return { ok: false, problem: "GitHub's answer couldn't be read." }; }
  const created = Date.parse(trigger.createdAt);
  if (config.watch === "checks") {
    const runs = (readGithubRunList(body).workflow_runs ?? []).filter(one => Date.parse(one.created_at ?? "") > created);
    const items = runs.reverse().map(one => githubRunItem(config, one)).filter((one): one is Found => one !== null);
    return { ok: true, items: unique(items), cursor: trigger.cursor };
  }
  if (labelEvents) {
    const labeled = readGithubIssueEventList(body).filter(one => one.event === "labeled" && (one.label?.name ?? "").toLowerCase() === config.label!.toLowerCase()
      && Date.parse(one.created_at ?? "") > Date.parse(since)).reverse();
    const items = labeled.map(one => { const item = githubItem(config, one.issue, "issue"); return item === null ? null : { ...item, at: one.created_at || null }; }).filter((one): one is Found => one !== null);
    return { ok: true, items: unique(items), cursor: labeled.map(one => one.created_at ?? "").at(-1) ?? trigger.cursor };
  }
  // New issues and pull requests: opened after the trigger was added, oldest first; the key keeps each to one card.
  const what = config.watch === "pulls" ? "pull" : "issue";
  const items = readGithubIssueList(body).filter(one => Date.parse(one.created_at ?? "") > created).reverse().map(one => githubItem(config, one, what)).filter((one): one is Found => one !== null);
  return { ok: true, items, cursor: trigger.cursor };
}

const unique = (items: Found[]) => items.filter((item, index) => items.findIndex(one => one.key === item.key) === index);

export const LINEAR_URL = "https://api.linear.app/graphql";
export const LINEAR_QUERY = "query FlowTrigger($filter: IssueFilter) { issues(filter: $filter, first: 50, orderBy: updatedAt) { nodes { identifier title description url updatedAt state { name } team { key } labels { nodes { name } } } } }";

/** A Linear issue as a card; null when it doesn't match the trigger. */
export function linearItem(config: Extract<TriggerConfig, { kind: "linear" }>, raw: unknown): Found | null {
  const issue = readLinearIssue(raw);
  const identifier = issue.identifier ?? "";
  if (identifier === "") return null;
  const labels = linearLabelNames(issue).map(one => one.toLowerCase());
  if (config.team !== null && (issue.team?.key ?? "").toUpperCase() !== config.team) return null;
  if (config.state !== null && (issue.state?.name ?? "").toLowerCase() !== config.state.toLowerCase()) return null;
  if (config.label !== null && !labels.includes(config.label.toLowerCase())) return null;
  return { key: `linear:${identifier}`, at: issue.updatedAt || null, title: issue.title || identifier,
    description: `From Linear ${identifier}:\n\n${issue.description ?? ""}`.trim().slice(0, 4000),
    source: { kind: "linear", label: `Linear ${identifier}`, url: issue.url || null } };
}

async function fetchLinear(config: Extract<TriggerConfig, { kind: "linear" }>, trigger: FlowTriggerRow, io: TriggerIo): Promise<Fetched> {
  const key = readLinearKey(io.dir);
  if (key === null) return { ok: false, problem: "Needs a Linear API key. Add it on this flow's Triggers panel." };
  const since = trigger.cursor ?? trigger.createdAt;
  const filter: Record<string, unknown> = { updatedAt: { gt: since } };
  if (config.team !== null) filter["team"] = { key: { eqIgnoreCase: config.team } };
  if (config.state !== null) filter["state"] = { name: { eqIgnoreCase: config.state } };
  if (config.label !== null) filter["labels"] = { some: { name: { eqIgnoreCase: config.label } } };
  let response: Response;
  try {
    response = await io.fetch(LINEAR_URL, { method: "POST", headers: { "content-type": "application/json", authorization: key }, body: JSON.stringify({ query: LINEAR_QUERY, variables: { filter } }), signal: AbortSignal.timeout(20_000) });
  } catch { return { ok: false, problem: "Couldn't reach Linear." }; }
  let raw: unknown;
  try { raw = await response.json(); } catch { return { ok: false, problem: `Linear answered ${response.status} and it couldn't be read.` }; }
  const body = readLinearAnswer(raw);
  const errors = (body.errors ?? []).map(one => one.message ?? "");
  if (response.status === 401 || errors.some(one => /authenticat|api key/i.test(one))) return { ok: false, problem: "Linear didn't accept the key. Add a new one on this flow's Triggers panel." };
  if (!response.ok || errors.length > 0) return { ok: false, problem: `Linear said: ${(errors[0] ?? `status ${response.status}`).slice(0, 160)}` };
  const issues = (body.data?.issues?.nodes ?? []).sort((a, b) => (a.updatedAt ?? "").localeCompare(b.updatedAt ?? ""));
  const items = issues.map(one => linearItem(config, one)).filter((one): one is Found => one !== null);
  return { ok: true, items, cursor: issues.map(one => one.updatedAt ?? "").filter(one => one !== "").at(-1) ?? trigger.cursor };
}

// ------------------------------------------------------------ deliveries

/** v126: headers as Node's `headersDistinct` gives them, one value per line they arrived on, so a security header sent
 * twice is seen twice (Node's `headers` joins repeated custom headers with commas). */
export type HookDelivery = { headers: DistinctHeaders; body: Buffer };
/** `retryAfter` (seconds): a 429's Retry-After. */
export type HookAnswer = { status: number; said: string; retryAfter?: number };

/** A header that only describes the delivery (not a security header): its first value. */
const header = (delivery: HookDelivery, name: string) => delivery.headers[name]?.[0] ?? "";
function sameHex(expected: string, given: string): boolean {
  const a = Buffer.from(expected, "utf8"), b = Buffer.from(given, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** How a webhook trigger's deliveries are proven, before anything in them is read: its sender's signature over the raw
 * bytes with the current generation's secret. Null when proven (or unsigned); otherwise the refusal, which writes nothing. */
function proveHook(trigger: FlowTriggerRow, config: TriggerConfig, delivery: HookDelivery, dir: string, now: Date): { signedId: string | null } | HookAnswer {
  if (config.kind === "github") {
    const secret = readHookSecret(dir, trigger.id, trigger.hookCredential);
    if (secret === null) return { status: 401, said: "Signature doesn't match." };
    const proof = proveDelivery("github-style", secret, delivery.headers, delivery.body, now);
    return proof.ok ? { signedId: null } : { status: 401, said: proof.said };
  }
  if (config.kind === "linear") {
    const secret = readHookSecret(dir, trigger.id, trigger.hookCredential);
    if (secret === null) return { status: 401, said: "Paste Linear's signing secret on the flow's Triggers panel first." };
    const sent = delivery.headers["linear-signature"] ?? [];
    if (sent.length !== 1) return { status: 401, said: sent.length === 0 ? "The linear-signature header is missing." : "The linear-signature header was sent more than once." };
    return sameHex(createHmac("sha256", secret).update(delivery.body).digest("hex"), sent[0]!.trim().toLowerCase()) ? { signedId: null } : { status: 401, said: "Signature doesn't match." };
  }
  const sender = config.kind === "webhook" ? senderOf(config) : "none";
  if (sender === "none") return { signedId: null };
  const secret = readHookSecret(dir, trigger.id, trigger.hookCredential);
  if (secret === null) return { status: 401, said: `This webhook isn't set up yet: set up ${SENDER_WORDS[sender]} signing on the flow's Triggers panel first.` };
  const proof = proveDelivery(sender, secret, delivery.headers, delivery.body, now);
  return proof.ok ? { signedId: proof.signedId } : { status: 401, said: proof.said };
}

/** A webhook delivery at a trigger's secret address: prove it, read it, make at most the cards it names. Nothing runs here. */
export function receiveFlowHook(store: Store, token: string, delivery: HookDelivery, dir: string, now: Date): HookAnswer {
  // v126 floods (webhook-limits.ts): what doesn't prove itself is counted per address, and past the minute's limit is
  // answered 429 and does nothing. A delivery that proves itself is never refused by this count.
  const unproven = (address: string, answer: HookAnswer): HookAnswer => {
    const count = countUnproven(store, address, now);
    return count.over ? { status: 429, said: "Too many. Try again later.", retryAfter: count.retryAfterSeconds } : answer;
  };
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return unproven(UNKNOWN_ADDRESS, { status: 404, said: "No such address." });
  const trigger = store.flowTriggerByHook(hookHash(token));
  const config = trigger === null ? null : triggerConfigOf(trigger);
  if (trigger === null || config === null || !takesDeliveries(config)) return unproven(UNKNOWN_ADDRESS, { status: 404, said: "No such address." });
  if (!adapterPolicy({ caller: "service", capability: "none" }, undefined, source => source === "flow" && store.getFlow(trigger.flow) !== null).ok) return { status: 403, said: "No access to this flow." };
  const address = trigger.hookHash ?? UNKNOWN_ADDRESS;
  // An unsigned webhook has nothing to prove: every delivery to it counts (and it is lossy under a flood, by design).
  const unsigned = config.kind === "webhook" && senderOf(config) === "none";
  if (unsigned) { const counted = unproven(address, { status: 0, said: "" }); if (counted.status === 429) return counted; }
  if (delivery.body.length > HOOK_BYTES) return unsigned ? { status: 413, said: "Too large." } : unproven(address, { status: 413, said: "Too large." });
  // Proven over the raw bytes before anything in them is read; a refusal writes nothing, not even the last outcome.
  const proven = proveHook(trigger, config, delivery, dir, now);
  if ("status" in proven) return unsigned ? proven : unproven(address, proven);
  const note = (said: string) => { store.updateFlowTrigger(trigger.id, { lastAt: now.toISOString(), lastOutcome: said }, now); };
  // Every write a delivery makes is bound to the trigger as it was proven against (v126): its secret, settings, address
  // and state, read again in the same transaction. A change that landed meanwhile (a new secret, another sender, a new
  // address, a pause) means this delivery writes nothing at all.
  const written = (write: () => HookAnswer): HookAnswer => store.transact(() => {
    const current = store.getFlowTrigger(trigger.id);
    if (current === null || current.state !== "active" || current.hookCredential !== trigger.hookCredential || current.configJson !== trigger.configJson || current.hookHash !== trigger.hookHash) {
      return { status: 409, said: "This webhook changed while the delivery was read. Send it again." };
    }
    return write();
  });
  let payload: unknown;
  try { payload = JSON.parse(delivery.body.toString("utf8")); } catch { return { status: 400, said: "Send JSON." }; }
  let items: Found[] = [];
  if (config.kind === "github") {
    // Verify the signed bytes first. Only the canonical issue or pull link can reach a card.
    const itemKey = config.watch === "issues" ? "issue" : config.watch === "pulls" ? "pull_request" : null;
    const item = itemKey && isRecord(payload) ? payload[itemKey] : null;
    let screened = delivery.body.toString("utf8");
    if (isRecord(item) && typeof item["html_url"] === "string") {
      const link = safeLink(item["html_url"], [{ host: "github.com", subdomains: false }]);
      if (link && link !== item["html_url"]) {
        item["html_url"] = link;
        try { screened = JSON.stringify(payload); } catch { return { status: 400, said: "Invalid delivery." }; }
      }
    }
    const event = header(delivery, "x-github-event"), body = readGithubEvent(payload), action = body.action ?? "";
    const repository = body.repository?.full_name ?? "";
    if (event === "ping") return written(() => { note("GitHub connected."); return { status: 200, said: "Connected." }; });
    if (repository.toLowerCase() !== config.repo.toLowerCase()) return { status: 202, said: "Not this repository." };
    if (!lifecycle(config.watch) && looksSecret(screened)) return { status: 202, said: "Skipped a delivery containing a credential." };
    // A label trigger takes the moment its label is added (or an issue opened with it); a plain one takes new issues.
    const labeledNow = action === "labeled" && config.label !== null && (body.label?.name ?? "").toLowerCase() === config.label.toLowerCase();
    const found = config.watch === "issues" && event === "issues" && (action === "opened" || labeledNow) ? githubItem(config, body.issue, "issue")
      : config.watch === "pulls" && event === "pull_request" && ["opened", "ready_for_review", "labeled", "reopened"].includes(action) ? githubItem(config, body.pull_request, "pull")
      : config.watch === "checks" && event === "workflow_run" && action === "completed" ? githubRunItem(config, body.workflow_run) : lifecycleItem(config, event, payload);
    items = found === null ? [] : [found];
    // A signed workflow run on the watched branch is tidy's CI evidence too (task-tidy.md), green or red: recorded only
    // inside `written`, which re-proves the trigger is still active with the same config, credential and address.
    if (config.watch === "checks" && config.branch !== null && event === "workflow_run" && action === "completed") {
      const branch = config.branch;
      const recorded = written(() => { recordBranchCheckRun(store, { repo: config.repo, branch }, readGithubRun(body.workflow_run), now); return { status: 200, said: "Recorded." }; });
      if (recorded.status !== 200) return recorded;
    }
  } else if (config.kind === "linear") {
    const body = readLinearEvent(payload), sent = Number(body.webhookTimestamp);
    // Signed but stale: as unproven as no signature at all, so it counts toward the address's minute.
    if (!Number.isFinite(sent) || Math.abs(now.getTime() - sent) > 5 * 60_000) return unproven(address, { status: 401, said: "Too old." });
    if (body.type !== "Issue" || !["create", "update"].includes(body.action ?? "")) return { status: 202, said: "Ignored." };
    // A state trigger fires when the issue arrives in that state, not on every later edit there.
    const moved = body.action === "create" || body.updatedFrom?.stateId !== undefined || config.state === null;
    const found = moved ? linearItem(config, body.data) : null;
    items = found === null ? [] : [found];
  } else if (config.kind === "webhook") {
    // v126: read by its sender's reader (webhook-readers.ts): Sentry's and Vercel's check shape, action and scope before
    // an identity is claimed; the others pick their fields by dot-paths.
    const body = readWebhookPayload(payload);
    const sender = senderOf(config);
    const read = readDelivery(body, { sender, title: config.title, titleField: config.titleField, bodyField: config.bodyField, idField: config.idField ?? null, urlField: config.urlField ?? null, project: config.project ?? null, team: config.team ?? null });
    // A delivery's own key: an unsigned webhook's is what the sender says (as before); a signed one's only what its
    // signature covers — Standard Webhooks' signed id, or the raw bytes. Keys carry the sender, so nothing unsigned
    // stands for anything signed.
    const bodyHash = createHash("sha256").update(delivery.body).digest("hex");
    // A signed delivery id is outside words too: one that isn't a usable identity (padded, hidden characters, too long,
    // or looking like a key) is never a key; the delivery is received under its bytes, and made into nothing.
    const signedId = proven.signedId === null ? null : identityOf(proven.signedId);
    // An unsigned sender's own id is outside words too: judged as sent, and when it isn't a usable identity (padded,
    // hidden characters, too long, looking like a key) the delivery keys on its bytes instead, as when there is none.
    const saidId = header(delivery, "x-request-id") || header(delivery, "x-delivery-id") || header(delivery, "idempotency-key");
    const headerId = saidId === "" ? null : identityOf(saidId);
    const deliveryKey = sender === "none"
      ? `hook:${headerId?.ok === true ? headerId.id : bodyHash}`
      : signedId?.ok === true ? `v3:${sender}:wid:${signedId.id}` : `v3:${sender}:body:${bodyHash}`;
    if (signedId?.ok === false) items = [{ key: deliveryKey, skip: `its delivery id: ${signedId.why}`, label: "Webhook", at: null }];
    // Not for this flow: received under the delivery's own key, so it never uses up the identity of what it names.
    else if (read.kind === "ignored") return written(() => {
      const before = store.flowReceipt(trigger.id, deliveryKey);
      if (before !== null) return repeatAnswer(before);
      store.recordFlowReceipt(trigger.id, deliveryKey, "ignored", read.why, null, now);
      return { status: 202, said: `Ignored: ${read.why}.` };
    });
    else if (read.kind === "skip") items = [{ key: deliveryKey, skip: read.why, label: "Webhook", at: null }];
    else {
      // The outside thing's identity, when it has one, groups its deliveries: one card per issue or deployment.
      const key = read.identity === null ? deliveryKey : `v3:${sender}:id:${read.identity}`;
      items = [{ key, at: null, title: read.title, description: read.description,
        source: { kind: sender === "sentry" || sender === "vercel" ? sender : "webhook", label: read.label, url: read.url,
          verified: sender, external: { id: read.identity, url: read.url }, receipt: key } }];
    }
  }
  if (items.length === 0) return { status: 202, said: "Nothing for this flow." };
  // Every key is outside words until judged (v126): a GitHub or Linear identifier, like any identity, that is too long,
  // carries hidden characters or looks like a key is never a key — the delivery is received under its bytes instead,
  // and made into nothing.
  // (A webhook's identities were judged by its reader, raw, before its key was made: only GitHub's and Linear's here.)
  const deliveryBytes = createHash("sha256").update(delivery.body).digest("hex");
  if (config.kind !== "webhook") items = items.map(item => {
    const identity = item.key.slice(item.key.indexOf(":") + 1);
    const judged = identityOf(identity);
    // A fixed label: nothing of the refused identity is kept, not even in the words the panel shows.
    if (!judged.ok) return { key: `v3:${config.kind}:body:${deliveryBytes}`, skip: judged.why, label: "A delivery", at: null };
    if ("skip" in item) return item;
    // A signed GitHub or Linear delivery says, at its receipt, who proved it and what it names (v126) — a polled item
    // never does, so the two stay apart; nothing is inferred later from today's settings.
    const url = safeLink(item.source.url, config.kind === "github" ? [{ host: "github.com", subdomains: false }] : [{ host: "linear.app", subdomains: false }]);
    return { ...item, source: { ...item.source, url, verified: config.kind, external: { id: judged.id, url }, receipt: item.key } };
  });
  const by = config.kind === "github" ? "GitHub" : config.kind === "linear" ? "Linear" : "Webhook";
  return written(() => {
    // Received before (v126): said for what it was, never as a card that isn't there.
    const first = items[0]!;
    const before = items.length === 1 ? store.flowReceipt(trigger.id, first.key) : null;
    if (before !== null) return repeatAnswer(before);
    // The hourly card limit (v126), decided in this same transaction, counted when each card was made: a signed delivery
    // over it is held whole and made into its card when there's room; an unsigned one is turned away.
    const making = items.filter((item): item is Incoming & { at: string | null } => !("skip" in item));
    if (making.length > 0 && store.flowCardsAcceptedSince(trigger.id, new Date(now.getTime() - 3_600_000)) >= CARDS_PER_HOUR) {
      // Rejections are decided before anything is written: an unsigned one writes nothing at all.
      if (unsigned) return { status: 429, said: "Too many in the last hour. Try again later.", retryAfter: 3600 };
      if (store.heldFlowReceiptCount(trigger.id) >= HELD_AT_MOST) {
        // Turned away, written nowhere but the trigger's lasting count.
        store.noteFlowDeliveryDropped(trigger.id, now);
        return { status: 503, said: "Too many waiting already. Resend it later from the sender's delivery log." };
      }
      const item = making[0]!;
      // Screened and bounded whole before it is kept — its words as a card's are, and where it came from (label, link,
      // identity) as a delivery's are: a held item is never something a card couldn't hold.
      const words = flowCardText(item.title, item.description);
      const source = heldSourceOf(item.source, item.key);
      const problem = "problem" in words ? (words.problem.startsWith("That looks like a key") ? "it looked like it held a key or password" : words.problem) : source === null ? "where it came from couldn't be kept safely" : null;
      if (problem !== null || "problem" in words || source === null) {
        store.recordFlowTriggerEvent(trigger.id, item.key, null, problem, now);
        return { status: 202, said: `No new cards. Left out 1 item: ${problem}.` };
      }
      const held = JSON.stringify({ title: words.title, description: words.description, source, by } satisfies HeldItem);
      if (held.length > HELD_ITEM_BYTES) {
        store.recordFlowTriggerEvent(trigger.id, item.key, null, "too large to hold", now);
        return { status: 202, said: "No new cards. Left out 1 item: too large to hold." };
      }
      store.recordFlowReceipt(trigger.id, item.key, "held", null, held, now);
      if (store.claimFlowLimitNote(trigger.id, now)) note("Too many in the last hour: new deliveries are held until there's room.");
      return { status: 202, said: "Held: it will be added when there's room." };
    }
    const results = items.slice(0, CARDS_PER_CHECK).map(item => "skip" in item
      ? (store.recordFlowTriggerEvent(trigger.id, item.key, null, item.skip, now) ? { made: "skipped" as Made, note: `${item.label}: ${item.skip}` } : { made: "seen" as Made, note: null })
      : makeCard(store, trigger, config, item, by, now));
    const said = outcomeWords(results, false);
    note(said);
    // The sender's answer is made from public reasons, not edited out of the panel's words.
    return { status: 202, said: outcomeWords(results.map(one => ({ ...one, note: publicReason(one.note) })), false) };
  });
}

/** v126: a held delivery, kept whole until there's room for its card: its words (already screened), where it came from
 * and who sent it. */
type HeldItem = { title: string; description: string | null; source: FlowCardSource; by: string };
/** A held item's whole size, at most, as saved: room for the largest card-sized item there can be (a 200-character
 * title and 4,000-character details, a label and two 2,000-character links) with every character escaped six-fold in
 * JSON, so no item a card could hold is ever refused for its size. */
const HELD_ITEM_BYTES = 6 * (200 + 4_000 + 120 + 2 * 2_000 + 400) + 2_000;

/** Where a held delivery came from, made safe to keep: a bounded label and kind with nothing that looks like a key, a
 * link made safe (https, no user information, query or fragment), a screened identity. Null when it can't be. */
function heldSourceOf(source: FlowCardSource, key: string): FlowCardSource | null {
  const label = source.label.slice(0, 120), kind = source.kind.slice(0, 40);
  if (looksSecret(label) || looksSecret(kind)) return null;
  const id = source.external?.id == null ? null : identityOf(source.external.id);
  if (id !== null && !id.ok) return null;
  const url = safeLink(source.url, null);
  return { kind, label, url,
    ...(source.verified === undefined ? {} : { verified: source.verified.slice(0, 20) }),
    ...(source.external === undefined ? {} : { external: { id: id?.ok === true ? id.id : null, url: safeLink(source.external.url, null) } }),
    ...(source.receipt === undefined ? {} : { receipt: key.slice(0, 200) }) };
}

function readHeldItem(json: string): HeldItem | null {
  try {
    const raw = JSON.parse(json) as Record<string, unknown>;
    const source = raw["source"] as FlowCardSource | undefined;
    if (typeof raw["title"] !== "string" || (raw["description"] !== null && typeof raw["description"] !== "string") || typeof raw["by"] !== "string" || typeof source?.label !== "string" || typeof source.kind !== "string") return null;
    return { title: raw["title"], description: raw["description"] as string | null, source, by: raw["by"] };
  } catch { return null; }
}

/**
 * v126: make a trigger's held deliveries into their cards while the last hour has room, oldest first. Each card in its
 * own write transaction, which reads everything it acts on under the write lock: the trigger (still active, still
 * taking deliveries), the hour's room, the oldest held receipt, the flow; then the same guards intake has (a failing
 * run already owned by another card in the project is left out). The card and the receipt's move to accepted land
 * together, or neither does.
 */
export function drainHeldDeliveries(store: Store, trigger: FlowTriggerRow, now: Date): number {
  let added = 0;
  for (;;) {
    const step = store.transact(() => {
      const current = store.getFlowTrigger(trigger.id);
      const config = current === null ? null : triggerConfigOf(current);
      if (current === null || config === null || current.state !== "active" || !takesDeliveries(config)) return "stop" as const;
      if (store.flowCardsAcceptedSince(current.id, new Date(now.getTime() - 3_600_000)) >= CARDS_PER_HOUR) return "stop" as const;
      const next = store.heldFlowReceipts(current.id, 1)[0];
      if (next === undefined) return "stop" as const;
      const flow = store.getFlow(current.flow);
      const definition = flow === null ? null : flowDefinitionOf(flow);
      if (flow === null || definition === null || flow.state !== "active") return "stop" as const;
      const item = readHeldItem(next.itemJson);
      const words = item === null ? { problem: "it couldn't be read back" } : flowCardText(item.title, item.description);
      if (item === null || "problem" in words) { store.skipHeldReceipt(current.id, next.key, "problem" in words ? words.problem : "it couldn't be read back"); return "left" as const; }
      // One failing run is one fix, held or not: a card another trigger in this project already made for it wins.
      const filed = next.key.startsWith("checks:") ? checksCardOf(store, flow.repo, next.key) : null;
      if (filed !== null) { store.skipHeldReceipt(current.id, next.key, `already a card in ${filed}`); return "left" as const; }
      const card = store.addFlowCard({ flow: flow.id, title: words.title, description: words.description, stage: startZone(config, definition), by: item.by, byKind: "automation", source: item.source }, now);
      if (!store.acceptHeldReceipt(current.id, next.key, card, now)) throw new Error("a held delivery changed while its card was made");
      return "added" as const;
    });
    if (step === "stop") return added;
    if (step === "added") added++;
  }
}

/**
 * v126: a delivery refused before it could be read (too large, a body that wouldn't read): it proves nothing, so it
 * counts toward its address's minute like any unproven delivery. The answer to give instead when that count is over.
 */
export function hookRefusedUnread(store: Store, token: string, now: Date): HookAnswer | null {
  const trigger = /^[A-Za-z0-9_-]{20,64}$/.test(token) ? store.flowTriggerByHook(hookHash(token)) : null;
  const count = countUnproven(store, trigger?.hookHash ?? UNKNOWN_ADDRESS, now);
  return count.over ? { status: 429, said: "Too many. Try again later.", retryAfter: count.retryAfterSeconds } : null;
}

/** v126: a delivery received before, answered for what it was — never as a card that isn't there. */
function repeatAnswer(before: FlowReceipt): HookAnswer {
  return { status: 202, said: before.state === "accepted" ? "Already received." : before.state === "held" ? "Already received; waiting for room."
    : before.state === "skipped" ? `Already received; it wasn't added${before.note === null ? "" : `: ${publicReason(before.note)}`}.` : "Already received." };
}

/** Why an item was left out, as its sender is told (v126): reasons about what it sent, but never this installation's
 * flows or cards — a reason that names one is said without it. The full words stay on the signed-in panel. */
function publicReason(note: string | null): string | null {
  if (note === null) return null;
  const at = note.indexOf("already a card in");
  return at === -1 ? note : `${note.slice(0, at)}already on a card`;
}

/**
 * v126: a webhook's credentials change. A new secret is written whole at an address of its own (an id made for this
 * change alone, so a change racing it never writes there), and only then does the trigger point at it — only from the
 * secret and settings read here, so of two changes at once exactly one lands. No secret means "": nothing is ever
 * adopted from a place an unfinished change may have left something. The loser removes only what it wrote; the winner
 * removes the secret it replaced, as cleanup only (nothing points at it any more).
 */
function nextHookCredential(store: Store, trigger: FlowTriggerRow, secret: string | null, configJson: string | null, now: Date, dir: string, hookHash?: string): { ok: true } | { ok: false; message: string } {
  const credential = secret === null ? "" : randomBytes(16).toString("hex");
  if (secret !== null) {
    try { saveHookSecret(dir, trigger.id, secret, credential); } catch (error) { return { ok: false, message: error instanceof SecretStoreError ? error.message : "The secret couldn't be saved." }; }
  }
  if (!store.swapFlowHookCredential(trigger.id, { credential: trigger.hookCredential, configJson: trigger.configJson, hookHash: trigger.hookHash }, { credential, ...(hookHash === undefined ? {} : { hookHash }) }, configJson, now)) {
    dropHookSecret(dir, trigger.id, credential);
    return { ok: false, message: "That trigger changed meanwhile. Open it again." };
  }
  dropHookSecret(dir, trigger.id, trigger.hookCredential);
  return { ok: true };
}

/** A signing secret pasted on the secure panel behind the password, never in chat: Linear's, or a signed webhook's
 * sender's (Sentry's or Vercel's own, or a Standard or GitHub-style one made elsewhere). */
export function saveSigningSecret(store: Store, trigger: FlowTriggerRow, secret: string, now: Date, dir: string): { ok: true; said: string } | { ok: false; message: string } {
  const config = triggerConfigOf(trigger);
  const clean = secret.trim();
  if (config?.kind === "linear" && config.delivery === "webhook") {
    if (!/^[A-Za-z0-9_-]{16,200}$/.test(clean)) return { ok: false, message: "Paste the signing secret exactly as Linear shows it." };
    const saved = nextHookCredential(store, trigger, clean, null, now, dir);
    return saved.ok ? { ok: true, said: "Signing secret saved. Linear's deliveries can be proved now." } : saved;
  }
  if (config?.kind !== "webhook" || senderOf(config) === "none") return { ok: false, message: "That trigger doesn't take a signing secret. Choose who signs its deliveries first." };
  const sender = senderOf(config) as SigningSender;
  if (!secretShapeOk(sender, clean)) return { ok: false, message: SECRET_SHAPE_WORDS[sender] };
  const saved = nextHookCredential(store, trigger, clean, null, now, dir);
  return saved.ok ? { ok: true, said: `Signing secret saved. ${SENDER_WORDS[sender]} deliveries can be proved now; any earlier secret no longer works.` } : saved;
}

const SECRET_SHAPE_WORDS: Record<SigningSender, string> = {
  sentry: "Paste the Client Secret exactly as Sentry shows it on the integration (letters and digits, 32 to 128 of them).",
  vercel: "Paste the secret exactly as Vercel shows it (16 to 200 letters and digits).",
  standard: "Paste the secret exactly as the sender shows it: whsec_ followed by its key.",
  "github-style": "Paste the secret exactly as the sender shows it (16 to 200 characters, no spaces).",
};

/**
 * v126: a new secret for a webhook whose sender Toolroll makes secrets for (Standard Webhooks, GitHub-style), shown once.
 * Its address stays as it is (New address is its own action). Sentry's and Vercel's secrets are theirs, pasted instead.
 * The only place such a secret is made: creating a trigger (from the panel, the gallery or an import) never does.
 */
export function setUpFlowHook(store: Store, trigger: FlowTriggerRow, now: Date, dir: string): TriggerMade {
  const config = triggerConfigOf(trigger);
  if (config?.kind !== "webhook" || trigger.state === "removed") return { ok: false, message: "Only a webhook trigger is set up here." };
  const sender = senderOf(config);
  if (sender === "none" || !makesSecret(sender)) return { ok: false, message: sender === "none" ? "An unsigned webhook has no secret. Choose who signs its deliveries first." : `${SENDER_WORDS[sender]} makes its own secret: paste it here instead.` };
  const secret = makeSecret(sender);
  // A webhook with no address yet (made by the gallery or an import, where no one was shown one) gets its address with
  // its secret, both shown together once. One that has an address keeps it — a replaced secret, a set-up after its
  // sender changed — because the sender already has it.
  const first = trigger.hookHash === null;
  const token = first ? randomBytes(24).toString("base64url") : null;
  const saved = nextHookCredential(store, trigger, secret, null, now, dir, token === null ? undefined : hookHash(token));
  if (!saved.ok) return saved;
  const base = readHooksBase(dir);
  return first
    ? { ok: true, id: trigger.id, said: `Set up. Copy the address and the secret now; neither is shown again. Give both to whatever sends ${SENDER_WORDS[sender]} deliveries here.`,
      reveal: { path: `${HOOK_PATH}${token}`, address: base === null ? null : `${base}${HOOK_PATH}${token}`, secret } }
    : { ok: true, id: trigger.id, said: `New secret made; any earlier one no longer works. Copy it now; it isn't shown again. The address stays as it is.`,
      reveal: { path: "", address: null, secret } };
}

/**
 * v126: change who signs a webhook's deliveries, in place: the trigger keeps its id, address and what it has received
 * (keys carry the sender, so nothing received unsigned stands for anything signed). Its credentials move to the next
 * generation with no secret: it isn't ready until it is set up again. Settings the new sender doesn't read are left out.
 */
export function changeFlowHookSender(store: Store, trigger: FlowTriggerRow, sender: unknown, actor: string, now: Date, dir: string): { ok: true; said: string } | { ok: false; message: string } {
  const config = triggerConfigOf(trigger);
  const flow = store.getFlow(trigger.flow);
  const definition = flow === null ? null : flowDefinitionOf(flow);
  if (config?.kind !== "webhook" || flow === null || definition === null || trigger.state === "removed") return { ok: false, message: "Only a webhook trigger's sender can change." };
  if (typeof sender !== "string" || !(WEBHOOK_SENDERS as readonly string[]).includes(sender)) return { ok: false, message: "Choose who signs its deliveries." };
  const next = sender as WebhookSender;
  if (next === senderOf(config)) return { ok: true, said: "Nothing changed." };
  const provider = next === "sentry" || next === "vercel";
  const keep = (value: string | null | undefined) => value ?? undefined;
  let changed: TriggerConfig;
  try {
    changed = validateTriggerConfig({ kind: "webhook", title: config.title, sender: next, zone: keep(config.zone),
      ...(provider ? { project: keep(config.project), ...(next === "vercel" ? { team: keep(config.team) } : {}) }
        : { titleField: keep(config.titleField), bodyField: keep(config.bodyField), idField: keep(config.idField), urlField: keep(config.urlField) }) }, { store, flow, definition, actor });
  } catch (error) { return { ok: false, message: error instanceof Error ? error.message : "That sender can't be used here." }; }
  const moved = nextHookCredential(store, trigger, null, JSON.stringify(changed), now, dir);
  if (!moved.ok) return moved;
  return { ok: true, said: next === "none" ? "Now unsigned: anyone with its address can add cards."
    : makesSecret(next) ? `Now signed by ${SENDER_WORDS[next]}. Set it up (its address and secret are shown together) before deliveries are taken: until then they are refused.`
    : `Now signed by ${SENDER_WORDS[next]}. Paste ${SENDER_WORDS[next]}'s secret before deliveries are taken: until then they are refused.` };
}

/**
 * v126: which project (and, for Vercel, team) a Sentry or Vercel webhook takes deliveries from, set in place: the
 * trigger keeps its id, address, secret and history; blank takes any project the secret covers. Only from the settings
 * read here, so a change racing it doesn't land on top of it.
 */
export function setFlowHookScope(store: Store, trigger: FlowTriggerRow, scope: { project: unknown; team: unknown }, actor: string, now: Date): { ok: true; said: string } | { ok: false; message: string } {
  const config = triggerConfigOf(trigger);
  const flow = store.getFlow(trigger.flow);
  const definition = flow === null ? null : flowDefinitionOf(flow);
  if (config?.kind !== "webhook" || flow === null || definition === null || trigger.state === "removed") return { ok: false, message: "Only a webhook trigger is scoped here." };
  const sender = senderOf(config);
  if (sender !== "sentry" && sender !== "vercel") return { ok: false, message: "Only a Sentry or Vercel webhook is scoped to a project." };
  const words = (value: unknown) => typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
  let changed: TriggerConfig;
  try {
    changed = validateTriggerConfig({ kind: "webhook", title: config.title, sender, zone: config.zone ?? undefined, project: words(scope.project), ...(sender === "vercel" ? { team: words(scope.team) } : {}) }, { store, flow, definition, actor });
  } catch (error) { return { ok: false, message: error instanceof Error ? error.message : "That scope can't be used." }; }
  if (!store.swapFlowHookCredential(trigger.id, { credential: trigger.hookCredential, configJson: trigger.configJson, hookHash: trigger.hookHash }, { credential: trigger.hookCredential }, JSON.stringify(changed), now)) {
    return { ok: false, message: "That trigger changed meanwhile. Open it again." };
  }
  const project = changed.kind === "webhook" ? changed.project ?? null : null;
  return { ok: true, said: project === null ? `Any ${SENDER_WORDS[sender]} project this secret covers can add cards.` : `Only deliveries from ${project} add cards now.` };
}

/** Whether a webhook trigger can prove its deliveries: an unsigned webhook always (its address is all it has), the others
 * once the current generation's secret is saved. */
export function hookReady(trigger: FlowTriggerRow, dir: string | null): boolean {
  const config = triggerConfigOf(trigger);
  if (config === null || !takesDeliveries(config)) return false;
  if (config.kind === "webhook" && senderOf(config) === "none") return true;
  return dir !== null && readHookSecret(dir, trigger.id, trigger.hookCredential) !== null;
}

// ------------------------------------------------------ public forms (v84)

export const FORM_PATH = "/hooks/form/";
/** At most this many cards an hour from one shared form. */
const FORM_CARDS_PER_HOUR = 30;

/** Share a button as a secret link anyone can fill in, without signing in. The link is shown once; only its hash is kept. */
export function shareFlowButton(store: Store, trigger: FlowTriggerRow, now: Date, dir: string | null): TriggerMade {
  if (triggerConfigOf(trigger)?.kind !== "button" || trigger.state === "removed") return { ok: false, message: "Only a button can be shared as a form." };
  const token = randomBytes(24).toString("base64url");
  store.updateFlowTrigger(trigger.id, { hookHash: hookHash(token) }, now);
  const base = readHooksBase(dir);
  return { ok: true, id: trigger.id, said: "Form link made. Copy it now; it isn't shown again.", reveal: { path: `${FORM_PATH}${token}`, address: base === null ? null : `${base}${FORM_PATH}${token}`, secret: null } };
}

export function stopSharingFlowButton(store: Store, trigger: FlowTriggerRow, now: Date): void {
  store.updateFlowTrigger(trigger.id, { hookHash: null }, now);
}

const FORM_CSS = `
:root{color-scheme:light dark;--bg:#f7f7f5;--card:#fff;--text:#1c1d1b;--muted:#666a63;--line:#dcded8;--accent:#2d5a45}
@media (prefers-color-scheme:dark){:root{--bg:#141614;--card:#1d201d;--text:#ecefe9;--muted:#9ea39a;--line:#343934;--accent:#8fd0ae}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:560px;margin:0 auto;padding:40px 16px}h1{font-size:1.5rem;margin:0 0 20px}.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:20px}
label{display:grid;gap:6px;margin:0 0 16px;font-weight:600}input,textarea{font:inherit;color:inherit;background:transparent;border:1px solid var(--line);border-radius:10px;padding:10px 12px;width:100%}
textarea{min-height:96px;resize:vertical}button{font:inherit;font-weight:600;border:0;border-radius:10px;padding:12px 18px;min-height:44px;background:var(--accent);color:var(--bg);cursor:pointer}
p{color:var(--muted)}.trap{position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden}a{color:var(--accent)}
`;

/** The public page: the button's name and its questions, nothing about the flow, the project or anyone in it. */
function formHtml(label: string, body: Html): string {
  return htmlString(bareInlineDocument({ title: label, style: FORM_CSS, body, noindex: true }));
}

/** The page's bytes (the public route writes them itself, with its own headers). */
export type FormAnswer = { status: number; html: string };

/** How long after its page was shown a public form's submission is accepted; a faster one is taken for a bot's. */
export const FORM_MIN_AGE_MS = 2000;

/** GET a shared form: its questions. */
export function flowFormPage(store: Store, token: string, now: Date): FormAnswer {
  const trigger = /^[A-Za-z0-9_-]{20,64}$/.test(token) ? store.flowTriggerByHook(hookHash(token)) : null;
  const config = trigger === null ? null : triggerConfigOf(trigger);
  if (trigger === null || config?.kind !== "button") return { status: 404, html: formHtml("Not found", html`<p>This form isn't available. Ask whoever shared it for a new link.</p>`) };
  if (!adapterPolicy({ caller: "anonymous", capability: "none" }, undefined, source => source === "flow" && store.getFlow(trigger.flow) !== null).ok) return { status: 403, html: "" };
  const fields = config.questions.map((question, index) => html`<label>${question}${index === 0 ? html`<input name="a${index}" required maxlength="200" autocomplete="off">` : html`<textarea name="a${index}" maxlength="3000"></textarea>`}</label>`);
  // Signed out by nature: no session, so no CSRF; the trap, the shown time and the hourly limit guard it. It posts back to its own address.
  return { status: 200, html: formHtml(config.label, html`<h1>${config.label}</h1>${postForm("", html`${fields}<div class="trap" aria-hidden="true"><label>Leave this empty<input name="website" tabindex="-1" autocomplete="off"></label></div><input type="hidden" name="t" value="${now.getTime()}"><button>Send</button>`, { signedOut: true })}`) };
}

/** POST a shared form: at most one card per submission, keys refused, a limit per hour, and quiet about what a bot did wrong. */
export function receiveFlowForm(store: Store, token: string, fields: URLSearchParams, now: Date): FormAnswer {
  const trigger = /^[A-Za-z0-9_-]{20,64}$/.test(token) ? store.flowTriggerByHook(hookHash(token)) : null;
  const config = trigger === null ? null : triggerConfigOf(trigger);
  if (trigger === null || config?.kind !== "button") return flowFormPage(store, token, now);
  if (!adapterPolicy({ caller: "anonymous", capability: "none" }, undefined, source => source === "flow" && store.getFlow(trigger.flow) !== null).ok) return { status: 403, html: "" };
  const again = html`<p><a href="${FORM_PATH + token}">Send another</a></p>`;
  const thanks = formHtml(config.label, html`<p>Thanks — it's been sent.</p>${again}`);
  // A filled trap, or a page posted faster than a person could, gets thanks and makes nothing.
  const form = readFormSubmission(fields, config.questions.length);
  const shown = Number(form.t);
  if ((form.website ?? "") !== "" || !Number.isFinite(shown) || now.getTime() - shown < FORM_MIN_AGE_MS || now.getTime() - shown > 86_400_000) return { status: 200, html: thanks };
  const recent = store.handle.prepare("SELECT COUNT(*) AS n FROM flow_trigger_event WHERE trigger = ? AND key LIKE 'form:%' AND at > ?").get(trigger.id, new Date(now.getTime() - 3_600_000).toISOString());
  if (Number(recent?.["n"] ?? 0) >= FORM_CARDS_PER_HOUR) return { status: 429, html: formHtml(config.label, html`<p>Too many sent in the last hour. Try again later.</p>`) };
  const answers = form.answers.map((answer, index) => (answer ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, index === 0 ? 200 : 3000));
  if (answers[0] === "") return { status: 400, html: formHtml(config.label, html`<p>Answer “${config.questions[0]!}” first.</p>${again}`) };
  const details = config.questions.slice(1).map((question, index) => answers[index + 1] === "" ? null : `${question}\n${answers[index + 1]}`).filter(one => one !== null).join("\n\n");
  const made = makeCard(store, trigger, config, { key: `form:${now.toISOString()}:${randomUUID().slice(0, 8)}`, title: answers[0]!, description: `From the “${config.label}” form:\n\n${details}`.trim(), source: { kind: "form", label: `Form: ${config.label}`, url: null } }, "Form", now);
  if (made.made !== "added") return { status: 400, html: formHtml(config.label, html`<p>${made.note?.includes("key or password") ? "That looks like it holds a key or password. Take it out and send again." : "That couldn't be sent."}</p>${again}`) };
  store.updateFlowTrigger(trigger.id, { lastAt: now.toISOString(), lastOutcome: "Someone sent the form." }, now);
  return { status: 200, html: thanks };
}

/** Tidy's CI evidence (docs/plans/task-tidy.md): the watched branch's recent completed workflow runs, read through the
 * person's own gh login. Recorded only while the trigger still watches exactly that repository and branch once GitHub
 * answered; any failure records nothing (tidy then keeps the notices). */
async function observeBranchRuns(store: Store, trigger: FlowTriggerRow, config: Extract<TriggerConfig, { kind: "github" }>, gh: Runner, now: Date): Promise<void> {
  if (config.branch === null) return;
  const branch = config.branch;
  let result;
  try {
    result = await gh("gh", ["api", "-H", "Accept: application/vnd.github+json", `repos/${config.repo}/actions/runs?branch=${encodeURIComponent(branch)}&status=completed&per_page=50`], { timeoutMs: 20_000 });
  } catch { return; }
  if (result.code !== 0) return;
  let body: unknown;
  try { body = JSON.parse(result.stdout); } catch { return; }
  const runs = [...readGithubRunList(body).workflow_runs ?? []];
  // A few older failure cards' own runs, so tidy can tell whether each was a push to this branch (task-tidy.md).
  for (const id of unprovenNoticeRuns(store, trigger.id, config.repo)) {
    try {
      const one = await gh("gh", ["api", "-H", "Accept: application/vnd.github+json", `repos/${config.repo}/actions/runs/${id}`], { timeoutMs: 20_000 });
      if (one.code === 0) runs.push(readGithubRun(JSON.parse(one.stdout)));
    } catch { /* read again next time */ }
  }
  // Re-proved and recorded in one transaction: a trigger paused or changed meanwhile records nothing.
  store.transact(() => {
    const current = store.getFlowTrigger(trigger.id);
    const still = current === null ? null : triggerConfigOf(current);
    if (current === null || current.state !== "active" || current.configJson !== trigger.configJson || still === null || still.kind !== "github" || still.watch !== "checks" || still.repo !== config.repo || still.branch !== branch) return;
    for (const run of runs) recordBranchCheckRun(store, { repo: config.repo, branch }, run, now);
  });
}
