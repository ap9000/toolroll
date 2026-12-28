/**
 * Direct Chat /swarm, /goal and /loop (RM-SLASH Slice 2): parse what the person typed into the existing approval-card
 * request (a Lead sweep, a task that goes through the planner, or a scheduled flow), and place that request as a pending
 * card on the person's own Lead conversation. Nothing here runs, files or schedules anything: only the person's own yes
 * on the existing card does.
 */
import { prepareSharedAction, sharedActionReviewPath, type SharedAction } from "../chat-actions.js";
import { scanForSecrets } from "../evidence.js";
import { flowFromSteps } from "../flows.js";
import { scheduleFromWords } from "../flow-triggers.js";
import { describeSchedule, parseSchedule } from "../flow-schedule.js";
import { verifyApproverStanding } from "../principal.js";
import { resolveChatDailyTurns, type Store } from "../store.js";

const WORKFLOW_SLASH_COMMANDS = ["swarm", "goal", "loop"] as const;
export type WorkflowSlashCommand = (typeof WORKFLOW_SLASH_COMMANDS)[number];
export const isWorkflowSlashCommand = (name: string): name is WorkflowSlashCommand => (WORKFLOW_SLASH_COMMANDS as readonly string[]).includes(name);

export type WorkflowRequest =
  | { ok: true; operation: "sweep_file" | "direct_chat_promote" | "flow_create"; input: Record<string, unknown>; summary: string }
  | { ok: false; error: string };

const SWEEP_USAGE = "Use /swarm <brief> followed by 2 to 20 items, one per line.";
const LOOP_USAGE = "Try /loop every 2 hours | check the build.";

const shortTitle = (words: string, cap = 72): string => {
  const line = words.split("\n").map(one => one.trim()).find(one => one !== "") ?? "";
  return line.length > cap ? line.slice(0, cap - 1).trimEnd() + "…" : line;
};

const itemLine = (line: string): string => line.trim().replace(/^(?:[-*•]|\d{1,2}[.)])\s+/, "").trim();

function swarmRequest(args: string, thread: { id: string; repo: string }): WorkflowRequest {
  const lines = args.replace(/\r\n/g, "\n").split("\n");
  const piped = args.includes("|") && lines.length === 1 ? args.split("|").map(one => one.trim()) : null;
  let brief: string, items: string[];
  if (piped !== null) {
    brief = piped[0] ?? ""; items = piped.slice(1).map(itemLine).filter(one => one !== "");
  } else {
    const marked = new Set(lines.filter(line => /^\s*(?:[-*•]|\d{1,2}[.)])\s+/.test(line)));
    if (marked.size > 0) {
      brief = lines.filter(line => !marked.has(line)).map(one => one.trim()).filter(one => one !== "").join("\n");
      items = lines.filter(line => marked.has(line)).map(itemLine).filter(one => one !== "");
    } else {
      const filled = lines.map(one => one.trim()).filter(one => one !== "");
      brief = filled[0] ?? ""; items = filled.slice(1);
    }
  }
  if (!brief || items.length < 2 || items.length > 20) return { ok: false, error: SWEEP_USAGE };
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
  if (goal === "") return { ok: false, error: "Use /goal followed by the task you want planned." };
  // The shared promotion card shows the first 280 characters. Never ask for approval of hidden instructions.
  if (goal.length > 280) return { ok: false, error: "Keep the objective to 280 characters so it fits on the approval card." };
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
  const tokens = [...words.matchAll(/\S+/g)];
  for (let n = Math.min(tokens.length - 1, 6); n >= 1; n--) {
    const start = tokens[n]!.index;
    const schedule = scheduleFromWords(words.slice(0, start));
    if (schedule !== null) return { schedule, prompt: words.slice(start) };
  }
  return null;
}

function loopRequest(args: string, thread: { id: string; repo: string }): WorkflowRequest {
  const split = splitSchedule(args);
  if (split === null) return { ok: false, error: "I couldn’t read that schedule. " + LOOP_USAGE };
  if (split.prompt === "") return { ok: false, error: "Say what each run should do. " + LOOP_USAGE };
  if (split.prompt.length > 4000) return { ok: false, error: "The prompt is too long (at most 4000 characters)." };
  const parsed = parseSchedule(split.schedule);
  const when = parsed === null ? split.schedule : describeSchedule(parsed);
  const title = shortTitle("Loop: " + split.prompt, 80);
  let definition;
  try { definition = flowFromSteps([{ title: "Build", kind: "task", instructions: split.prompt, planning: "skip" }]); }
  catch { return { ok: false, error: "Check the instructions for this flow and try again." }; }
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

/** Called in the same transaction as the Direct Chat receipt, or as the one that read the workflow a change is for. Use a
 * separate, zero-cost local reply for each card so the normal Lead admission, promotion and review checks all apply. */
export function placeApprovalCard(
  store: Store, chat: { owner: string; repo: string; accountGeneration: number }, repos: readonly string[],
  request: Pick<Extract<WorkflowRequest, { ok: true }>, "input" | "summary"> & { operation: Extract<WorkflowRequest, { ok: true }>["operation"] | "flow_edit"; message?: string }, now: Date,
): { ok: true; reviewPath: string } | { ok: false; reason: string; /** In the workflow's own terms, which not every reader may see. */ inTerms?: true } {
  const verified = verifyApproverStanding(store, chat.owner, chat.accountGeneration, repos, "personal");
  if (!verified.ok || !verified.who.repos.includes(chat.repo)) return { ok: false, reason: "Check your project access and sign in again." };
  const who = verified.who;
  const session = store.activeLeadSession(who.name);
  const thread = store.liveLeadThreadFor(who.name);
  const config = store.getChatConfig();
  if (!session || !thread || !config || session.approverGeneration !== who.generation ||
      !who.acceptsCeiling(session.ceilingDigest) || !who.acceptsHistory(thread.ceilingDigest)) {
    return { ok: false, reason: "Send a message to Lead to open your conversation, then try again." };
  }
  let action: SharedAction;
  try { action = prepareSharedAction(store, who, request.operation, request.input, undefined, now); }
  catch (error) { return { ok: false, reason: error instanceof Error ? error.message : "Check the command and try again.", inTerms: true }; }

  const opened = store.openLeadTurn({
    approver: who.name, principal: who, session: session.id, thread: thread.id, credentialKey: session.credentialKey,
    reservedMicrousd: 0, dailyTurns: resolveChatDailyTurns(config.provider, config.dailyTurns),
    weeklyCeilingMicrousd: config.weeklyCeilingMicrousd, provider: config.provider, deadlineMs: 0,
  }, now);
  if (!opened.ok) return { ok: false, reason: opened.reason === "concurrent" || opened.reason === "backlog"
    ? "Wait for Lead to finish replying, then try again." : "Check your Lead session and chat limits before trying again." };
  const started = store.startLeadTurn(opened.id, now);
  if (!started.ok) throw Error("Could not prepare the approval card.");
  const id = store.draftLeadProposal({ thread: thread.id, turn: opened.id, kind: "action", payload: { ...action }, ceilingDigest: who.ceilingDigest }, now);
  if (!store.finalizeLeadTurn(opened.id, started.generation, {
    state: "answered", settledMicrousd: 0, tokensIn: 0, tokensOut: 0,
    message: { text: request.message ?? `Direct Chat proposed ${request.summary}.`, activity: "" },
  }, now)) throw Error("Could not save the approval card.");
  return { ok: true, reviewPath: sharedActionReviewPath(id) };
}
