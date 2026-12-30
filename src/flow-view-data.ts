import { workflowProgress } from "./workflow-progress.js";
import { HIDDEN_QUESTION, flaggedQuestion } from "./helper-question.js";
import { flowAccess } from "./flow-access.js";
import { seesFlow } from "./flow-visible.js";
/**
 * Pure non-HTML flow list, automation, and wait projections shared by the engine API,
 * Home asks, and the console flows renderer.
 */
import { liveAttemptOf, steerControlsFor } from "./steer-controls.js";
import type { BrowserFlowCard, BrowserFlowTrigger, BrowserFlowView } from "./browser-workspace.js";
import { browserViewOf } from "./flow-browser.js";
import { flowDefinitionOf, draftFor, NO_REPLY_MOVE_ON } from "./flow-engine.js";
import { describeStandingOrder } from "./flow-schedule.js";
import { flowInsights, troubleWords } from "./flow-insights.js";
import { toPerson } from "./flow-approved.js";
import { flowChoiceAt, flowPersonOf, readFlowSend, type FlowSendContent } from "./flow-send.js";
import { shownOutputs } from "./contracts/stage-output.js";
import { readSkillStepSession } from "./skill-step-runtime.js";
import { parseSortDecision, sortChip } from "./flow-sort.js";
import { flowSecretNames, readEmailSettings, sendingReady } from "./flow-actions.js";
import { itemCaption, whyLines } from "./flow-items.js";
import { readFlowSecrets } from "./flow-secrets.js";
import { flowResultCard } from "./flow-result-card.js";
import { flowCardTaskLine } from "./flow-card-task.js";
import { googleConnected } from "./google-mail.js";
import { mailboxReady } from "./mailbox.js";
import { projectToolsOf, secretsSetFor, toolStanding } from "./project-tools.js";
import { labelOf, nameOf } from "./subagent-admin.js";
import { callWords, receiptWords } from "./subagent-tools.js";
import { undoFor } from "./subagent-week.js";
import { flowFingerprint } from "./flow-live.js";
import { hostOf, linkWords, provedWords, snapshotOf } from "./task-source.js";
import { SENDER_WORDS } from "./webhook-signing.js";
import { READER_CAPTURED } from "./webhook-readers.js";
import { canCheckTrigger, canPressTrigger, describeTrigger, FLOW_TRIGGER_KINDS, FLOW_TRIGGER_WORDS, githubRepoOf, HOOK_PATH, hookReady, planeStatusLink, readHooksBase, readLinearKey, senderOf, takesDeliveries, triggerConfigOf, triggerHeadline, type TriggerConfig } from "./flow-triggers.js";
import { unattendedViewOf } from "./flow-unattended.js";
import { BLOCK_GROUPS, withBlock } from "./workflow-blocks.js";
import { stepKinds } from "./workflow-kinds.js";
import { deciderOf, FLOW_COLORS, optionLines, type FlowStage } from "./flows.js";
import { nightlyHealthWords } from "./nightly-check.js";
import { scaledMs } from "./flow-clock.js";
import { projectName } from "./project.js";
import { workflowProject } from "./workflow-edit.js";
import type { FlowCardRow, FlowRow, FlowTriggerRow, Store, SubagentQuestionRow } from "./store.js";

/** One trigger's few words: a button's press, else its headline (what the Flows list and the Mac app both show). */
function oneTriggerWords(store: Store, trigger: FlowTriggerRow, viewer: string): string | null {
  const config = triggerConfigOf(trigger);
  if (config === null) return null;
  return config.kind === "button" ? `When someone presses ${config.label}` : triggerHeadline(config, store, viewer).name;
}

