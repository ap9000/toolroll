/** What the Lead may change in a job's crew chat by itself: on, off, and which of the job's own agents are in it. */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { draftedFor } from "../actor.js";
import type { TaskSetup } from "../contracts/task-setup.js";
import type { VerifiedApprover } from "../principal.js";
import type { LeadProposal, Store } from "../store.js";
import { chatChoice } from "../task-setup.js";
import { switchCrew } from "../workflow-chat-change.js";
import { Crew, defaultCrewSize } from "./board.js";
import { crewSwitchNeedsLive, workNeedsLive } from "./passkey.js";
import { crewPickOf, saveCrewPick } from "./pick.js";
import { waitsForPerson, workPaused } from "../lead-may.js";
import { quotedOrPasted } from "../lead-heard.js";
import { leadSentOf } from "../lead-sent.js";
import { finishedCrew } from "./retention.js";

/** What the Lead reads when a change threw: a reason meant for it, or one plain line. */
export const whyUnchanged = (error: unknown) => error instanceof PersonsOwn ? error.message : "Nothing changed. This job can’t change its crew chat now.";

export const crewChange = z.strictObject({
  /** As the tool lists it: `sweep:12` or `workflow:6`. */
  job: z.string().regex(/^(?:sweep|workflow):[1-9]\d{0,14}$/),
  on: z.boolean(),
  agents: z.array(z.string().min(1).max(200)).min(2).max(defaultCrewSize).optional(),
});
export type CrewChange = z.infer<typeof crewChange>;

/** Whether the person's own message asks for this. Read from their words, never from what the Lead says they want. */
export function asksForCrew(message: string | null | undefined, on: boolean): boolean {
  return crewRequests(message, on).length > 0;
}

