import { createHash } from "node:crypto";
import { z } from "zod";
import { resolvedSetup, type ResolvedSetup } from "./contracts/workflow-draft.js";
import { taskSetup, type TaskSetup } from "./contracts/task-setup.js";
import { readFlowDefinition } from "./flows.js";
import { changeWorkflowCrew, type JobChat } from "./crew/workflow.js";
import type { Store } from "./store.js";

type StartChat = (job: JobChat) => void;
const chats = new WeakMap<Store, StartChat>();

export function connectJobChat(store: Store, start: StartChat) {
  chats.set(store, start);
}

export function startJobChat(store: Store, job: Omit<JobChat, "enabled">) {
  const card = store.getFlowCard(job.card), raw = card?.outputs["__setup"], flow = card && store.getFlow(card.flow);
  const setup = raw ? resolvedSetup.parse(JSON.parse(raw)) : undefined, kept = withoutDefaultChat(setup);
  if (card && flow && kept !== setup) {
    const read = readFlowDefinition(JSON.parse(flow.definitionJson), { stored: true });
    if (read.ok && !read.value.dynamic && read.value.stages.filter(stage => stage.kind === "task").length < 2) {
      store.updateFlowCard(card.id, { outputs: { ...card.outputs, __setup: JSON.stringify(kept) } }, job.now);
      return;
    }
  }
  changeJobChat(store, { ...job, enabled: true });
}

/** The setup without crew chat, when only a saved default asked for it. A default the work can't follow is left out and
 * the work goes ahead. A choice made for this very job is returned as it is, so it can be refused. */
export function withoutDefaultChat<T extends ResolvedSetup>(setup: T | undefined): T | undefined {
  if (setup?.communication !== "crew" || !setup.communicationBy) return setup;
  const { communicationBy: _, ...rest } = setup;
  return { ...rest, communication: "auto" } as T;
}

export function changeJobChat(store: Store, job: JobChat) {
  const start = chats.get(store);
  if (start) start(job);
  else changeWorkflowCrew(store, job);
}

const hash = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
/** Everyone's saved choices for one project, so deleting the project deletes them too. */
export const setupPrefix = (repo: string | null) => "new-task.v1:" + hash(repo) + ":";
export const setupKey = (actor: string, repo: string | null) => setupPrefix(repo) + hash(actor);
export const setupDefaults = z.strictObject({
  project: taskSetup.optional(),
  workflows: z.array(z.strictObject({ start: z.string().max(128), setup: taskSetup })).max(32).optional(),
});
export function savedSetups(store: Store, actor: string, repo: string) {
  const raw = store.installationFact(setupKey(actor, repo));
  const parsed = raw && JSON.parse(raw).setups;
  return parsed ? setupDefaults.parse(parsed) : {};
}

type Selection = { actor: string; repo: string; picked?: { start: string; name: string; summary: string } };
export function readSetup(store: Store, planning: unknown, communication: unknown, selection?: Selection): { setup?: ResolvedSetup; problem?: string } {
  const defaults = selection && savedSetups(store, selection.actor, selection.repo);
  const pick = selection?.picked;
  const saved = pick && defaults?.workflows?.find(w => w.start.split("@")[0] === pick.start.split("@")[0])?.setup;
  if (planning === undefined && communication === undefined && !defaults?.project && !saved) return {};
  const parsed = taskSetup.safeParse({ planning: planning === undefined ? "auto" : planning,
    communication: communication === undefined ? "auto" : communication });
  if (!parsed.success) return { problem: "Choose how to plan the task and whether agents can chat." };
  const setup: ResolvedSetup = parsed.data;
  for (const field of ["planning", "communication"] as const) {
    if (setup[field] !== "auto") continue;
    const by = saved && saved[field] !== "auto" ? "workflow" : defaults?.project && defaults.project[field] !== "auto" ? "project" : undefined;
    if (!by) continue;
    const source = by === "workflow" ? saved! : defaults!.project!;
    if (field === "planning") { setup.planning = source.planning; setup.planningBy = by; }
    else { setup.communication = source.communication; setup.communicationBy = by; }
  }
  if (pick && (saved || setup.planning === "dynamic")) { setup.from = pick.name; setup.summary = pick.summary; }
  return { setup };
}

/** Whether to send this to the Lead as a workflow. When only a default asks and the Lead can't take it, `otherwise` is the
 * setup to go ahead with instead, the ordinary way; without it, the person asked and a refusal stands. */
