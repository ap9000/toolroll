/**
 * What the Lead may do to one agent by itself, without a card: tell it something. One check decides it everywhere, for the
 * person's own sentence (lead-direct.ts) and for everything the Lead words itself (lead-step.ts). A direction decides
 * nothing: it approves nothing and changes no plan, file, limit, agent or permission, and the result passes the same
 * checks and review. The agent reads that it comes from the Lead (steer-from.ts).
 */
import { draftedFor } from "./actor.js";
import { openAgentQuestions, type AgentQuestion } from "./agent-board.js";
import { directChatProviderLabel, isDirectChatProvider } from "./agent-thread/direct-host.js";
import { effectiveChatApproval } from "./chat-approval.js";
import { publicChatText } from "./chat-display.js";
import { chatTaskRun } from "./chat-task-actions.js";
import { taskNeedsLive } from "./companion/phone-policy.js";
import { Crew } from "./crew/board.js";
import { PROVIDER_ID_VALUES } from "./contracts/provider.js";
import { LEAD_DIRECTION_ACTION, LEAD_PASSED_ON_ACTION } from "./lead-try-again.js";
import { verifiedAuthor, type Store, type VerifiedAuthor } from "./store.js";

/** Directions to one agent under one plan before its work has to move. */
export const DIRECTIONS_WITHOUT_PROGRESS = 2;

/** Why the Lead leaves a task to the person. */
export const NOT_THE_LEADS = {
  gone: "That task isn't available.",
  guarded: "This project, or this release work, asks the person first.",
  plan: "The person hasn't approved this plan, or its approval no longer stands.",
  stopped: "The person stopped or held this work.",
  waiting: "The agent waits for the person's answer.",
} as const;
export type LeadMay = { ok: true; repo: string; ref: number; plan: string; questions: AgentQuestion[] } | { ok: false; why: keyof typeof NOT_THE_LEADS };

/** The one check. Ask it in the transaction that acts, too. */
export function leadMay(store: Store, person: string, repos: readonly string[], task: string, now: Date): LeadMay {
  const no = (why: keyof typeof NOT_THE_LEADS) => ({ ok: false as const, why });
  const ref = store.lookupRef(task), repo = ref?.repo, scope = store.getScope(task);
  if (store.isDemo() || !ref || !repo || !store.getTask(task) || !repos.includes(repo) || !store.accountCanAccess(person, repo)) return no("gone");
  if (taskNeedsLive(store, task, repo) || !effectiveChatApproval(store, repo, person).ok) return no("guarded");
  if (scope === null || scope.termsProblem != null || scope.approvedDigest !== scope.digest || !store.modeApprovalLive(ref.id, now)) return no("plan");
  const retry = store.getTask(task)?.state === "failed" ? store.handle.prepare("SELECT i.id FROM incident i JOIN run r ON r.id=i.run WHERE r.task_ref=? AND i.resolved_at IS NULL AND i.kind='attempts-exhausted' ORDER BY i.id DESC LIMIT 1").get(ref.id) : null;
  if (workPaused(store, ref.id, now, retry ? Number(retry["id"]) : undefined)) return no("stopped");
  if (waitsForPerson(store, task, ref.id)) return no("waiting");
  return { ok: true, repo, ref: ref.id, plan: scope.digest, questions: openAgentQuestions(store, ref.id) };
}

export function workPaused(store: Store, ref: number, now: Date, incident?: number, resumeBy?: string): boolean {
  const last = store.handle.prepare("SELECT id FROM run WHERE task_ref=? ORDER BY id DESC LIMIT 1").get(ref);
  if (last && store.applicableStopFor(Number(last["id"])) !== null) return true;
  if (last && store.pauseStateOf(Number(last["id"])) !== null && (!resumeBy || store.handle.prepare(
    "SELECT 1 FROM run_pause WHERE run=? AND resumed_at IS NULL AND ended_at IS NULL AND requested_by IS NOT ? LIMIT 1"
  ).get(Number(last["id"]), resumeBy))) return true;
  return store.activeHolds(ref, now).some(hold => hold.ownerKind !== "incident" || hold.ownerId !== String(incident));
}

/** The agent waits for a decision of the person, or for their answer in the crew chat. Its own open question is told apart:
 * the Lead may answer one from what the person already settled (lead-answer.ts). */
