/**
 * Steps that run outside a model (v84), in the worker's pass:
 *
 * - check  — runs one of the project's scripts (flow-scripts.ts) in a fresh
 *            copy of the card's latest result (or the base branch), after the
 *            project's approved setup, with the same bare environment setup
 *            and checks get, plus FLOW_* variables naming the card. Exit 0
 *            passes; anything else takes the failure path. The end of its
 *            output (64 KB, whole lines, keys blanked) is kept as the log.
 * - update — comments on the GitHub or Linear issue the card came from, and
 *            can close it (Linear: moves it to the team's done state), with
 *            the person's own `gh` login and Linear key.
 * - skill  — Claude writes the questions or options (skill-step-write.ts),
 *   then the card waits there for a person's answers;
 * - draft  — (v86) Claude writes from the card (flow-draft.ts); the draft
 *            is kept on the card for a person and later steps.
 * - sort   — (v85) asks Jev through OpenRouter which of the zone's answers
 *            fits the card (flow-sort.ts), and sends it where that answer
 *            leads, or down the not-sure path.
 * - pull-request — opens a pull request for the card's result and follows
 *            its CI (flow-pull-request.ts).
 *
 * One run per visit to the zone (flow_step_run): two workers never run it
 * twice, and one a stopped worker left running is taken up again, or left to
 * its person when it may have acted already (flow-recovery.ts). Trouble
 * reaching a service is retried three times, 5 then 15 minutes apart; a
 * check that fails is an answer, not trouble.
 */
import { cleanupTemporaryCheckout, quarantined } from "./checkout-hold.js";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Runner } from "./backend.js";
import { approvedCommandShell, redactSecretAssignments, SETUP_ENV_ALLOWLIST, SETUP_ENV_DENYLIST } from "./builder.js";
import { handedInHold, NEWER_COMING, resultForStep, sendToLook } from "./flow-approved.js";
import { redactSecretLines, scanForSecrets } from "./evidence.js";
import { flowCardHref, flowDefinitionOf } from "./flow-engine.js";
import { cardFollowers, notifyPeople } from "./flow-people.js";
import { flowPersonOf } from "./flow-send.js";
import type { AvailableWorkflowSkill } from "./builtin-skills.js";
import { LINEAR_URL, readLinearKey } from "./flow-triggers.js";
import { cardEmailOf, fillFlowText, stageUsesSecret, type FlowDefinition, type FlowStage } from "./flows.js";
import { JEV_MODEL, askJev, readJevAnswers, sortLog, sortRequest, sortState, sortWords } from "./flow-sort.js";
import { openSkillStep, readSkillStepSession, nextTitleOf, skillInputs, skillOf, skillWaiting } from "./skill-step-runtime.js";
import { skillAsks, writeSkillWords } from "./skill-step-write.js";
import { claudeDraftRunner, DRAFT_CHARS, DRAFT_TIMEOUT, draftPrompt, wholeDraft, type DraftRunner } from "./flow-draft.js";
import { neverRan, type ExecResult } from "./exec.js";
import { overruns, passOn, TEXT_LIMITS, writeWithin } from "./text-limits.js";
import { readFlowSecrets, sendingReady, runRequest, sendEmail, sendThroughServer, toolWaiting, useTool, type MailSender, type ToolCaller } from "./flow-actions.js";
import { cleanFolder, flowLaunch, runCode } from "./flow-code.js";
import { heldUntil, whileHeld } from "./flow-hold.js";
import { actsOutside, askWhetherItRan, cantTell, closeLeftSteps, failedTries, mayHaveActed, RUNNING_AGAIN, stepRan, stopsOf, takeUpStep, TRIES, withTries } from "./flow-recovery.js";
import { comesBackAlone } from "./flow-return.js";
import { browserStanding } from "./flow-browser.js";
import { readProviderKey } from "./keys.js";
import { neverReached } from "./project-tools.js";
import { isDatabaseBusy, type FlowCardRow, type FlowRow, type FlowScriptRow, type FlowStepKind, type Store } from "./store.js";
import { writeOrWait } from "./busy-retry.js";
import { cardTaskArchived } from "./task-archive.js";
import { replyInChannel } from "./chat-inbox.js";
import { recordSent, threadOf } from "./flow-replies.js";
import { hiddenText, HIDDEN_QUESTION } from "./helper-question.js";
import { ASKED, subagentReady, subagentTurn, type SubagentOutcome } from "./subagent-work.js";
import type { TurnRunner } from "./subagents.js";
import type { ToolLister } from "./subagent-tools.js";
import { budgetHoldWords, claudeMachineBilling, monthOf } from "./spend.js";
import { toolRefusal } from "./policy.js";
import { pullRequestStep } from "./flow-pull-request.js";
import { shownOutputs, withStageHandoff } from "./contracts/stage-output.js";

export type StepIo = {
  /** `gh` for GitHub; git and the check's shell, both without a model. */
  gh: Runner; git: Runner; shell: Runner;
  fetch: typeof fetch;
  /** The time as a step starts and ends: a pass may run for an hour (default: the pass's own time). */
  clock?: () => Date;
  /** Beside the database: the Linear key. */
  dir: string | null;
  /** Where temporary copies of a card's work are made. */
  scratch: string;
  /** Whether this machine can confine a script (tests only; default: the macOS sandbox or bubblewrap is here). */
  fenceAvailable?: () => boolean;
  /** The home folder a launch is fenced around (tests only; default: this user's). */
  home?: string;
  evidenceRoot?: string;
  /** The branch a card with no result yet is checked against. */
  base: string;
  /** The operator's OpenRouter key, for sort steps (default: the one stored in Settings → AI providers). */
  openRouterKey?: () => string | null;
  /** Writes a draft (default: Claude through this computer's sign-in, no tools). */
  draft?: DraftRunner;
  /** Sends an email (default: the mail server in Settings → Email). */
  mail?: MailSender;
  /** Calls a project tool (default: starts its MCP server, like its Test button). */
  callTool?: ToolCaller;
  /** Where the project tools' secrets live (default: this computer's home). */
  toolHome?: string;
  /** Takes a subagent's turn (default: Claude through this computer's sign-in, answering in its fixed shape). */
  subagent?: TurnRunner;
  /** Lists what a project tool offers a subagent (default: starts its MCP server and asks). */
  listTools?: ToolLister;
};
export type StepPass = { ran: number; problems: string[] };
type Outcome = { state: "passed" | "failed" | "retry" | "stopped" | "unknown"; said: string; log?: string; exitCode?: number | null;
  /** sort: where the card goes (null: it waits here), and what was decided. */
  to?: string | null; decisionJson?: string; unsure?: boolean;
  /** What the card keeps from this step, when it isn't `said` (a draft's text). */
  output?: string;
  /** email (v91): what went out, so a reply finds the card. */
  mail?: { id: string; to: string[] } };