export function workflowRoute(store: Store, given: { planning: unknown; communication: unknown; setup: ResolvedSetup | undefined; preset: boolean; text: string }):
  { workflow: boolean; otherwise?: { setup: ResolvedSetup | undefined } } {
  const wanted = (setup?: ResolvedSetup) => given.preset ? setup?.planning === "dynamic" : needsWorkflow(setup, given.text);
  if (!wanted(given.setup)) return { workflow: false };
  const { setup: asked } = readSetup(store, given.planning, given.communication);
  if (wanted(asked)) return { workflow: true };
  if (!given.preset || !given.setup) return { workflow: true, otherwise: { setup: asked } };
  // The picked workflow keeps its own chat choice; only the default's planning is left out.
  const { planningBy: _, ...setup } = given.setup;
  return { workflow: true, otherwise: { setup: { ...setup, planning: "auto" } } };
}

/** The part of a setup a person chose. What a saved workflow, the project or the Lead filled in is left out. */
export function personSetup(setup?: ResolvedSetup | null): TaskSetup | undefined {
  if (!setup) return undefined;
  const planning = setup.planningBy ? "auto" : setup.planning, communication = setup.communicationBy ? "auto" : setup.communication;
  return planning === "auto" && communication === "auto" ? undefined : { planning, communication };
}

/** The person's choice for the workflow that filed this task, from its card. Two reads by key. */
export function setupOfTask(store: Store, task: string, viewer: string | null) {
  const id = /^flow:\d+:(\d+)$/.exec(store.filedViaOf(task) ?? "")?.[1];
  const card = id ? store.getFlowCard(Number(id)) : null, raw = card?.outputs["__setup"];
  const setup = raw ? personSetup(resolvedSetup.safeParse(JSON.parse(raw)).data) : undefined;
  return card && setup ? { ...setup, by: card.createdBy, you: card.createdBy === viewer } : undefined;
}

export function signalsFor(text: string) {
  const signals: ("list" | "shared-files" | "unclear-scope")[] = [];
  if (/\b(?:fan[ -]?out|for each (?:item|file|issue|package|project|entry)|list of (?:files|items|issues|packages))\b/i.test(text)) signals.push("list");
  if (/\b(?:overlapping|same|shared) files\b/i.test(text)) signals.push("shared-files");
  if (/\b(?:unclear scope|scope is unclear)\b/i.test(text)) signals.push("unclear-scope");
  return signals;
}

export function planningReason(text: string) {
  const signals = signalsFor(text);
  if (signals.includes("list")) return "Each item can be checked separately.";
  if (signals.length) return "The work needs a separate check before changes start.";
  return null;
}

export function needsWorkflow(setup: TaskSetup | undefined, text: string) {
  return !!setup && (setup.planning !== "auto" || setup.communication === "crew" || !!planningReason(text));
}

// A message in a shared thread has no queue row of its own to keep the choice on (team-leads.ts), so it is kept beside it.
export function saveTeamMessageSetup(store: Store, message: number, setup: TaskSetup) {
  store.handle.prepare("INSERT INTO crew_message_setup(message,setup) VALUES(?,?)").run(message, JSON.stringify(setup));
}
export function teamMessageSetup(store: Store, message: number): TaskSetup | undefined {
  const row = store.handle.prepare("SELECT setup FROM crew_message_setup WHERE message=?").get(message);
  return row ? taskSetup.parse(JSON.parse(String(row["setup"]))) : undefined;
}

/** The chat choice standing for a job the Lead wants to turn crew chat on for: this message's, then what the person chose
 * when they asked for the job, then the saved workflow's, then the project's. */
export function chatChoice(store: Store, actor: string, repo: string, job: string, person?: TaskSetup): TaskSetup["communication"] | undefined {
  const id = Number(job.split(":")[1]), fixed = (setup?: TaskSetup | null) => setup && setup.communication !== "auto" ? setup.communication : undefined;
  let asked: TaskSetup | undefined, flow: number | undefined;
  if (job.startsWith("workflow:")) {
    const card = store.getFlowCard(id), raw = card?.outputs["__setup"];
    flow = card?.flow;
    asked = raw ? personSetup(resolvedSetup.safeParse(JSON.parse(raw)).data) : undefined;
  } else {
    const proposal = store.getSweep(id)?.proposal, turn = proposal ? store.getLeadProposal(proposal)?.turn : null;
    const row = turn ? store.handle.prepare(`SELECT m.id, q.context_json FROM lead_message m LEFT JOIN lead_queue q ON q.message=m.id
      WHERE m.turn=? AND m.role='operator' LIMIT 1`).get(turn) : undefined;
    const context = row?.["context_json"] ? JSON.parse(String(row["context_json"])) : null;
    asked = row ? teamMessageSetup(store, Number(row["id"])) ?? personSetup(resolvedSetup.safeParse((context?.context ?? context)?.setup).data) : undefined;
  }
  const defaults = savedSetups(store, actor, repo);
  return fixed(person) ?? fixed(asked) ?? fixed(defaults.workflows?.find(w => w.start.split("@")[0] === "saved-" + flow)?.setup) ?? fixed(defaults.project);
}