/** What starts a flow, in a few words: its active triggers, else the paused ones, else that cards are added by hand. */
function triggerWords(store: Store, triggers: readonly FlowTriggerRow[], viewer: string): string {
  const shown = triggers.filter(one => one.state === "active");
  const pick = shown.length > 0 ? shown : triggers.filter(one => one.state === "paused");
  const words = pick.flatMap(one => { const said = oneTriggerWords(store, one, viewer); return said === null ? [] : [said]; });
  if (words.length === 0) return "Cards added by hand";
  return words.length === 1 ? words[0]! : `${words[0]!} and ${words.length - 1} more`;
}

export type AutomationGroup = "needs" | "running" | "on" | "paused";
/** The most flows GET /engine/automations sends, and the longest last result it sends for a trigger. */
const AUTOMATIONS_MAX = 100;
const AUTOMATION_OUTCOME_MAX = 200;

/** One trigger as the Mac app's Automations screen reads it (contracts/engine-api.ts automationsSchema). */
type AutomationTrigger = {
  id: number; kind: string; words: string; state: "active" | "paused"; nextAt: string | null; lastAt: string | null; lastOutcome: string | null;
  failures: number; canPress: boolean; canCheck: boolean; label: string | null; questions: string[] | null; resumeRunsNow: boolean;
};
/** One flow as the Flows list groups it, as data (contracts/engine-api.ts automationsSchema). */
export type Automation = {
  id: number; name: string; project: string | null; group: AutomationGroup; starts: string; nextAt: string | null;
  waiting: number; inProgress: number; trouble: string | null; triggers: AutomationTrigger[];
};