const RETRY_MS = [5 * 60_000, 15 * 60_000];
/** A subagent's turn tries again sooner: a card waiting on a person's colleague shouldn't wait long for a hiccup. */
const SUBAGENT_RETRY_MS = [60_000, 5 * 60_000];
const OUTPUT_CHARS = 3000;
/** Why a step's own path for a failure wasn't taken, after the words that ask. */
const COMES_BACK = " Its “If it fails” path can come back here with nobody deciding, so the card stayed.";
/** How much of a step's output its run keeps as the log. */
const LOG_CHARS = 64_000;

/** Run every due check and update in one project, then move each card on. */
export async function runFlowSteps(store: Store, repo: string, started: Date, io: StepIo): Promise<StepPass> {
  const clock = io.clock ?? (() => started);
  // v105: one budget gate a pass, built only if a Sort card is waiting.
  let gate: ReturnType<Store["budgetGate"]> | null = null;
  const budgetGate: ReturnType<Store["budgetGate"]> = work => (gate ??= store.budgetGate(started))(work);
  const pass: StepPass = { ran: 0, problems: [] };
  closeLeftSteps(store, started);
  const flows = new Map<number, { flow: FlowRow; definition: FlowDefinition | null }>();
  for (const card of store.activeFlowCards(repo)) {
    let known = flows.get(card.flow);
    if (known === undefined) { const flow = store.getFlow(card.flow)!; known = { flow, definition: flowDefinitionOf(flow) }; flows.set(card.flow, known); }
    const stage = known.definition?.stages.find(one => one.id === card.stage);
    if (stage === undefined || known.definition?.dynamic) continue;
    const now = clock();
    // A card whose task is put away (v145) runs nothing — no step, subagent turn or pull request — until it's restored.
    if (cardTaskArchived(store, card.id)) continue;
    // Whether this visit's step is free to take: not while its worker has it, nor once it is over.
    const free = takeUpStep(store, card, now);
    // What a yes was about is what this step gets (flow-approved.ts): changed since, the card goes back and asks again.
    const step = resultForStep(store, known.definition!, card);
    if (!step.ok) { if (sendToLook(store, known.definition!, card, step.back, now)) pass.ran++; continue; }
    // v92: a subagent's turn — a zone it handles, or a decision it staffs (a person decides when it's paused or gone).
    if (stage.kind === "subagent" || (stage.kind === "approval" && stage.subagent !== undefined)) {
      if (free) await subagentStep(store, known.flow, known.definition!, stage, card, clock, io, pass);
      continue;
    }
    // What needs the card's own build: a newer version that can still finish is waited for, never passed over.
    const here = card.primaryTask !== null && store.lookupRef(card.primaryTask)?.repo === repo;
    const copies = stage.kind === "check" && (stage.runIn ?? "copy") === "copy" && here;
    if ((copies || stage.kind === "pull-request") && step.build.coming) { if (card.waiting !== NEWER_COMING) store.updateFlowCard(card.id, { waiting: NEWER_COMING }, now); continue; }
    // A pull request: opened for the card's result, then CI decides where it goes (flow-pull-request.ts).
    if (stage.kind === "pull-request") {
      try {
        if (await pullRequestStep(store, known.flow, known.definition!, stage, card, here ? step.build.result?.run ?? null : null, now, { gh: io.gh, ...(io.evidenceRoot === undefined ? {} : { evidenceRoot: io.evidenceRoot }) })) pass.ran++;
      } catch (error) {
        pass.problems.push(`flow card ${card.id}: ${error instanceof Error ? error.message : "the pull request step couldn't run"}`);
      }
      continue;
    }
    if (!(["check", "update", "sort", "draft", "skill", "request", "email", "tool"] as const).includes(stage.kind as "check")) continue;
    // A skill step is written once a visit; after that it waits for the person.
    const open = stage.kind === "skill" ? readSkillStepSession(card) : null;
    if (open !== null) {
      // The card may have been given to someone else since.
      const waiting = skillWaiting(open, flowPersonOf(card, known.flow));
      if (card.waiting !== waiting) store.updateFlowCard(card.id, { waiting }, now);
      continue;
    }
    if (!free) continue;
    const skill = stage.kind === "skill" ? skillOf(store, repo, stage) : null;
    // Each wait below says why on the card (written only when it changes) and the card is looked at again next pass.
    const wait = (waiting: string): true => { if (card.waiting !== waiting) store.updateFlowCard(card.id, { waiting }, now); return true; };
    // Code handed in from someone's computer meets a saved secret only after a person looked at it.
    const unseen = stageUsesSecret(stage) && !step.person ? handedInHold(store, known.definition!, card, stage) : null;
    if (unseen !== null && wait(unseen)) continue;
    // Email and tools wait, saying why, until what they need is set up.
    const setup = stage.kind === "email" && !sendingReady(io.dir) ? "Email isn't set up yet. Add your mail server or a Google account in Settings → Email."
      : stage.kind === "tool" ? toolWaiting(store, stage, repo) : skill !== null && !skill.ok ? skill.said : null;
    if (setup !== null && wait(setup)) continue;
    const key = stage.kind === "sort" ? (io.openRouterKey ?? (() => readProviderKey("openrouter")))() : null;
    if (stage.kind === "sort" && key === null && wait("Sorting needs an OpenRouter key. Add one in Settings → AI providers.")) continue;
    // v105: sorting spends the key's credit, and a draft whatever this computer's Claude bills: a budget for this project
    // (or everything) that holds key work holds them.
    const agents = stage.kind === "sort" ? [{ provider: "openrouter", billing: "api-key" as const }]
      : stage.kind === "draft" || stage.kind === "skill" ? [{ provider: "claude", billing: claudeMachineBilling(store.handle) }] : null;
    const held = agents === null ? null : budgetGate({ project: repo, person: null, subagent: null, agents });
    if (held !== null && held.over !== null && wait(`${budgetHoldWords(held, monthOf(now).name)}. Raise it on Spend to go on.`)) continue;
    // Sprint 8: a sort, a draft or a tool call the organisation policy doesn't allow waits, saying which rule.
    const disallowed = stage.kind === "sort" ? store.agentPolicyRefusal("openrouter", JEV_MODEL)
      : stage.kind === "draft" || stage.kind === "skill" ? store.agentPolicyRefusal("claude", draftModel(store))
        : stage.kind === "tool" && stage.tool !== undefined && stage.tool !== null ? toolRefusal(store.orgPolicy(), stage.tool.server) : null;
    if (disallowed !== null && wait(disallowed)) continue;
    const script = stage.kind === "check" && stage.script !== null ? store.flowScript(repo, stage.script) : null;
    if (stage.kind === "check" && script === null && wait(`There's no script called ${stage.script ?? "(none)"} in this project. Make it on the flow's Scripts panel.`)) continue;
    // A script an imported flow brought waits until a person approves it, like any change to what runs here.
    if (script !== null && script.held !== null && wait(`The ${script.name} script came with an imported flow. Approve it on the Scripts panel to run it.`)) continue;
    // A script waits for the secrets it names (v90), and runs on its own once they're saved.
    const saved = stage.kind === "check" && (stage.secrets ?? []).length > 0 ? readFlowSecrets(io.dir, repo) : {};
    const missing = stage.kind === "check" ? (stage.secrets ?? []).filter(name => saved[name] === undefined) : [];
    if (missing.length > 0 && wait(`${stage.script} needs the secret${missing.length === 1 ? "" : "s"} ${missing.join(", ")}. Save ${missing.length === 1 ? "it" : "them"} on the zone.`)) continue;
    // A script that starts a browser waits, saying so, until a person approves browser use for the flow (flow-browser.ts),
    // rather than run and crash inside the sandbox; it runs on its own once approved.
    const browser = stage.kind === "check" && stage.browser === true ? (script === null || known.definition === null ? { allowed: false as const, said: "This zone's script can't be read." } : browserStanding(store, known.flow.id, stage.id, { definition: known.definition, script })) : null;
    if (browser !== null && !browser.allowed && wait(browser.said)) continue;
    const before = store.flowStepRun(card.id, card.entry), failed = failedTries(before);
    const doing = stopsOf(before) > 0 ? RUNNING_AGAIN : { check: "Running its check…", sort: "Sorting…", draft: "Writing the draft…", skill: skill?.ok === true && skillAsks(skill.skill) === "options" ? "Writing the options…" : "Writing the questions…", request: "Calling the address…", email: "Sending the email…", tool: "Using the tool…" }[stage.kind as string] ?? "Updating the issue…";
    if (!claimStep(store, card, { stage: stage.id, kind: stage.kind === "skill" ? "draft" : stage.kind as FlowStepKind, script: script?.name ?? null, scriptVersion: script?.version ?? null }, now, doing)) continue;
    pass.ran++;
    const attempt = store.flowStepRun(card.id, card.entry)!.attempts;
    let outcome: Outcome | null, went = false, lost = false;
    const hold = () => stillHeld(store, card, attempt, clock());
    // Right before anything goes out: this step is still ours (this computer may have slept past the hold), or nothing does.
    const go = () => { if (!hold()) { lost = true; throw new Error("Another worker has this step now."); } went = true; };
    const out: StepIo = { ...io, gh: (...asked) => { go(); return io.gh(...asked); }, shell: (...asked) => { go(); return io.shell(...asked); }, fetch: (...asked) => { go(); return io.fetch(...asked); },
      mail: (...asked) => { go(); return (io.mail ?? sendThroughServer)(...asked); } };
    try {
      outcome = await whileHeld(hold, async () => stage.kind === "check" ? await runCheck(store, known.flow, stage, script!, card, copies ? step.build.result?.head ?? null : null, out)
        : stage.kind === "sort" ? await sortCard(known.definition!, stage, card, key!, io)
        : stage.kind === "draft" ? await draftCard(store, known.definition!, stage, card, io, repo, now)
        : stage.kind === "skill" ? skill?.ok === true ? await askSkill(store, known.flow, known.definition!, stage, card, skill.skill, io, clock, attempt) : { state: "failed", said: skill?.said ?? "That skill can't run." }
        : stage.kind === "request" ? await runRequest(stage, card, repo, out)
        : stage.kind === "email" ? await sendEmail(stage, card, out, threadOf(store, card), repo)
        : stage.kind === "tool" ? await useTool(store, stage, card, repo, io, go, now)
        : await updateSource(store, stage, card, out, now));
    } catch (error) {
      outcome = { state: went ? "unknown" : "retry", said: whyNot(error, "It couldn't run.") };
    }
    if (lost) continue;
    if (outcome?.state === "unknown" && !went) outcome = { ...outcome, state: "retry" };
    // A skill step that asked something stays where it is until a person answers.
    if (outcome === null) continue;
    // Toolroll's own stop ended it: left like a step it stopped in the middle of, for the next pass to take up.
    if (outcome.state === "stopped") { store.holdFlowStep(card.id, card.entry, attempt, clock()); continue; }
    // It went out and nothing came back: only a step that can run twice without harm is tried again by itself. Any other
    // takes its own path for a failure, saying so, or asks its person.
    const ran = stepRan(store.flowStepRun(card.id, card.entry)!.kind, stage), unsure = outcome.state === "unknown" && actsOutside(store, repo, ran, card);
    if (unsure) {
      // Worked out on the drawing as it is, in the write that moves the card: a path that comes back here with nobody
      // deciding would send the same thing again, so it isn't taken.
      const { said, log } = outcome, end = clock(), took = end.getTime() - now.getTime(), sent = outcome;
      await writeOrWait(store, () => store.transact(() => {
        if (stage.onFail !== null && !comesBackAlone(store, known.flow.id, stage)) settle(store, known.definition!, stage, card, { attempt, failed }, { ...sent, state: "failed", said: `${said} ${mayHaveActed(ran)}` }, end, took);
        else askWhetherItRan(store, { card: card.id, entry: card.entry, attempt, title: stage.title, decides: false }, `${said} ${cantTell(ran)}${stage.onFail === null ? "" : COMES_BACK}`, end, { ...(log === undefined ? {} : { log: keptLog(log) }), durationMs: took });
      }));
      pass.problems.push(`flow card ${card.id}: ${said}`);
      continue;
    }
    if (outcome.state === "unknown") outcome = { ...outcome, state: "retry" };
    const over = outcome, ended = clock();
    await writeOrWait(store, () => settle(store, known.definition!, stage, card, { attempt, failed }, over, ended, ended.getTime() - now.getTime()), DRAFT_TIMEOUT);
    if (over.state === "retry") pass.problems.push(`flow card ${card.id}: ${over.said}`);
  }
  return pass;
}