export function waitsForPerson(store: Store, task: string, ref: number): boolean {
  if (store.decisionsForTask(ref).some(one => one.state === "open" && one.supersededReason === null)) return true;
  return store.handle.prepare(`SELECT 1 FROM crew_post q WHERE q.board_id=(SELECT board_id FROM crew_member WHERE lane_id=?) AND q.author=? AND q.kind='question' AND q.to_lane IS NULL AND q.body LIKE '%@person%'
    AND NOT EXISTS (SELECT 1 FROM crew_post a WHERE a.board_id=q.board_id AND a.id>q.id AND a.thread_root_id=coalesce(q.thread_root_id,q.id)
      AND json_extract(a.author,'$.kind')='person') LIMIT 1`).get(task, JSON.stringify({ kind: "lane", lane: task })) !== undefined;
}

/** What people call this agent. Two of one provider in a crew are told apart by their work. */
export function agentName(store: Store, task: string): string {
  const provider = (id: string) => String(store.handle.prepare("SELECT provider FROM run WHERE task_ref=(SELECT id FROM task_ref WHERE external_id=? AND backend='built-in') AND role='builder' ORDER BY id DESC LIMIT 1").get(id)?.["provider"] ?? "");
  const mine = provider(task), title = publicChatText(store.getTask(task)?.title ?? task, 200);
  if (!isDirectChatProvider(mine)) return title;
  const crew = new Crew(store), board = crew.boardOf({ lane: task });
  const shared = board !== null && crew.members(board).some(member => member["lane_id"] !== task && provider(String(member["lane_id"])) === mine);
  return shared ? `${directChatProviderLabel(mine)} on ${title}` : directChatProviderLabel(mine);
}

/** Directions the Lead worded itself under this plan since the work last moved, by Toolroll's own facts: a milestone the
 * agent reached, a change in how many files it changed, or an attempt that built. Never by what an agent says. */
export function directionsSinceProgress(store: Store, task: string, ref: number, plan: string): number {
  return Number(store.handle.prepare("SELECT count(*) AS n FROM action_ledger WHERE task_id=? AND action=? AND outcome=? AND at>=?")
    .get(task, LEAD_DIRECTION_ACTION, plan, movedAt(store, ref))!["n"]);
}
export function movedAt(store: Store, ref: number): string {
  return String(store.handle.prepare(`SELECT max(coalesce((SELECT max(created_at) FROM run_checkpoint WHERE task_ref=?1),''),
    coalesce((SELECT max(diff_at) FROM agent_now WHERE task_ref=?1),''),
    coalesce((SELECT max(finished_at) FROM run WHERE task_ref=?1 AND outcome='built'),'')) AS at`).get(ref)?.["at"] ?? "");
}

/** The attempt a direction reaches: the one at work, or the failed one whose next attempt already waits in the queue. */
export function buildingRun(store: Store, task: string, ref: number, now: Date): number | null {
  const live = chatTaskRun(store, task, "stop", now), role = live === null ? null : store.getRun(live)?.role;
  if (live !== null) return role === "builder" || role === "repair" ? live : null;
  const last = store.handle.prepare("SELECT id, role, outcome FROM run WHERE task_ref=? ORDER BY id DESC LIMIT 1").get(ref);
  return store.getTask(task)?.state === "queued" && last?.["role"] === "builder" && last["outcome"] === "failed"
    && store.applicableStopFor(Number(last["id"])) === null && store.activeHolds(ref, now).length === 0 ? Number(last["id"]) : null;
}

const short = (words: string, cap: number) => { const line = words.replace(/\s+/g, " ").trim(); return line.length <= cap ? line : `${line.slice(0, cap - 1).trimEnd()}…`; };
/** The name the Lead's notes and answers are saved under: never the person's. */
export const leadFor = (person: string): VerifiedAuthor => verifiedAuthor(draftedFor(person, "lead", false));

export type Told = { ok: true; said: string } | { ok: false; message: string };
/** Tells the agent, in the caller's own transaction, once `leadMay` said yes there. `draft` is the proposal that becomes the
 * card under the Lead's words. */