const isoOrNull = (at: string | null): string | null => {
  const ms = at === null ? NaN : Date.parse(at);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

function nightlyHealthOf(store: Store, flow: FlowRow): string | null {
  const nightly = store.flowTriggers(flow.id).find(one => one.state === "active" && triggerConfigOf(one)?.kind === "schedule" && (triggerConfigOf(one) as { order?: { check?: unknown } }).order?.check !== undefined);
  return nightly === undefined ? null : nightlyHealthWords(store, flow.repo, nightly.updatedAt, new Date());
}

/** What the store knows about one flow now: its row's facts (the HTML row and the JSON both read these), and what the
 * HTML row also needs (the first card waiting, the button to start, the trigger that failed or ran last). */
export function automationFacts(store: Store, flow: FlowRow, now: Date, viewer: string) {
  const cards = store.flowCards(flow.id, false);
  const definition = flowDefinitionOf(flow);
  const kindOf = (card: FlowCardRow) => definition?.stages.find(one => one.id === card.stage)?.kind ?? "";
  const waiting = cards.filter(card => ["approval", "choose"].includes(kindOf(card)) || readSkillStepSession(card) !== null);
  const triggers = store.flowTriggers(flow.id).filter(one => one.state !== "removed");
  const active = triggers.filter(one => one.state === "active");
  const button = active.flatMap(one => { const config = triggerConfigOf(one); return config?.kind === "button" ? [{ id: one.id, label: config.label }] : []; })[0];
  const trouble = troubleWords(flowInsights(store, flow, now, 7)) ?? nightlyHealthOf(store, flow);
  const next = active.map(one => one.nextAt).filter((one): one is string => one !== null).sort()[0];
  const group: AutomationGroup = waiting.length > 0 ? "needs" : cards.length > 0 ? "running" : active.length > 0 ? "on" : "paused";
  const wire: AutomationTrigger[] = triggers.map(one => {
    const config = triggerConfigOf(one);
    const state = one.state === "active" ? "active" as const : "paused" as const;
    const nextAt = isoOrNull(one.nextAt);
    return {
      id: one.id, kind: one.kind, words: oneTriggerWords(store, one, viewer) ?? one.kind, state, nextAt, lastAt: isoOrNull(one.lastAt),
      lastOutcome: one.lastOutcome === null ? null : one.lastOutcome.slice(0, AUTOMATION_OUTCOME_MAX), failures: one.failures,
      canPress: canPressTrigger(one), canCheck: state === "active" && config !== null && canCheckTrigger(config),
      label: config?.kind === "button" ? config.label : null, questions: config?.kind === "button" ? [...config.questions] : null,
      resumeRunsNow: false,
    };
  });
  const automation: Automation = {
    id: flow.id, name: flow.name, project: projectName(flow.repo) || null, group, starts: triggerWords(store, triggers, viewer), nextAt: next === undefined ? null : isoOrNull(next),
    waiting: waiting.length, inProgress: cards.length, trouble, triggers: wire,
  };
  return { automation, firstWaiting: waiting[0] === undefined ? null : { card: waiting[0], kind: kindOf(waiting[0]) }, button, active };
}

/** Every flow given that this person may see, as the Flows list groups it, for GET /engine/automations: at most AUTOMATIONS_MAX, newest first. */
export function automationsOf(store: Store, flows: readonly FlowRow[], now: Date, viewer: string): Automation[] {
  return flows.filter(flow => seesFlow(flow, viewer)).slice(0, AUTOMATIONS_MAX).map(flow => automationFacts(store, flow, now, viewer).automation);
}

/** Why a card waits on this person now (docs/plans/home-other-asks.md part 4, v2.3). */
export type FlowCardWait = { decide: boolean; choose: boolean; answer: boolean; browser: boolean; reply: boolean; skill: boolean };
export function flowCardWaitsOn(store: Store, flow: FlowRow, card: FlowCardRow, viewer: { name: string; approver: boolean },
  reads: { stage?: FlowStage | undefined; asked?: SubagentQuestionRow | null; choosing?: { person: string } | null; browser?: { status: string } | null } = {}): FlowCardWait {
  const none: FlowCardWait = { decide: false, choose: false, answer: false, browser: false, reply: false, skill: false };
  if (!viewer.approver || card.state !== "active") return none;
  const stage = "stage" in reads ? reads.stage : flowDefinitionOf(flow)?.stages.find(one => one.id === card.stage);
  const asked = "asked" in reads ? reads.asked ?? null : store.openSubagentQuestionOn(card.id, card.entry);
  const answer = asked !== null && asked.state === "open" && asked.askedOf === viewer.name && store.getSubagent(asked.subagent) !== null;
  if (stage === undefined) return { ...none, answer };
  const decider = stage.kind === "approval" ? deciderOf(stage, flow) : null;
  const subagentDeciding = stage.subagent !== undefined && card.waiting !== null && card.waiting.endsWith(" is deciding");
  const choosing = stage.kind !== "choose" ? null : "choosing" in reads ? reads.choosing ?? null : flowChoiceAt(store, card.id, card.entry);
  const browser = stage.kind !== "check" || stage.browser !== true ? null : "browser" in reads ? reads.browser ?? null : browserViewOf(store, flow);
  const wait = stage.wait ?? { for: "reply" as const };
  return {
    decide: stage.kind === "approval" && (decider === null || decider === viewer.name) && !subagentDeciding,
    choose: choosing !== null && choosing.person === viewer.name,
    answer,
    skill: stage.kind === "skill" && readSkillStepSession(card) !== null && flowPersonOf(card, flow) === viewer.name,
    browser: browserWaitOn(card, stage, browser) && store.accountOf(viewer.name)?.projects === null,
    reply: stage.kind === "wait" && wait.for === "reply" && card.waiting !== null && card.waiting.startsWith("No reply after ") && card.waiting.endsWith(NO_REPLY_MOVE_ON)
      && flowPersonOf(card, flow) === viewer.name,
  };
}

/** A check zone's card waiting for browser use (flow-browser.ts): the flow's browser isn't allowed and the card says so. */
function browserWaitOn(card: Pick<FlowCardRow, "state" | "waiting">, stage: FlowStage | undefined, browser: { status: string } | null): boolean {
  return card.state === "active" && stage?.kind === "check" && stage.browser === true && browser !== null && browser.status !== "allowed"
    && card.waiting !== null && card.waiting.startsWith(`${stage.title} starts a browser`);
}

function resendWords(config: TriggerConfig): string {
  if (config.kind === "github") return "GitHub doesn't retry on its own: resend them from the repository's Settings → Webhooks → this webhook → Recent Deliveries → Redeliver.";
  if (config.kind === "linear") return "Linear may retry a refused delivery. Look in the webhook's settings in Linear for its recent deliveries; any it doesn't resend can't be recovered here.";
  const sender = config.kind === "webhook" ? senderOf(config) : "none";
  return sender === "vercel" ? "Vercel retries refused deliveries for up to a day, so some may still arrive. Its webhook's delivery attempts are listed in Vercel's webhook settings; any it gives up on are lost."
    : sender === "sentry" ? "Sentry may retry a refused delivery. Your Internal Integration's Dashboard in Sentry (Developer Settings) shows its request log; any it doesn't resend are lost, though new alerts for the same issues still arrive."
    : "The sender may retry. Look in its webhook delivery log and resend from there if it offers it; any it doesn't resend are lost.";
}

function hookView(trigger: FlowTriggerRow, config: TriggerConfig, dir: string | null): NonNullable<BrowserFlowTrigger["hook"]> {
  const ready = hookReady(trigger, dir);
  const dropped = trigger.droppedCount > 0 && trigger.droppedSince !== null ? { count: trigger.droppedCount, since: trigger.droppedSince, resend: resendWords(config) } : null;
  if (config.kind !== "webhook") return { ready, needsSecret: config.kind === "linear", sender: null, makesSecret: false, warning: null, readerNote: null, dropped, scope: null };
  const sender = senderOf(config);
  const warning = trigger.hookHash === null && (sender === "none" || ready) ? "No address yet: choose New address to make one and give it to the sender."
    : sender === "none" ? "Unsigned: anyone with its address can add cards. Choose who signs its deliveries to close that."
    : !ready ? `Not set up: its deliveries are refused until ${sender === "sentry" || sender === "vercel" ? `${SENDER_WORDS[sender]}'s secret is pasted (with New address for the address to give it)` : "it is set up"}.`
    : (sender === "sentry" || sender === "vercel") && config.project == null ? `Any ${SENDER_WORDS[sender]} project this secret covers can add cards. Name the project to narrow it.`
    : null;
  const repeats = sender === "github-style" ? "Identical requests count once. If the sender must send the same request again and have it count, use Standard Webhooks." : null;
  const readerNote = (sender === "sentry" || sender === "vercel") && !READER_CAPTURED[sender]
    ? `Reader unverified: Toolroll reads ${SENDER_WORDS[sender]} deliveries from ${SENDER_WORDS[sender]}'s documented examples; no real delivery has been checked yet.` : null;
  return { ready, needsSecret: sender === "sentry" || sender === "vercel", sender, makesSecret: sender === "standard" || sender === "github-style", warning, readerNote: [readerNote, repeats].filter(one => one !== null).join(" ") || null, dropped,
    scope: sender === "sentry" || sender === "vercel" ? { project: config.project ?? null, team: config.team ?? null } : null };
}

const historyText = (event: { fromStage: string | null; toStage: string; outcome: string; actor: string; note: string | null }, title: (id: string) => string, sorts: ReadonlySet<string> = new Set()): string => {
  const who = event.actor === "flow" ? "" : ` by ${event.actor}`;
  const note = event.note === null ? "" : `: ${event.note}`;
  switch (event.outcome) {
    case "created": return `Added to ${title(event.toStage)}${who}`;
    case "approved": return `Approved${who}${note}`;
    case "sent-back": return `Sent back to ${title(event.toStage)}${who}${note}`;
    case "fail": return `Moved to ${title(event.toStage)} after a problem${note}`;
    case "cancelled": return event.note?.startsWith("Ignored") ? `Ignored${who}${event.note.slice("Ignored".length)}` : `Cancelled${who}`;
    case "ok": return event.fromStage !== null && sorts.has(event.fromStage) ? `Sorted into ${title(event.toStage)}` : `Moved on to ${title(event.toStage)}${note}`;
    default: return `Moved to ${title(event.toStage)}${who}${note}`;
  }
};

/** One flow's canvas for one person. */
export function flowView(store: Store, flow: FlowRow, viewer: { name: string; approver: boolean }, selectedCard: number | null, setup: { dir: string | null; repos: readonly string[]; startTrigger?: number | null; sortReady?: boolean; toolHome?: string | undefined; now?: Date } = { dir: null, repos: [] }): BrowserFlowView {
  const definition = flowDefinitionOf(flow);
  const stages = definition?.stages ?? [];
  const browserNow = browserViewOf(store, flow);
  const browser = browserNow === null ? null : { ...browserNow, canApprove: viewer.approver && store.accountOf(viewer.name)?.projects === null };
  const title = (id: string) => stages.find(one => one.id === id)?.title ?? id;
  const own = unattendedViewOf(store, flow, viewer, setup.now ?? new Date());
  const sortZones = new Set(stages.filter(one => one.kind === "sort").map(one => one.id));
  const decisions = sortZones.size === 0 ? new Map<number, { decisionJson: string }>() : store.flowSortDecisions(flow.id);
  const mates = new Map(store.subagents([flow.repo]).map(one => [one.id, one] as const));
  const taskSecrets = new Map<string, string[]>();
  const secretsFor = (repo: string) => {
    if (!taskSecrets.has(repo)) taskSecrets.set(repo, Object.values(readFlowSecrets(setup.dir, repo)));
    return taskSecrets.get(repo)!;
  };
  const now = new Date();
  const cards: BrowserFlowCard[] = store.flowCards(flow.id, true).filter(card => card.state === "active" || Date.now() - Date.parse(card.updatedAt) < 7 * 86_400_000).map((card: FlowCardRow) => {
    const stage = stages.find(one => one.id === card.stage);
    const task = card.task ?? card.primaryTask;
    const taskRepo = card.task === null ? null : store.lookupRef(card.task)?.repo ?? null;
    const canReadTask = taskRepo !== null && (taskRepo === flow.repo || (setup.repos.includes(taskRepo) && store.accountCanAccess(viewer.name, taskRepo)));
    const discussion = store.flowComments(card.id);
    const watchers = store.flowCardWatchers(card.id);
    const asked = card.state === "active" ? store.openSubagentQuestionOn(card.id, card.entry) : null;
    const hidden = asked !== null && flaggedQuestion(asked);
    const choosing = card.state === "active" && stage?.kind === "choose" ? flowChoiceAt(store, card.id, card.entry) : null;
    const canDecide = flowCardWaitsOn(store, flow, card, viewer, { stage, asked, choosing, browser: browserNow }).decide;
    const owned = discussion.filter(one => one.kind === "owner").map(one => ({ text: one.body === "" ? `${one.author} left it without an owner` : one.body === one.author ? `${one.author} took it on` : `${one.author} made ${one.body} the owner`, at: one.at }));
    const moves = store.flowEvents(card.id).map(event => ({ text: historyText(event, title, sortZones), at: event.at }));
    const decision = parseSortDecision(decisions.get(card.id)?.decisionJson ?? null);
    const shown = stage?.kind === "approval" && definition !== null ? draftFor(definition, stage) : null;
    const clock = stage?.wait?.for === "hours" ? stage.limit : stage?.wait ?? stage?.limit;
    const until = card.state !== "active" || stage === undefined || clock === undefined ? null : new Date(Date.parse(store.flowCardEnteredAt(card.id) ?? card.updatedAt) + scaledMs(clock.minutes * 60_000));
    const deadline = until === null || until.getTime() <= Date.now() ? null : {
      at: until.toISOString(),
      label: stage!.wait !== undefined && stage!.wait.for !== "hours" ? (stage!.wait.for === "reply" ? "No reply by" : "Moves on at") : stage!.limit!.to !== null ? `Moves to ${title(stage!.limit!.to)} at` : "Reminder at",
    };
    const pending = asked?.toolCall == null ? null : store.subagentCall(asked.toolCall);
    const turn = card.state === "active" && stage?.kind === "approval" && stage.subagent !== undefined ? store.flowStepRun(card.id, card.entry) : null;
    let handoff: { from: string; note: string } | null = null;
    if (turn !== null && turn.kind === "subagent" && turn.state === "passed") {
      try {
        const said = JSON.parse(turn.decisionJson ?? "{}") as { action?: unknown; note?: unknown };
        const mate = store.subagentByHandle(flow.repo, stage!.subagent!);
        if (said.action === "hand_off" && typeof said.note === "string" && said.note !== "" && mate !== null) handoff = { from: labelOf(mate), note: said.note };
      } catch { handoff = null; }
    }
    const asker = asked === null || asked.state !== "open" ? null : store.getSubagent(asked.subagent);
    // The newest one with something to show: a "Person decides" visit keeps only which result it is about.
    const { latest, sentContent } = store.flowSends(card.id).map(one => ({ latest: one, sentContent: readFlowSend(one.contentJson) })).find(one => one.sentContent !== null) ?? { latest: null, sentContent: null };
    const own = new Set([`/flows/${flow.id}?card=${card.id}`, ...(task === null ? [] : [`/t/${encodeURIComponent(task)}`])]);
    const sentView = (content: FlowSendContent) => ({ title: content.from === undefined ? "What was done" : `From ${content.from}`, summary: content.summary,
      links: content.links.map(one => ({ label: one.label, href: "url" in one ? one.url : one.path })).filter(one => !own.has(one.href)),
      ...(content.items === undefined ? {} : { items: content.items.map((item, index) => ({ number: index + 1, title: item.title, lines: whyLines(item.why), source: item.source, url: item.url,
        image: item.shot === null || content.shots === null ? null : { src: `/r/${content.shots.run}/evidence/${item.shot}`, caption: itemCaption(index + 1, item) } })) }) });
    const browserWait = browserWaitOn(card, stage, browser);
    return {
      ...(selectedCard === card.id && definition && !hidden && viewer.approver
        ? { progress: workflowProgress(store, flow, card, definition, viewer.name) } : {}),
      id: card.id, entry: card.entry, title: card.title, description: card.description, stage: card.stage, state: card.state,
      waiting: hidden ? HIDDEN_QUESTION : !definition?.dynamic && card.state === "active" && card.task !== null && (stage?.kind === "task" || stage?.kind === "report")
        ? canReadTask ? flowCardTaskLine(store, card.task, taskRepo!, now, secretsFor(taskRepo!)) : "Task unavailable"
        : browserWait ? card.waiting!.replace(/ Approve it with: toolroll flows browser \d+ on$/, "") : card.waiting === null ? null : toPerson(card.waiting, viewer.name),
      ...(browserWait ? { browserWait: true as const } : {}),
      task: task === null ? null : { id: task, href: `/t/${encodeURIComponent(task)}`,
        ...(() => {
          const ref = card.state === "active" && canReadTask && viewer.approver ? store.lookupRef(task) : null;
          const run = ref === null ? null : liveAttemptOf(store, ref.id, now);
          const composer = run === null ? null : steerControlsFor(store, task, run, now, viewer.approver);
          return composer === null ? {} : { composer };
        })() },
      createdBy: card.createdBy, updatedAt: card.updatedAt,
      canDecide,
      outputs: shownOutputs(card.outputs).filter(([id]) => !id.includes(".") && stages.find(one => one.id === id)?.kind !== "send").map(([id, text]) => ({ stage: id, title: title(id), text })),
      history: [...moves, ...owned].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 30),
      source: card.source === null ? null : (() => { const snapshot = snapshotOf(card.source); return snapshot === null ? card.source : { ...card.source, proved: provedWords(snapshot), host: hostOf(card.source.url), shown: card.source.url === null ? null : linkWords(card.source.url) }; })(),
      owner: card.owner, watchers, watching: watchers.includes(viewer.name),
      mine: card.owner === viewer.name || watchers.includes(viewer.name) || canDecide || choosing?.person === viewer.name,
      comments: discussion.filter(one => one.kind === "comment").map(one => ({ id: one.id, author: one.author, body: one.body, mentions: one.mentions, at: one.at })),
      sorted: decision === null ? null : { chip: sortChip(decision), confident: decision.confident },
      draft: shown === null || card.state !== "active" || card.outputs[shown.id] === undefined ? null : { zone: shown.id, title: shown.title, text: card.outputs[shown.id]! },
      deadline,
      handoff,
      choose: choosing === null || sentContent === null || latest?.entry !== card.entry ? null : { entry: card.entry, ...sentView(sentContent), person: choosing.person, mine: choosing.person === viewer.name,
        options: (sentContent.options ?? []).filter(one => choosing.stage.options?.[one.choice]?.label === one.label), reply: sentContent.reply === true },
      sent: sentContent === null || (choosing !== null && latest?.entry === card.entry) ? null : { ...sentView(sentContent), person: latest!.person, at: latest!.createdAt, ...(sentContent.card === undefined ? {} : { card: sentContent.card }) },
      ...(() => {
        if (card.state === "active" || sentContent?.card !== undefined || definition === null) return {};
        const result = flowResultCard(store, flow, definition, card, now);
        return result === null ? {} : { result };
      })(),
      question: hidden || asked === null || asked.state !== "open" || asker === null ? null
        : { id: asked.id, from: labelOf(asker), question: asked.question, options: asked.options, askedOf: asked.askedOf, mine: asked.askedOf === viewer.name,
          call: pending === null ? null : { why: pending.why, rule: pending.result ?? "" } },
      calls: store.subagentCallsOn(card.id).slice(-30).map(call => {
        const mate = mates.get(call.subagent) ?? null;
        return { id: call.id, who: call.undoOf !== null ? call.decidedBy ?? "A person" : mate === null ? "A subagent" : nameOf(mate), words: callWords(call.tool, call.action, call.input, 400), state: call.state, outcome: receiptWords(store, call),
          why: call.undoOf !== null ? "" : call.why, result: call.state === "asked" ? null : call.result, at: call.createdAt, subagent: call.subagent, undo: viewer.approver ? undoFor(store, call) : null };
      }),
    };
  });
  const triggers: BrowserFlowTrigger[] = store.flowTriggers(flow.id).map(trigger => {
    const config = triggerConfigOf(trigger);
    return {
      id: trigger.id, kind: trigger.kind, words: config === null ? "This trigger can't be read." : describeTrigger(config, store, viewer.name),
      ...(config === null ? { name: "Trigger", detail: "Can't be read" } : triggerHeadline(config, store, viewer.name)),
      zone: title(config?.zone ?? definition?.start ?? ""), zoneId: config?.zone ?? definition?.start ?? "", ...(config?.zone ? {} : { followsStart: true as const }), state: trigger.state, status: trigger.lastOutcome, statusLink: planeStatusLink(config, trigger.lastOutcome), statusAt: trigger.lastAt, failing: trigger.failures > 0,
      button: config?.kind === "button" ? { label: config.label, questions: config.questions } : null,
      hook: config !== null && takesDeliveries(config) ? hookView(trigger, config, setup.dir) : null,
      checkable: config !== null && canCheckTrigger(config),
      shared: config?.kind === "button" && trigger.hookHash !== null,
      ...(config?.kind === "schedule" && config.order !== undefined ? { order: describeStandingOrder(config.order, flow.repo, config.schedule) } : {}),
    };
  });
  const renewal = viewer.approver && viewer.name === flow.owner ? flowAccess(store, flow) : undefined;
  return {
    kind: "flow", workflowProject: workflowProject(flow.repo),
    ...(renewal ? { renewal } : {}),
    flow: { id: flow.id, name: flow.name, project: projectName(flow.repo), revision: flow.revision, href: `/flows/${flow.id}`, owner: flow.owner },
    chatHref: `/chat?draft=${encodeURIComponent(`In the ${flow.name} flow, `)}`,
    triggers,
    triggerSetup: {
      kinds: FLOW_TRIGGER_KINDS.map(kind => ({ kind, label: FLOW_TRIGGER_WORDS[kind] })),
      githubRepo: githubRepoOf(store, flow.repo), linearKey: readLinearKey(setup.dir) !== null, hooksBase: readHooksBase(setup.dir), hooksPath: HOOK_PATH,
      mailbox: mailboxReady(setup.dir) ? googleConnected(setup.dir)?.address ?? readEmailSettings(setup.dir)?.from ?? null : null,
      otherFlows: store.listFlows(setup.repos).filter(one => one.id !== flow.id && seesFlow(one, viewer.name)).map(one => ({ id: one.id, name: one.name, zones: (flowDefinitionOf(one)?.stages ?? []).map(stage => ({ id: stage.id, title: stage.title })) })),
    },
    startTrigger: setup.startTrigger ?? null,
    me: viewer.name,
    sortReady: setup.sortReady ?? false,
    subagents: store.subagents([flow.repo]).map(mate => ({ handle: mate.handle, label: labelOf(mate), name: nameOf(mate), working: mate.state === "active", href: `/settings/lead/subagents/${mate.id}` })),
    emailReady: sendingReady(setup.dir),
    requestSecrets: flowSecretNames(setup.dir, flow.repo),
    tools: projectToolsOf(store, flow.repo).map(tool => ({ name: tool.name, about: tool.spec.about, functions: tool.lastTest?.ok === true ? tool.lastTest.tools : [],
      ready: toolStanding(tool, secretsSetFor(flow.repo, tool.spec, setup.toolHome)).ready })),
    scripts: store.flowScripts(flow.repo).map(script => ({ name: script.name, about: script.about, body: script.body, timeoutMinutes: script.timeoutMinutes, version: script.version, digest: script.digest, savedBy: script.savedBy, savedAt: script.savedAt,
      language: script.language, file: script.file, held: script.held !== null,
      usedHere: stages.filter(stage => stage.kind === "check" && stage.script === script.name).map(stage => stage.title) })),
    start: definition?.start ?? stages[0]?.id ?? "",
    stages,
    ...(definition?.options === undefined ? {} : { options: definition.options.map(option => ({ label: option.label, steps: option.steps, line: optionLines({ ...definition, options: [option] })[0]! })) }),
    cards,
    selectedCard,
    live: flowFingerprint(store, flow.id),
    canEdit: viewer.approver,
    unattended: { ...own, terms: { ...own.terms, rules: [...own.terms.rules, ...(definition === null ? [] : optionLines(definition))] } },
    browser,
    approvers: store.listApprovers().map(one => one.name).filter(name => store.accountCanAccess(name, flow.repo)),
    projects: [flow.repo, ...setup.repos.filter(one => one !== flow.repo)].map(path => ({ path, name: projectName(path) })),
    // One name for a step everywhere: the block's.
    stepGroups: BLOCK_GROUPS,
    kinds: stepKinds(store, flow.repo, { setup: { dir: setup.dir, sortReady: setup.sortReady ?? false } }).map(withBlock)
      .map(({ symbol: _symbol, fields: _fields, block, ...kind }) => ({ ...kind, ...block && { label: block.name, about: block.does, group: block.group } })),
    colors: [...FLOW_COLORS],
  };
}