/** Say this step is still its worker's. A database too busy to write that down still answers: nobody else can take the step
 * before the hold it last wrote runs out. */
function stillHeld(store: Store, card: FlowCardRow, attempt: number, now: Date): boolean {
  try { return store.holdFlowStep(card.id, card.entry, attempt, heldUntil(now)); } catch (error) {
    if (!isDatabaseBusy(error)) throw error;
    const run = store.flowStepRun(card.id, card.entry);
    return run?.state === "running" && run.attempts === attempt && run.nextAt !== null && Date.parse(run.nextAt) > now.getTime();
  }
}

/** Why a step ended early, in words for its card. */
const whyNot = (error: unknown, otherwise: string): string => isDatabaseBusy(error) ? "Toolroll's database was busy." : error instanceof Error ? error.message : otherwise;

/** Claim this card's visit to its step zone, only while the card is still there on that visit: a pass that read the card
 * before another pass (or a person) moved it never runs the step for a visit that's over. What the card says meanwhile
 * (`doing`) is the same write, so a claim is never left behind by a database too busy for the words. */
export function claimStep(store: Store, card: FlowCardRow, step: { stage: string; kind: FlowStepKind; script: string | null; scriptVersion: number | null }, now: Date, doing?: string): boolean {
  return store.transact(() => {
    const fresh = store.getFlowCard(card.id);
    if (fresh === null || fresh.state !== "active" || fresh.entry !== card.entry || fresh.stage !== step.stage) return false;
    // A card whose task is put away (v145) runs no step until the task is restored (both of its tasks, re-read here).
    if (cardTaskArchived(store, card.id)) return false;
    if (!store.claimFlowStep({ card: card.id, entry: card.entry, ...step }, now, heldUntil(now))) return false;
    // The tasks this step was admitted for stay held while it runs, wherever the card moves meanwhile.
    for (const task of [fresh.task, fresh.primaryTask]) if (task !== null) store.handle.prepare("INSERT OR IGNORE INTO flow_step_task (card, entry, task_id) VALUES (?, ?, ?)").run(card.id, card.entry, task);
    if (doing !== undefined) store.updateFlowCard(card.id, { waiting: doing }, now);
    return true;
  });
}