export function tellAgent(store: Store, person: string, may: LeadMay & { ok: true }, at: { task: string; turn: number; draft: number; note: string; why: string; words: "person" | "lead" }, now: Date): Told {
  const { task, note } = at, why = at.why.trim();
  if (!why) return { ok: false, message: "Add why: one short line that tells the person why the agent needs this now." };
  const run = buildingRun(store, task, may.ref, now);
  if (run === null) return { ok: false, message: "No agent is building this now." };
  if (at.words === "lead") {
    if (may.questions.length > 0) return { ok: false, message: "The agent waits for an answer to its question." };
    if (directionsSinceProgress(store, task, may.ref, may.plan) >= DIRECTIONS_WITHOUT_PROGRESS) return { ok: false, message: "You told this agent twice and its work hasn't moved. Tell the person what is wrong and what you suggest." };
  }
  const by = leadFor(person), filed = store.fileSteerNote(task, by, note.trim(), now);
  if (!filed.ok) return { ok: false, message: filed.problem ?? "The agent can't get this now." };
  const said = `Told ${agentName(store, task)}: ${short(note, 200)}\nWhy: ${short(why, 160)}`, board = new Crew(store).boardOf({ lane: task });
  store.recordAction({ at: now.toISOString(), actor: String(by), repo: may.repo, taskId: task, runId: run, action: at.words === "lead" ? LEAD_DIRECTION_ACTION : LEAD_PASSED_ON_ACTION,
    outcome: may.plan, source: "work", detail: JSON.stringify({ by: "lead", turn: at.turn, note: filed.id }) });
  store.casLeadProposal(at.draft, "drafting", "confirmed", String(by), { ok: true, said, taskId: task, via: "lead", note: filed.id, ...(board !== null && { board }) }, now);
  return { ok: true, said };
}

export function taskAgent(store: Store, task: string, repos: readonly string[], now: Date) {
  const product = (provider: unknown) => isDirectChatProvider(provider) ? directChatProviderLabel(provider) : null;
  const working = store.handle.prepare(`SELECT t.external_id AS task, t.repo, r.provider, r.id FROM run r INDEXED BY work_unfinished CROSS JOIN task_ref t ON t.id=r.task_ref
    WHERE r.outcome IS NULL AND r.role IN ('builder','repair') AND t.backend='built-in'`).all()
    .filter(row => repos.includes(String(row["repo"])) && chatTaskRun(store, String(row["task"]), "stop", now) === row["id"])
    .map(row => ({ id: String(row["task"]), agent: product(row["provider"]) }));
  const mine = working.find(one => one.id === task);
  const agent = mine ? mine.agent : product(store.handle.prepare("SELECT provider FROM run WHERE task_ref=? AND role IN ('builder','repair') ORDER BY id DESC LIMIT 1").get(store.lookupRef(task)?.id ?? 0)?.["provider"]);
  const only = !!mine && agent !== null && working.every(one => one === mine || one.agent !== agent);
  return { agent, only, working };
}

export function matchesProductAddress(words: string, { agent, only }: ReturnType<typeof taskAgent>): boolean {
  const message = words.trim().replace(/\s+/g, " ");
  return PROVIDER_ID_VALUES.every(provider => {
    const name = directChatProviderLabel(provider);
    return only && name === agent || !new RegExp(`(?:^|[.!?;] |\\b(?:have|tell|ask|please) |@)${name}\\b|\\b${name}(?:[,:]| please\\b)`, "i").test(message);
  });
}

/** Only an address that identifies one working agent can select words to pass on. */
export function personSentence(store: Store, words: string, task: string, { working }: ReturnType<typeof taskAgent>, verbatim: boolean): string | null {
  const agents = working.map(({ id, agent }) => ({ id, names: new Set([agentName(store, id), id, agent ?? ""].map(name => name.toLowerCase())) }));
  const mine = agents.find(one => one.id === task);
  if (!mine) return null;
  const names = [...mine.names].filter(name => name && name !== "it" && agents.every(one => one === mine || !one.names.has(name)));
  const starts = names.flatMap(name => [name + ",", name + ":", name + " please ", `tell ${name} to `, `please tell ${name} to `, `ask ${name} to `, `please ask ${name} to `]);
  for (const sentence of words.trim().split(/(?<=[.!?;])\s+/u)) {
    const start = starts.find(one => sentence.toLowerCase().startsWith(one));
    if (!start) continue;
    const rest = sentence.slice(start.length).trim();
    if (!rest || rest.endsWith("?")) continue;
    return verbatim ? rest : `${rest[0]!.toUpperCase()}${rest.slice(1).replace(/[.!?;]+$/, "")}.`;
  }
  return null;
}
