/**
 * Direct Chat /swarm, /goal and /loop (RM-SLASH Slice 2): parse what the person typed into the existing approval-card
 * request (a Lead sweep, a task that goes through the planner, or a scheduled flow), and place that request as a pending
 * card on the person's own Lead conversation. Nothing here runs, files or schedules anything: only the person's own yes
 * on the existing card does.
 */
import { prepareSharedAction, sharedActionReviewPath, type SharedAction } from "../chat-actions.js";
import { scanForSecrets } from "../evidence.js";
import { scheduleFromWords } from "../flow-triggers.js";
import { describeSchedule, parseSchedule } from "../flow-schedule.js";
import { verifyApproverStanding } from "../principal.js";
import type { Store } from "../store.js";

const WORKFLOW_SLASH_COMMANDS = ["swarm", "goal", "loop"] as const;
export type WorkflowSlashCommand = (typeof WORKFLOW_SLASH_COMMANDS)[number];
export const isWorkflowSlashCommand = (name: string): name is WorkflowSlashCommand => (WORKFLOW_SLASH_COMMANDS as readonly string[]).includes(name);

export type WorkflowRequest =
  | { ok: true; operation: "sweep_file" | "direct_chat_promote" | "flow_create"; input: Record<string, unknown>; summary: string }
  | { ok: false; error: string };

const SWEEP_USAGE = "Use /swarm <shared brief>, then one item per line (2 to 20 items). Lines starting with - or * are items.";
const LOOP_USAGE = "Use /loop <schedule> | <prompt>, for example /loop every 2 hours | check the build, or /loop daily 09:00 | triage new issues.";

const shortTitle = (words: string, cap = 72): string => {
  const line = words.split("\n").map(one => one.trim()).find(one => one !== "") ?? "";
  return line.length > cap ? line.slice(0, cap - 1).trimEnd() + "…" : line;
};

const itemLine = (line: string): string => line.trim().replace(/^(?:[-*•]|\d{1,2}[.)])\s+/, "").trim();

function swarmRequest(args: string, thread: { id: string; repo: string }): WorkflowRequest {
  const lines = args.replace(/\r\n/g, "\n").split("\n");
  const piped = args.includes("|") && lines.length === 1 ? args.split("|").map(one => one.trim()).filter(one => one !== "") : null;
  let brief: string, items: string[];
  if (piped !== null) {
    brief = piped[0] ?? ""; items = piped.slice(1).map(itemLine).filter(one => one !== "");
  } else {
    const marked = lines.filter(line => /^\s*(?:[-*•]|\d{1,2}[.)])\s+/.test(line));
    if (marked.length > 0) {
      brief = lines.filter(line => !marked.includes(line)).map(one => one.trim()).filter(one => one !== "").join("\n");
      items = marked.map(itemLine).filter(one => one !== "");
    } else {
      const filled = lines.map(one => one.trim()).filter(one => one !== "");
      brief = filled[0] ?? ""; items = filled.slice(1);
    }
  }
  if (brief === "") return { ok: false, error: "Say the shared brief first. " + SWEEP_USAGE };
  if (items.length < 2) return { ok: false, error: "A sweep needs at least 2 items. " + SWEEP_USAGE };
  if (items.length > 20) return { ok: false, error: "A sweep takes at most 20 items." };
  return {
    ok: true, operation: "sweep_file",
    input: {
      repo: thread.repo, title: shortTitle(brief), brief,
      items: items.map(item => ({ title: shortTitle(item), item })),
      acceptance: [{ id: "c1", statement: "Each item is done as the shared brief asks, with its verdict reported.", evidence: ["manual-review"] }],
      maxParallel: 3,
    },
    summary: "a sweep of " + String(items.length) + " items",
  };
}

function goalRequest(args: string, thread: { id: string; repo: string }): WorkflowRequest {
  const goal = args.trim();
  if (goal === "") return { ok: false, error: "Say the objective. Use /goal <objective>." };
  if (goal.length > 8000) return { ok: false, error: "The objective is too long (at most 8000 characters)." };
  return {
    ok: true, operation: "direct_chat_promote",
    input: { repo: thread.repo, chat: thread.id, title: shortTitle(goal, 120), goal, planning: "required" },
    summary: "a planned task",
  };
}

function splitSchedule(args: string): { schedule: string; prompt: string } | null {
  const words = args.trim();
  const bar = words.indexOf("|");
  if (bar >= 0) {
    const schedule = scheduleFromWords(words.slice(0, bar));
    return schedule === null ? null : { schedule, prompt: words.slice(bar + 1).trim() };
  }
  const tokens = words.split(/\s+/);
  for (let n = Math.min(tokens.length - 1, 6); n >= 1; n--) {
    const schedule = scheduleFromWords(tokens.slice(0, n).join(" "));
    if (schedule !== null) return { schedule, prompt: tokens.slice(n).join(" ").trim() };
  }
  return null;
}