/** One subagent turn, when one is due for this card: claimed like any step, retried on failure, and waiting while its question is open. */
async function subagentStep(store: Store, flow: FlowRow, definition: FlowDefinition, stage: FlowStage, card: FlowCardRow, clock: () => Date, io: StepIo, pass: StepPass): Promise<boolean> {
  const now = clock();
  // v102: on a protected project a subagent never decides an approval; the engine asks the person.
  if (stage.kind === "approval" && store.approvalRules(flow.repo).protectProject) return true;
  const mate = stage.subagent === undefined ? null : store.subagentByHandle(flow.repo, stage.subagent);
  const ready = subagentReady(store, mate, now);
  if (!ready.ok) {
    // A decision goes to its person (the engine asks them). A zone only it handles waits, saying why.
    if (stage.kind === "approval") return true;
    const waiting = ready.why === "gone" ? `There's no subagent called ${stage.subagent ?? "(none)"} in this project.` : `${mate!.handle} is ${ready.why === "paused" ? "paused" : `waiting: ${ready.why}`}.`;
    if (card.waiting !== waiting) store.updateFlowCard(card.id, { waiting }, now);
    return true;
  }
  // Waiting on a person: its own question, or (v94) a tool call they approve first.
  if (store.openSubagentQuestionOn(card.id, card.entry) !== null) return true;
  const failed = failedTries(store.flowStepRun(card.id, card.entry));
  if (!claimStep(store, card, { stage: stage.id, kind: "subagent", script: null, scriptVersion: null }, now)) return true;
  pass.ran++;
  const attempt = store.flowStepRun(card.id, card.entry)!.attempts;
  const hold = () => stillHeld(store, card, attempt, clock());
  let outcome: SubagentOutcome;
  try {
    outcome = await whileHeld(hold, () => subagentTurn(store, flow, definition, stage, card, mate!, now, { go: () => { if (!hold()) throw new Error("Another worker has this step now."); }, ...(io.subagent === undefined ? {} : { turn: io.subagent }), ...(io.evidenceRoot === undefined ? {} : { evidenceRoot: io.evidenceRoot }),
      ...(io.callTool === undefined ? {} : { callTool: io.callTool }), ...(io.listTools === undefined ? {} : { listTools: io.listTools }), ...(io.toolHome === undefined ? {} : { toolHome: io.toolHome }) }));
  } catch (error) {
    // A call it was making whose end couldn't be saved may have gone through: left like one Toolroll stopped in the middle
    // of, so the step is taken up again by what that call may have done (flow-recovery.ts), never simply repeated.
    if (isDatabaseBusy(error) && store.subagentCallsOn(card.id, card.entry).some(call => call.state === "running" && call.undoOf === null)) return true;
    outcome = { state: "retry", said: whyNot(error, "It couldn't take its turn.") };
  }
  const ended = clock();
  const hidden = hiddenText(outcome.said, outcome.log, outcome.decisionJson);
  const kept = { log: hidden ? HIDDEN_QUESTION : outcome.log === undefined ? null : keptLog(outcome.log),
    durationMs: ended.getTime() - now.getTime(), ...(hidden || outcome.decisionJson === undefined ? {} : { decisionJson: outcome.decisionJson }) };
  const came = hidden ? { ...outcome, said: HIDDEN_QUESTION } : outcome;
  const again = await writeOrWait(store, () => store.transact((): string | null => {
    let outcome = came;
    if (outcome.state === "retry") {
      if (failed + 1 < TRIES) {
        if (!store.finishFlowStep(card.id, card.entry, { state: "waiting", result: withTries(outcome.said, failed + 1), nextAt: new Date(ended.getTime() + SUBAGENT_RETRY_MS[failed]!).toISOString(), ...kept }, ended, attempt)) return null;
        if (stage.kind !== "approval" && store.getFlowCard(card.id)?.entry === card.entry) store.updateFlowCard(card.id, { waiting: `${outcome.said} Trying again in ${failed === 0 ? "a minute" : "5 minutes"}.` }, ended);
        return outcome.said;
      }
      outcome = { state: "failed", said: `${outcome.said} It didn't work after three tries.` };
      store.addSubagentEvent({ subagent: mate!.id, card: card.id, entry: card.entry, kind: "failed", said: `Couldn't take its turn on “${card.title}”: ${outcome.said}` }, ended);
      if (stage.kind !== "approval" && store.getFlowCard(card.id)?.entry === card.entry) store.updateFlowCard(card.id, { waiting: outcome.said }, ended);
    }
    // The person may have answered already, while this turn was ending: then nobody is left to wake the card.
    const answered = outcome.nextAt === ASKED && store.openSubagentQuestionOn(card.id, card.entry) === null;
    store.finishFlowStep(card.id, card.entry, outcome.state === "waiting" ? { state: "waiting", result: outcome.said, nextAt: answered ? ended.toISOString() : outcome.nextAt ?? ASKED, ...kept }
      : { state: outcome.state === "passed" ? "passed" : "failed", result: outcome.said, ...kept }, ended, attempt);
    return null;
  }));
  if (again !== null) pass.problems.push(`flow card ${card.id}: ${again}`);
  return true;
}