function crewRequests(message: string | null | undefined, on: boolean) {
  if (!message || quotedOrPasted(message)) return [];
  return message.split(/[!?;\n]+|\.(?=\s|$)/).filter(part => {
    const words = part.trim().toLowerCase().replace(/’/g, "'");
    if (!/\bcrew\b|\b(?:group|team) chat\b|\bagents?\b.*\b(?:talk|talking|chat|chatting|messages?|messaging|share|sharing)\b/.test(words)
      || /^(?:why|what|how|when|who|which|is|are|was|were|did|does|do you|should|if)\b/.test(words)) return false;
    if (/\b(?:don't|do not|never|no|not)\b/.test(words)) return false;
    const off = /\b(?:off|disable|stop|close|end|separate|separately|mute)\b/.test(words) || /\bwithout (?:the )?(?:crew|team|group) chat\b/.test(words);
    return on ? !off && /\b(?:on|enable|start|open|use|let|add|give|want|need|have|should|can|could|back)\b/.test(words) : off;
  });
}

type Turn = { thread: number; id: number; message: string | null | undefined; setup: TaskSetup | undefined;
  /** This turn has read something Toolroll didn't write itself. */
  heard: boolean;
  /** The person's own app sent this message, or the update runs for them. */
  own: boolean;
  /** The message holds only the person's words. */
  ownWords: boolean };
const refused = (message: string) => ({ ok: false as const, message });
const unavailable = "Choose one of the jobs this tool lists.";
/** Work that takes a passkey on an iPhone stays the person's, so the Lead is no way around it. Only turning on has a card. */
class PersonsOwn extends Error {
  constructor(on: boolean) {
    super(`Nothing changed. This job is part of a release or a protected project, so only the person can turn its crew chat ${on ? "on" : "off"}. ${
      on ? "Offer them the card: propose_action with crew_enable." : "Tell them where: in this chat's menu, Turn off crew chat."}`);
  }
}

/** The job's own agents. A report runs without the crew's tools, so it would only take a place. */
function agentsOf(store: Store, kind: string, id: number, repo: string) {
  const tasks = kind === "sweep" ? store.sweepTasks(id).map(task => task.rootTask)
    : store.handle.prepare("SELECT DISTINCT task_id FROM flow_step_task WHERE card=? ORDER BY task_id LIMIT 200").all(id).map(row => String(row["task_id"]));
  return tasks.filter(task => { const ref = store.lookupRef(task); return ref?.repo === repo && ref.deliverable !== "report"; });
}

/** A job's agents by its own name, for the tool's list. */
export function jobAgents(store: Store, job: string, repo: string) {
  const [kind, id] = job.split(":");
  return agentsOf(store, kind!, Number(id), repo);
}

function sweepsWithoutBoard(store: Store, who: VerifiedApprover, thread: number, limit: number) {
  return store.handle.prepare(`SELECT 'sweep:'||s.id AS job,s.title,s.repo FROM lead_sweep s WHERE s.thread=? AND s.owner=?
    AND NOT EXISTS (SELECT 1 FROM crew_board WHERE lead_thread_id=s.thread AND job='sweep:'||s.id)
    AND EXISTS (SELECT 1 FROM lead_sweep_task st JOIN task t ON t.id=st.root_task WHERE st.sweep=s.id AND t.state NOT IN ('done','cancelled'))
    ORDER BY s.id DESC LIMIT ?`).all(thread, who.name, limit);
}

/** Jobs in this conversation whose crew chat the Lead can turn on. */
export function quietJobs(store: Store, who: VerifiedApprover, thread: number) {
  const boards = store.handle.prepare("SELECT id,job,repo FROM crew_board WHERE lead_thread_id=? AND enabled=0 ORDER BY id DESC LIMIT 5").all(thread)
    .filter(board => !store.handle.prepare(finishedCrew).get(board["id"]!));
  const sweeps = sweepsWithoutBoard(store, who, thread, 5);
  return [...boards, ...sweeps].filter(row => who.repos.includes(String(row["repo"]))).flatMap(row => {
    const job = String(row["job"]), agents = jobAgents(store, job, String(row["repo"]));
    return agents.length > 1 ? [{ job, agents: agents.slice(0, 20) }] : [];
  });
}

/** Resolve the request independently of the model's choice. A partial list cannot prove a unique match. */
function requestedChange(store: Store, who: VerifiedApprover, turn: Turn, change: CrewChange, wanted: string[]) {
  const requests = turn.ownWords ? crewRequests(turn.message, change.on) : [];
  if (!requests.length) return false;
  const boards = store.handle.prepare("SELECT id,job,title,repo FROM crew_board WHERE lead_thread_id=? ORDER BY id DESC LIMIT 51").all(turn.thread);
  const sweeps = sweepsWithoutBoard(store, who, turn.thread, 51);
  if (boards.length > 50 || sweeps.length > 50) return false;
  const finished = store.handle.prepare(finishedCrew);
  const jobs = [...boards, ...sweeps].flatMap(row => {
    const job = String(row["job"]), repo = String(row["repo"]);
    if (!who.repos.includes(repo) || !store.accountCanAccess(who.name, repo) || row["id"] && finished.get(row["id"])) return [];
    const agents = jobAgents(store, job, repo);
    return row["id"] || agents.length > 1 ? [{ job, agents, title: String(row["title"]).trim().toLowerCase() }] : [];
  });
  return requests.some(request => {
    const words = request.toLowerCase().replace(/[,()]+/g, " ").replace(/\s+/g, " ").trim();
    const parts = words.split(/\b(?:except|excluding|exclude|but|besides|apart from|other than|leave out|without)\b/);
    if (parts.length > 2 || !change.on && parts.length > 1) return false;
    const tokens = (text: string) => text.match(/@?[\p{L}\p{N}][\p{L}\p{N}._:-]*/gu) ?? [];
    const filler = /^(?:the|a|on|off|turn|crew|group|team|chat|agents?|please|for|and|with|enable|disable|stop|start|back|these|everyone|all|them|can|could|you|use|let|talk|to|each|other|give|put|keep|separate|from|sharing|messages|chatting)$/;
    const names = (text: string) => tokens(text).filter(word => !filler.test(word)).map(word => word.replace(/^@/, ""));
    const except = parts[1] === undefined ? null : names(parts[1]);
    if (except?.length === 0) return false;
    const matches = jobs.flatMap(one => {
      const title = names(one.title).length ? " " + one.title + " " : "";
      const phrase = " " + parts[0]!.trim() + " ";
      const targets = names(title ? phrase.replace(title, " ") : phrase).filter(name => name !== one.job);
      const has = (name: string) => one.agents.some(agent => agent.toLowerCase() === name);
      if (!targets.every(has) || except && !except.every(has)) return [];
      const selected = one.agents.filter(agent => (!targets.length || targets.includes(agent.toLowerCase())) && !except?.includes(agent.toLowerCase()));
      return [{ job: one.job, selected, specific: targets.length > 0 || except !== null }];
    });
    const [match] = matches;
    if (matches.length !== 1 || match?.job !== change.job) return false;
    if (!change.on || !change.agents && !match.specific) return true;
    return match.selected.length === wanted.length && wanted.every(agent => match.selected.includes(agent));
  });
}

/** Runs inside the call's own transaction, after it proved the turn. Anything thrown here leaves the job as it was. */
export function leadCrewChange(store: Store, who: VerifiedApprover, turn: Turn, change: CrewChange, now: Date) {
  const crew = new Crew(store), { job, on } = change, [kind, number] = job.split(":"), id = Number(number);
  const row = crew.db.prepare("SELECT id,repo FROM crew_board WHERE lead_thread_id=? AND job=?").get(turn.thread, job);
  const sweep = kind === "sweep" ? store.getSweep(id) : null;
  const repo = row ? String(row["repo"]) : sweep?.thread === turn.thread && sweep.owner === who.name ? sweep.repo : null;
  if (!repo || !who.repos.includes(repo) || !store.accountCanAccess(who.name, repo)) return refused(row || kind === "sweep" ? unavailable
    : "This workflow was approved without crew chat. Draft the change with orchestrate_workflow for the person to approve.");
  if (!turn.own) return refused("Nothing changed. Only a message from the person's own app can change a crew.");
  if (!store.accountOf(who.name)?.passwordSet) return refused("Nothing changed. The person needs to set a password before crew chat can change.");
  // Asked before the change and after it, by the iPhone's own rule: before, for who is in the crew; after, for who joined.
  // Any of the job's work counts, also what a chosen few would leave out.
  const own = agentsOf(store, kind!, id, repo);
  const persons = () => { if (own.some(task => workNeedsLive(store, task)) || crewSwitchNeedsLive(store, repo, { thread: turn.thread, job })) throw new PersonsOwn(on); };
  persons();
  let board = row ? Number(row["id"]) : null;
  const before = board === null ? [] : crew.members(board).map(member => String(member["lane_id"]));
  for (const task of new Set([...own, ...before])) {
    const family = store.taskFamilyOf(task, [repo], false);
    if (!family || family.problem || family.versions.some(one => workPaused(store, one.refId, now) || waitsForPerson(store, one.id, one.refId)))
      return refused("Nothing changed. This job is waiting for the person.");
  }
  const wanted = on ? [...new Set(change.agents ?? (before.length > 1 ? before : own))] : before;
  const asked = requestedChange(store, who, turn, change, wanted);
  if (turn.heard && !asked) return refused("Nothing changed. This reply has read text from agents, files or pages, and that can’t change a crew. Tell the person what you suggest, or change it first in another reply.");
  const pick = board === null ? null : crewPickOf(store, repo, board);
  if (pick?.turn === turn.id) return refused("Nothing changed. You already changed this crew chat in this reply.");
  const { communication: here } = turn.setup ?? {}, chosen = here === "crew" || here === "isolated" ? here === "crew"
    : pick?.by === "person" ? pick.on : ({ crew: true, isolated: false, auto: null }[chatChoice(store, who.name, repo, job) ?? "auto"]);
  if (chosen !== null && chosen !== on && !asked) return refused(`Nothing changed. The person chose ${chosen ? "crew chat" : "separate work"} for this job. They can change it, or ask you to.`);

  const enabled = board !== null && !!crew.db.prepare("SELECT 1 FROM crew_board WHERE id=? AND enabled=1").get(board);
  if (on && (wanted.length < 2 || wanted.some(task => !own.includes(task) && !before.includes(task)))) return refused("Choose two to five agents from this job.");
  if (on && wanted.length > defaultCrewSize) return refused(`This job has ${wanted.length} agents and a crew holds ${defaultCrewSize}. Choose up to ${defaultCrewSize} with agents.`);
  const same = wanted.length === before.length && wanted.every(task => before.includes(task));
  if (enabled === on && same) return refused(`Nothing changed. Crew chat is already ${on ? "on" : "off"} for this job.`);
  board ??= crew.register({ owner: who.name, thread: turn.thread, repo, tasks: wanted, sweep: id }, now);
  if (crew.access(board, { kind: "person", name: who.name })?.["repo"] !== repo || crew.db.prepare(finishedCrew).get(board)) throw Error(unavailable);
  const saved = { by: asked ? "person" as const : "lead" as const, on, turn: turn.id };
  if (enabled !== on) switchCrew(store, board, who.name, on, now, saved);
  else saveCrewPick(store, repo, board, saved, now);
  // Before anyone the switch added is taken out again.
  persons();
  // Switching a workflow's chat on adds what its step filed meanwhile, so the agents are set after it.
  if (on) {
    crew.leave(board, crew.members(board).map(member => String(member["lane_id"])).filter(task => !wanted.includes(task)));
    crew.register({ owner: who.name, thread: turn.thread, repo, tasks: wanted, ...(kind === "sweep" ? { sweep: id } : { card: id }) }, now);
  }
  persons();
  const actor = draftedFor(who.name, "lead", false);
  store.recordAction({ at: now.toISOString(), actor, repo, taskId: null, runId: null, action: "crew chat changed", outcome: on ? "on" : "off",
    source: "work", detail: JSON.stringify({ board, by: "lead", turn: turn.id, ...(on && { agents: wanted }) }) });
  const said = !on ? "Turned off crew chat." : enabled ? `Crew chat now has ${wanted.length} agents.` : `Turned on crew chat for ${wanted.length} agents.`;
  const line = store.draftLeadProposal({ thread: turn.thread, turn: turn.id, kind: "action", ceilingDigest: who.ceilingDigest,
    payload: { version: 1, operation: "crew_enable", request: { board }, repo, title: "Crew chat", terms: [], stamp: randomUUID(), state: { job, line: { board, on } } } }, now);
  store.casLeadProposal(line, "drafting", "confirmed", actor, { ok: true, said, via: "lead" }, now);
  return { ok: true as const, body: { said, job, agents: on ? wanted.length : 0, shown: "The person sees this in the chat, with a button to undo it." } };
}

/** The Lead's own changes read as one quiet line. Its button stays only while what the line says still holds. Outside the
 * reader's projects (`repos`) neither the job nor the agent is looked up. */
export function crewLines(store: Store, proposals: readonly LeadProposal[], repos: readonly string[], past = false) {
  const sees = (repo: unknown) => typeof repo === "string" && repos.includes(repo);
  for (const proposal of proposals) {
    const crew = lineOf(store, proposal, sees, past);
    if (crew) proposal.crew = crew;
    else delete proposal.crew;
    const task = proposal.outcome?.["taskId"];
    const sent = typeof task === "string" && sees(store.lookupRef(task)?.repo) ? leadSentOf(store, proposal, past, readerOf(store, proposal.thread)) : undefined;
    if (sent) proposal.sent = sent;
    else delete proposal.sent;
  }
}

/** Whose answers these are to change, from the chat. In a team chat others read along, so there only the task offers it. */
const readerOf = (store: Store, thread: number) => store.handle.prepare("SELECT 1 FROM team_conversation WHERE thread=?").get(thread) === undefined ? store.getLeadThread(thread)?.approver ?? null : null;

const switched = z.object({ line: z.object({ board: z.int(), on: z.boolean() }) }), acted = z.object({ via: z.literal("lead"), board: z.int(), taskId: z.string() });
function lineOf(store: Store, { kind, state, payload, outcome, thread }: Pick<LeadProposal, "kind" | "state" | "payload" | "outcome" | "thread">, sees: (repo: unknown) => boolean, past: boolean): LeadProposal["crew"] {
  if (state !== "confirmed") return undefined;
  if (kind === "steer" || kind === "task_action") {
    const done = acted.safeParse(outcome).data;
    if (!done) return undefined;
    if (!sees(store.lookupRef(done.taskId)?.repo)) return { board: done.board };
    const stop = !past && kind === "task_action" ? store.stopOf(Number(payload["run"])) : null;
    return { board: done.board, task: done.taskId, ...(stop && stop.resumedAt === null && { stopped: true }) };
  }
  const line = kind === "action" && payload["operation"] === "crew_enable" ? switched.safeParse(payload["state"]).data?.line : undefined;
  if (!line) return undefined;
  const board = past ? undefined : store.handle.prepare(`SELECT b.enabled,b.repo FROM crew_board b JOIN lead_thread t ON t.id=b.lead_thread_id
    WHERE b.id=? AND t.id=? AND t.closed_at IS NULL`).get(line.board, thread);
  return { board: line.board, ...(board && sees(board["repo"]) && !!board["enabled"] === line.on && !store.handle.prepare(finishedCrew).get(line.board) && { on: line.on }) };
}