function loopRequest(args: string, thread: { id: string; repo: string }): WorkflowRequest {
  const split = splitSchedule(args);
  if (split === null) return { ok: false, error: "That schedule isn't one I can read. " + LOOP_USAGE };
  if (split.prompt === "") return { ok: false, error: "Say what each run should do. " + LOOP_USAGE };
  if (split.prompt.length > 4000) return { ok: false, error: "The prompt is too long (at most 4000 characters)." };
  const parsed = parseSchedule(split.schedule);
  const when = parsed === null ? split.schedule : describeSchedule(parsed);
  const title = shortTitle("Loop: " + split.prompt, 80);
  const zone = (x: number, color: string) => ({ x, y: 0, w: 260, h: 300, color });
  const definition = { version: 1, start: "build", stages: [
    { id: "build", title: "Build", kind: "task", zone: zone(0, "blue"), instructions: split.prompt, planning: "skip", approver: null, message: null, close: null, script: null, sort: null, next: "done", onFail: null },
    { id: "done", title: "Done", kind: "done", zone: zone(420, "green"), instructions: null, planning: null, approver: null, message: null, close: null, script: null, sort: null, next: null, onFail: null },
  ] };
  return {
    ok: true, operation: "flow_create",
    input: { repo: thread.repo, name: title, definition, trigger: { kind: "schedule", schedule: split.schedule, title: shortTitle(split.prompt, 80) } },
    summary: "a scheduled flow (" + when + ")",
  };
}

export function workflowSlashRequest(command: WorkflowSlashCommand, args: string, thread: { id: string; repo: string }): WorkflowRequest {
  if (scanForSecrets(args).length > 0) return { ok: false, error: "That text looks like it contains credentials, so no card was made." };
  return command === "swarm" ? swarmRequest(args, thread) : command === "goal" ? goalRequest(args, thread) : loopRequest(args, thread);
}

export type PlacedCard = { ok: true; proposal: number; reviewPath: string; action: SharedAction } | { ok: false; reason: string };

/**
 * Place a prepared request as a pending approval card on the person's own Lead conversation. The card is the existing
 * lead proposal the Lead itself drafts, so the existing review screen (/chat/action/<id>) and its confirm rules apply.
 * It needs a Lead conversation that is already open: this never starts, renews or ends one, and never runs a Lead turn.
 */
export function placeApprovalCard(store: Store, input: { owner: string; accountGeneration: number; repo: string; operation: "sweep_file" | "direct_chat_promote" | "flow_create"; request: Record<string, unknown> }, now: Date): PlacedCard {
  const verified = verifyApproverStanding(store, input.owner, input.accountGeneration, [input.repo], "personal");
  if (!verified.ok) return { ok: false, reason: "Your sign-in changed, so no approval card was made." };
  const who = verified.who;
  let action: SharedAction;
  try { action = prepareSharedAction(store, who, input.operation, input.request, undefined, now); }
  catch (error) { return { ok: false, reason: error instanceof Error ? error.message : "That card couldn't be prepared." }; }
  const session = store.activeLeadSession(input.owner);
  if (session === null) return { ok: false, reason: "Approval cards live on your Lead conversation, and none is open. Open Lead once (it starts your conversation), then send this command again." };
  if (session.approverGeneration !== who.generation || !who.acceptsCeiling(session.ceilingDigest)) return { ok: false, reason: "Your Lead conversation is from an earlier sign-in, so no approval card was made. Send Lead a message to renew it, then try again." };
  const thread = store.liveLeadThreadFor(input.owner);
  if (thread === null || !who.acceptsHistory(thread.ceilingDigest)) return { ok: false, reason: "Your Lead conversation isn't open for this project access, so no approval card was made." };
  const answered = store.handle.prepare("SELECT id FROM mate_turn WHERE session = ? AND thread = ? AND approver = ? AND state = 'answered' ORDER BY id DESC LIMIT 1").get(session.id, thread.id, input.owner) as { id: number } | undefined;
  const proposal = store.transact(() => {
    let turn: number;
    if (answered !== undefined) turn = Number(answered.id);
    else {
      // A Lead conversation with no answered turn yet gets one bookkeeping turn that spends nothing and calls no model.
      const opened = store.openLeadTurn({ approver: input.owner, session: session.id, thread: thread.id, credentialKey: session.credentialKey, reservedMicrousd: 0, dailyTurns: 1_000_000, weeklyCeilingMicrousd: Number.MAX_SAFE_INTEGER, deadlineMs: 60_000 }, now);
      if (!opened.ok) return null;
      const started = store.startLeadTurn(opened.id, now);
      if (!started.ok) return null;
      if (!store.finalizeLeadTurn(opened.id, started.generation, { state: "answered", settledMicrousd: 0, tokensIn: 0, tokensOut: 0 }, now)) return null;
      turn = opened.id;
    }
    const id = store.draftLeadProposal({ thread: thread.id, turn, kind: "action", payload: { ...action }, ceilingDigest: who.ceilingDigest }, now);
    store.handle.prepare("UPDATE lead_proposal SET state = 'pending' WHERE id = ? AND state = 'drafting'").run(id);
    return id;
  });
  if (proposal === null) return { ok: false, reason: "Lead is busy with a message right now, so no approval card was made. Try again once it answers." };
  return { ok: true, proposal, reviewPath: sharedActionReviewPath(proposal), action };
}