/** Record what a step did and move the card: on for a pass, down its failure path for a fail, or wait to try again. One
 * write: a run that is over always has its card where that leads, wherever Toolroll stops. */
function settle(store: Store, definition: FlowDefinition, stage: FlowStage, visit: FlowCardRow, run: { attempt: number; failed: number }, outcome: Outcome, now: Date, durationMs: number): void {
  store.transact(() => settleNow(store, definition, stage, visit, run, outcome, now, durationMs));
}

function settleNow(store: Store, definition: FlowDefinition, stage: FlowStage, visit: FlowCardRow, { attempt, failed }: { attempt: number; failed: number }, outcome: Outcome, now: Date, durationMs: number): void {
  // What went out is kept wherever the card is now, so a reply that comes back at once still finds it.
  if (outcome.state === "passed" && outcome.mail !== undefined) recordSent(store, visit, outcome.mail, now);
  const kept = { log: outcome.log === undefined ? null : keptLog(outcome.log), exitCode: outcome.exitCode ?? null, durationMs, ...(outcome.decisionJson === undefined ? {} : { decisionJson: outcome.decisionJson }) };
  // Someone may have moved the card while the step ran: the run keeps what it did, and the card stays where it was put.
  const here = (): FlowCardRow | null => { const card = store.getFlowCard(visit.id); return card !== null && card.state === "active" && card.entry === visit.entry ? card : null; };
  if (outcome.state === "retry") {
    if (failed + 1 < TRIES) {
      if (store.finishFlowStep(visit.id, visit.entry, { state: "waiting", result: withTries(outcome.said, failed + 1), nextAt: new Date(now.getTime() + RETRY_MS[failed]!).toISOString(), ...kept }, now, attempt) && here())
        store.updateFlowCard(visit.id, { waiting: `${outcome.said} Trying again in ${failed === 0 ? 5 : 15} minutes.` }, now);
      return;
    }
    outcome = { state: "failed", said: `${outcome.said} It didn't work after three tries.` };
  }
  if (!store.finishFlowStep(visit.id, visit.entry, { state: outcome.state === "passed" ? "passed" : "failed", result: outcome.said, ...kept }, now, attempt)) return;
  const card = here();
  if (card === null) return;
  // What the steps after it read: whole up to TEXT_LIMITS.stageOutput; longer is attached whole to the card's discussion,
  // and they read a link to it, while a task filed after it is given it whole (the card keeps it attached). Never cut.
  const whole = outcome.output ?? outcome.said;
  const passed = passOn(whole, TEXT_LIMITS.stageOutput, { label: "the card's discussion", href: flowCardHref(card.flow, card.id) });
  if (passed.kept) store.addFlowComment({ card: card.id, author: "flow", body: `What ${stage.title} produced, in full (${whole.length.toLocaleString("en-US")} characters):\n\n${whole}`, mentions: [] }, now);
  store.updateFlowCard(card.id, { outputs: withStageHandoff(card.outputs, stage.id, { text: passed.text }), ...(passed.kept ? { attached: { [stage.id]: whole } } : {}), waiting: null,
    // A draft and a sort are written from the card alone, with no tools. Every other step can bring in outside words.
    ...(outcome.state === "passed" && (stage.kind === "draft" || stage.kind === "sort") ? { words: "own" as const } : {}) }, now);
  const titleOf = (id: string | null) => definition.stages.find(one => one.id === id)?.title ?? "another zone";
  if (outcome.state === "passed") {
    // A sort names where the card goes; one it isn't sure about is a person's to place.
    const to = outcome.to !== undefined ? outcome.to : stage.next;
    if (outcome.unsure === true) {
      const people = card.owner === null ? cardFollowers(store, card) : [card.owner];
      notifyPeople(store, card, people, null, { key: `unsure:${card.entry}`, subject: `${stage.title} wasn't sure about “${card.title}”`, body: `${outcome.said}${to === null ? " Move it to the right zone." : ` It's in ${definition.stages.find(one => one.id === to)?.title ?? "another zone"} for a person to place.`}`, attention: true }, now);
    }
    if (to === null) { store.updateFlowCard(card.id, { waiting: outcome.to !== undefined ? `${outcome.said} Move it to the right zone.` : "Finished here. Move the card on when you're ready." }, now); return; }
    store.moveFlowCard(card.id, { to, outcome: "ok", actor: "flow", expectEntry: card.entry }, now);
    return;
  }
  if (stage.onFail === null) {
    store.updateFlowCard(card.id, { waiting: `${outcome.said} Fix it, then move the card to try again.` }, now);
  } else {
    store.moveFlowCard(card.id, { to: stage.onFail, outcome: "fail", actor: "flow", note: outcome.said, expectEntry: card.entry }, now);
  }
  const people = card.owner === null ? cardFollowers(store, card) : [card.owner];
  notifyPeople(store, card, people, null, { key: `step-failed:${card.entry}`, subject: `${stage.title} didn't pass for “${card.title}”`, body: `${outcome.said}${stage.onFail === null ? "" : `\n\nIt's back in ${titleOf(stage.onFail)}.`}`, attention: true }, now);
}

/** A run's log: the end of its output in whole lines, where failures show, with key-shaped lines replaced and credential-looking values blanked. */
function keptLog(text: string): string {
  const end = text.length <= LOG_CHARS ? text : text.slice(-LOG_CHARS).replace(/^[^\n]*\n/, "");
  return redactSecretAssignments(redactSecretLines(end, scanForSecrets(end)));
}

/** The end of a command's output, without anything that looks like a key. */
function tail(text: string): string {
  const end = text.trim().slice(-OUTPUT_CHARS);
  return scanForSecrets(end).length > 0 ? "(Its output held something that looked like a key, so it isn't shown.)" : end;
}

/** The Claude model a draft runs on: the lead chat's Claude model, or Claude's default. */
export function draftModel(store: Store): string {
  const config = store.getChatConfig();
  return config?.provider === "claude-subscription" ? config.model : "default";
}

/** A draft: Claude writes what the zone asks, from the card, with the lead chat's Claude model; the text stays on the card. */
async function draftCard(store: Store, definition: FlowDefinition, stage: FlowStage, card: FlowCardRow, io: StepIo, repo: string, now: Date): Promise<Outcome> {
  const model = draftModel(store);
  const runner = io.draft ?? claudeDraftRunner();
  // Claude is told the limit before it writes; a draft over it is asked once to shorten, and one still over is kept whole
  // in the step's log and attached to the card's discussion, linked from what the next steps read (settle): never cut.
  let first: string | null = null;
  const written = await writeWithin(async shorten => {
    const answer = await runner({ model, prompt: draftPrompt(stage, card, definition, shorten === null || first === null ? null : { draft: first, ask: shorten }), timeoutMs: DRAFT_TIMEOUT });
    // v105: what it cost, billed as this computer's Claude does (a plan's is $0).
    if (answer.ok) { await writeOrWait(store, () => store.recordDraftSpend({ repo, model: model === "default" ? null : model, costUsd: answer.costUsd ?? null }, now), DRAFT_TIMEOUT); first ??= wholeDraft(answer.text); }
    return answer;
  }, answer => answer.ok ? overruns({ draft: wholeDraft(answer.text) }, { draft: DRAFT_CHARS }) : []);
  const answer = written.answer;
  if (!answer.ok) return written.repaired && first !== null ? draftOutcome(first, model, null, true) : { state: "retry", said: answer.said };
  const text = wholeDraft(answer.text);
  if (text === "") return written.repaired && first !== null ? draftOutcome(first, model, answer.ms, true) : { state: "retry", said: "Claude's draft came back empty." };
  return draftOutcome(text, model, answer.ms, written.repaired);
}

/** A skill step: Claude writes its questions or options, and the card waits there for its person. Null once it asks. */
async function askSkill(store: Store, flow: FlowRow, definition: FlowDefinition, stage: FlowStage, card: FlowCardRow, skill: AvailableWorkflowSkill, io: StepIo, clock: () => Date, attempt: number): Promise<Outcome | null> {
  const model = draftModel(store);
  const written = await writeSkillWords({ runner: io.draft ?? claudeDraftRunner(), model, skill, stage, card, definition, inputs: skillInputs(stage, card), next: nextTitleOf(definition, stage),
    spent: costUsd => writeOrWait(store, () => store.recordDraftSpend({ repo: flow.repo, model: model === "default" ? null : model, costUsd }, clock()), DRAFT_TIMEOUT) });
  if (!written.ok) return { state: "retry", said: written.said };
  const act = skillAsks(skill) === "options" ? "choose" : "answer", now = clock();
  await writeOrWait(store, () => store.transact(() => {
    if (!store.finishFlowStep(card.id, card.entry, { state: "passed", result: act === "choose" ? "Wrote the options." : "Wrote the questions.", log: `Claude (${model}) · ${(written.ms / 1000).toFixed(1)} s`, durationMs: written.ms }, now, attempt)) return;
    if (openSkillStep(store, definition, stage, { card: card.id, entry: card.entry }, skill, written.words, flow, now)) {
      notifyPeople(store, card, [flowPersonOf(store.getFlowCard(card.id) ?? card, flow)], null, { key: `skill:${card.entry}`, attention: true, subject: act === "choose" ? `Choose an option for “${card.title}”` : `“${card.title}” has questions for you`,
        body: `${stage.title} needs you. Open the card in the Mac or iPhone app.` }, now);
    }
  }), DRAFT_TIMEOUT); // Lost, it would be written and paid for again: worth as long a wait as writing it.
  return null;
}

/** A draft step's result: the draft whole, on the card and in its log. */
function draftOutcome(text: string, model: string, ms: number | null, shortened: boolean): Outcome {
  const words = text.split(/\s+/).filter(Boolean).length;
  const over = text.length > DRAFT_CHARS ? ` It is still over the ${DRAFT_CHARS.toLocaleString("en-US")}-character limit after one ask to shorten, so it is kept whole.` : shortened ? " Shortened once to fit." : "";
  return { state: "passed", said: `Drafted ${words} word${words === 1 ? "" : "s"}.${over}`, output: text, log: `Claude (${model})${ms === null ? "" : ` · ${(ms / 1000).toFixed(1)} s`}\n\n${text}` };
}

/** A sort: Jev picks one of the zone's answers for the card; the answer (or the not-sure path) says where it goes. */
async function sortCard(definition: FlowDefinition, stage: FlowStage, card: FlowCardRow, key: string, io: StepIo): Promise<Outcome> {
  const index = definition.stages.findIndex(one => one.id === stage.id);
  const earlier = definition.stages.filter((one, at) => at !== index && card.outputs[one.id] !== undefined).map(one => ({ id: one.id, title: one.title }));
  const asked = await askJev(io.fetch, key, sortRequest(stage.sort!, sortState(card, earlier)));
  if (!asked.ok) return { state: "retry", said: asked.said };
  const decision = readJevAnswers(stage, asked.body, asked.ms);
  if ("problem" in decision) return { state: "retry", said: decision.problem };
  return { state: "passed", said: sortWords(decision), log: sortLog(stage, decision), to: decision.to, decisionJson: JSON.stringify(decision), unsure: !decision.confident };
}

/** A script step: a fresh detached copy at the card's latest result (or the base branch), the approved setup, then the script. */
/**
 * A script zone (v90: code steps): the script runs with the card as its input, in a clean folder or in
 * a copy of the card's work (after the project's setup), inside the agents' fence. What it prints is
 * the step's result; a last "goto:" line picks one of the zone's answers.
 */
async function runCheck(store: Store, flow: FlowRow, stage: FlowStage, script: FlowScriptRow, card: FlowCardRow, commit: string | null, io: StepIo): Promise<Outcome> {
  const copy = (stage.runIn ?? "copy") === "copy";
  const where = !copy ? "" : commit === null ? ` on ${io.base}` : ` on commit ${commit.slice(0, 7)}`;
  // The secrets it names, from the flow's saved ones: a missing one is said, never run without.
  const saved = readFlowSecrets(io.dir, flow.repo);
  const missing = (stage.secrets ?? []).filter(name => saved[name] === undefined);
  if (missing.length > 0) return { state: "failed", said: `${script.name} needs the secret${missing.length === 1 ? "" : "s"} ${missing.join(", ")}. Save ${missing.length === 1 ? "it" : "them"} on the zone, then move the card back to try again.` };
  const secrets = Object.fromEntries((stage.secrets ?? []).map(name => [name, saved[name]!]));
  mkdirSync(io.scratch, { recursive: true });
  const path = copy ? join(io.scratch, `flow-check-${card.id}-${card.entry}`) : cleanFolder(io.scratch, `flow-run-${card.id}-${card.entry}`);
  const cleanup = () => cleanupTemporaryCheckout(path, path, copy ? () =>
    io.git("git", ["-C", flow.repo, "worktree", "remove", "--force", path], { timeoutMs: 60_000 }) : undefined);
  if (copy) {
    if (quarantined(path)) return { state: "failed", said: `The checkout transfer didn't finish. Inspect ${path} before retrying.` };
    rmSync(path, { recursive: true, force: true });
    // Forced: Git still lists the copy a stopped worker left at this very path.
    const added = await io.git("git", ["-C", flow.repo, "worktree", "add", "--force", "--detach", path, commit ?? io.base], { timeoutMs: 120_000 });
    if (added.code !== 0) return { state: "retry", said: `Couldn't make a copy of${where}: ${added.stderr.trim().split("\n")[0]?.slice(0, 160) ?? "git refused"}.` };
  }
  // Browser use, proved at the moment of launch: a zone that says it starts a browser runs only with a person's standing
  // approval (flow-browser.ts); then its script, and only its script, gets Chromium's one service.
  const wantsBrowser = stage.browser === true;
  // Read once: the drawing and the script this launch runs are the very objects the browser decision is about.
  const running = flowDefinitionOf(flow);
  const standing = !wantsBrowser ? null : running === null || running.stages.find(one => one.id === stage.id) === undefined || JSON.stringify(running.stages.find(one => one.id === stage.id)) !== JSON.stringify(stage)
    ? { allowed: false as const, said: "This zone changed while it was starting, so it didn't run." } : browserStanding(store, flow.id, stage.id, { definition: running, script });
  if (standing !== null && !standing.allowed) {
    await cleanup();
    return { state: "failed", said: standing.said };
  }
  const launch = await flowLaunch(store, { repo: flow.repo, folder: path, scratch: io.scratch, copy, policy: store.flowFencePolicy(flow.id), ...(standing?.allowed === true ? { browser: true as const } : {}), ...(io.fenceAvailable === undefined ? {} : { available: io.fenceAvailable }), ...(io.home === undefined ? {} : { home: io.home }) });
  try {
    if (launch !== null && "problem" in launch) return { state: "failed", said: launch.problem };
    // The project's setup never gets the browser rule: only the zone's script asked for it.
    const setupFence = launch?.fence === undefined ? undefined : { ...launch.fence, fenceGrants: withoutBrowser(launch.fence.fenceGrants) };
    let log = "";
    const setup = copy ? store.liveWorktreeSetup(flow.repo) : null;
    if (setup !== null) {
      const shell = approvedCommandShell(setup.command);
      const prepared = await io.shell(shell.file, shell.args, { cwd: path, timeoutMs: setup.timeoutMs, envAllowlist: SETUP_ENV_ALLOWLIST, omitEnv: SETUP_ENV_DENYLIST, processGroup: true,
        ...(launch === null ? {} : { env: launch.env, ...setupFence }) });
      log += `$ ${setup.command}\n${prepared.stdout}${prepared.stderr}\n`;
      if (prepared.stoppedByPlane === true) return { state: "stopped", said: "Toolroll stopped while the project's setup ran." };
      if (prepared.code !== 0) return { state: "failed", said: `The project's setup failed before ${script.name} ran (exit ${prepared.code}).\n${tail(`${prepared.stdout}\n${prepared.stderr}`)}`, log, exitCode: prepared.code };
    }
    const definition = flowDefinitionOf(flow);
    const titleOf = (id: string) => definition?.stages.find(one => one.id === id.split(".")[0])?.title ?? id;
    // The card as data: never part of a command.
    const input = {
      card: { id: card.id, title: card.title, description: card.description, email: cardEmailOf(card) || null, note: card.note, owner: card.owner, source: card.source === null ? null : { kind: card.source.kind, label: card.source.label, url: card.source.url } },
      outputs: Object.fromEntries(shownOutputs(card.outputs).map(([id, text]) => [id, { zone: titleOf(id), text }])),
      flow: { id: flow.id, name: flow.name }, zone: { id: stage.id, title: stage.title }, visit: card.entry, commit,
      answers: (stage.routes ?? []).map(one => one.answer),
    };
    const env = { FLOW_NAME: flow.name, FLOW_CARD_ID: String(card.id), FLOW_CARD_TITLE: card.title, FLOW_COMMIT: commit ?? "", FLOW_SCRIPT: script.name, FLOW_PROJECT: flow.repo };
    // Checked again right before the script: the flow or its script may have changed while the setup ran.
    if (wantsBrowser) {
      const still = running === null ? { allowed: false as const, said: "This flow's drawing can't be read." } : browserStanding(store, flow.id, stage.id, { definition: running, script });
      if (!still.allowed) return { state: "failed", said: still.said, log };
    }
    // And at every spawn attempt (a retry after a failed spawn too): revoked or changed meanwhile, nothing starts.
    const stillApproved = !wantsBrowser || running === null ? undefined : () => browserStanding(store, flow.id, stage.id, { definition: running, script }).allowed;
    const ran = await runCode({ script, cwd: path, root: copy ? path : flow.repo, input, env, secrets, scratch: io.scratch, shell: io.shell, launch, ...(stillApproved === undefined ? {} : { beforeSpawn: stillApproved }) });
    log += ran.log;
    const output = ran.output === "" ? undefined : ran.output;
    // Where it ran goes at the end of the first line: "run-tests failed (exit 1) on main."
    const placed = (said: string) => { const [first = "", ...rest] = said.split("\n"); return [first.replace(/\.$/, `${where}.`), ...rest].join("\n"); };
    if (ran.state === "stopped") return { state: "stopped", said: ran.said };
    if (ran.state === "failed") return { state: ran.outOfTime === true ? "unknown" : "failed", said: placed(ran.said), log, exitCode: ran.exitCode, ...(output === undefined ? {} : { output }) };
    if (ran.goTo === null) return { state: "passed", said: copy ? `${script.name} passed${where}.` : `${script.name} ran.`, log, exitCode: 0, ...(output === undefined ? {} : { output }) };
    const route = (stage.routes ?? []).find(one => one.answer.toLowerCase() === ran.goTo!.toLowerCase());
    if (route === undefined) return { state: "failed", said: `${script.name} picked “${ran.goTo}”, but this zone has no answer called that${(stage.routes ?? []).length === 0 ? "" : ` (it has ${(stage.routes ?? []).map(one => one.answer).join(", ")})`}.`, log, exitCode: 0, ...(output === undefined ? {} : { output }) };
    return { state: "passed", said: `${script.name} ran${where} and picked ${route.answer}.`, log, exitCode: 0, to: route.to, ...(output === undefined ? {} : { output }) };
  } finally {
    if (launch !== null && !("problem" in launch)) launch.dispose();
    await cleanup();
  }
}

/** A fence's grants without Chromium's service (a flow's setup, beside a script zone that has it). */
function withoutBrowser<T extends { browser?: true }>(grants: T): T {
  const { browser: _scriptOnly, ...rest } = grants;
  return rest as T;
}

/** What an update's run keeps once its comment is posted, so trying again to close the issue never posts it twice. */
const COMMENTED = JSON.stringify({ commented: true });
/** Whether a failed `gh api` certainly posted nothing: it never ran, isn't signed in (its exit 4), never connected, or
 * GitHub said no (4xx, which gh ends its line with). Any other end, a 5xx included, may have come after the comment did. */
const surelyNotPosted = (ran: ExecResult): boolean => neverRan(ran) || (ran.signal == null
  && (ran.code === 4 || /\(HTTP 4(?!08)\d\d\)\s*$|^error connecting to |\bdial tcp\b/m.test(ran.stderr)));
/** Linear answered, and the answer was no. */
class LinearSaid extends Error {}

/** An update: a comment on the issue the card came from, and closing it if the zone says so. */
async function updateSource(store: Store, stage: FlowStage, card: FlowCardRow, io: StepIo, now: Date): Promise<Outcome> {
  const source = card.source;
  const text = fillFlowText(stage.message ?? "Done: {{card.title}}", { title: card.title, description: card.description, note: card.note, outputs: card.outputs });
  if (scanForSecrets(text).length > 0) return { state: "failed", said: "The comment looked like it held a key or password, so nothing was posted." };
  // A card from a chat channel (v89): the answer goes in the thread it came from.
  if (source?.chat !== undefined) {
    const replied = replyInChannel(store, source.chat, { card: card.id, entry: card.entry }, text, now);
    return replied.ok ? { state: "passed", said: `Answered in the ${source.label.replace(/ message$/, "")} thread.` } : { state: "failed", said: replied.said };
  }
  // An earlier try of this visit posted the comment and couldn't close the issue: only the closing is left.
  let commented = store.flowStepRun(card.id, card.entry)?.decisionJson === COMMENTED;
  const github = source?.kind === "github" && source.url !== null ? /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(issues|pull)\/(\d+)$/.exec(source.url) : null;
  if (github !== null) {
    const [, repo, what, number] = github;
    if (!commented) {
      const posted = await io.gh("gh", ["api", "-X", "POST", `repos/${repo}/issues/${number}/comments`, "-f", `body=${text}`], { timeoutMs: 20_000 });
      if (posted.stoppedByPlane === true) return { state: "stopped", said: "Toolroll stopped while it was posting the comment." };
      if (posted.timedOut) return { state: "unknown", said: "GitHub didn't answer in time." };
      const words = (posted.stderr || posted.stdout).trim().split("\n")[0]?.slice(0, 160) ?? "";
      if (posted.code !== 0) return surelyNotPosted(posted) ? { state: "retry", said: `GitHub didn't take the comment: ${words}.` } : { state: "unknown", said: `GitHub didn't confirm the comment${words === "" ? "" : `: ${words}`}.` };
    }
    if (stage.close === true && what === "issues") {
      const closed = await io.gh("gh", ["api", "-X", "PATCH", `repos/${repo}/issues/${number}`, "-f", "state=closed", "-f", "state_reason=completed"], { timeoutMs: 20_000 });
      if (closed.code !== 0) return { state: "retry", said: `Commented, but GitHub didn't close it: ${(closed.stderr || closed.stdout).trim().split("\n")[0]?.slice(0, 160)}.`, decisionJson: COMMENTED };
      return { state: "passed", said: `Commented on and closed ${source!.label}.` };
    }
    return { state: "passed", said: `Commented on ${source!.label}.` };
  }
  const linear = source?.kind === "linear" ? /^Linear ([A-Z][A-Z0-9]*-\d+)$/.exec(source.label)?.[1] ?? null : null;
  if (linear !== null) {
    const key = readLinearKey(io.dir);
    if (key === null) return { state: "failed", said: "Needs a Linear API key to update the issue. Add it on the flow's Triggers panel." };
    let posting = false;
    const ask = async (query: string, variables: Record<string, unknown>) => {
      const response = await io.fetch(LINEAR_URL, { method: "POST", headers: { "content-type": "application/json", authorization: key }, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(20_000) });
      const body = await response.json() as { data?: Record<string, unknown>; errors?: { message?: string }[] };
      if (response.status === 408 || response.status >= 500) throw new Error(`Linear said: status ${response.status}.`);
      if (!response.ok || (body.errors?.length ?? 0) > 0) throw new LinearSaid(`Linear said: ${(body.errors?.[0]?.message ?? `status ${response.status}`).slice(0, 160)}.`);
      return body.data ?? {};
    };
    try {
      const found = await ask("query FlowIssue($id: String!) { issue(id: $id) { id team { states(filter: { type: { eq: \"completed\" } }) { nodes { id name } } } } }", { id: linear });
      const issue = found["issue"] as { id: string; team: { states: { nodes: { id: string; name: string }[] } } } | null;
      if (issue === null || issue === undefined) return { state: "failed", said: `Linear has no issue ${linear} this key can see.` };
      posting = !commented;
      if (!commented) await ask("mutation FlowComment($input: CommentCreateInput!) { commentCreate(input: $input) { success } }", { input: { issueId: issue.id, body: text } });
      posting = false;
      commented = true;
      if (stage.close === true) {
        const done = issue.team.states.nodes[0];
        if (done === undefined) return { state: "passed", said: `Commented on ${linear}; its team has no done state to move it to.` };
        await ask("mutation FlowDone($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }", { id: issue.id, input: { stateId: done.id } });
        return { state: "passed", said: `Commented on ${linear} and moved it to ${done.name}.` };
      }
      return { state: "passed", said: `Commented on ${linear}.` };
    } catch (error) {
      if (posting && !(error instanceof LinearSaid) && !neverReached(error)) return { state: "unknown", said: "Linear didn't confirm the comment." };
      return { state: "retry", said: error instanceof Error ? error.message : "Couldn't reach Linear.", ...(commented ? { decisionJson: COMMENTED } : {}) };
    }
  }
  return { state: "passed", said: "Nothing to update: this card didn't come from a GitHub or Linear issue or a chat channel." };
}
