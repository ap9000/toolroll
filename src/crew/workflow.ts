import type { Store } from "../store.js";
import { Crew, defaultCrewSize } from "./board.js";

export type JobChat = { repo: string; actor: string; card: number; now: Date; enabled: boolean; thread?: number };
const unavailable = "Crew chat isn’t available for this job.";

function boardOfRun(crew: Crew, card: number) {
  const row = crew.db.prepare("SELECT id FROM crew_board WHERE card=?").get(card);
  return row ? Number(row.id) : null;
}

/** One crew per run, in the conversation that started it. Runs inside the approval's own transaction. */
export function changeWorkflowCrew(store: Store, job: JobChat) {
  store.transact(() => {
    const crew = new Crew(store), { card, repo, actor, now } = job;
    let board = boardOfRun(crew, card);
    if (!job.enabled) {
      if (board !== null) crew.configure(board, false, now);
      return;
    }
    if (board === null) {
      const run = store.getFlowCard(card), flow = run && store.getFlow(run.flow);
      if (!flow || flow.repo !== repo || run.createdBy !== actor) throw Error(unavailable);
      const thread = job.thread ?? store.liveLeadThreadFor(actor)?.id;
      if (thread === undefined) throw Error("Open your Lead conversation once, then turn on crew chat.");
      board = crew.register({ thread, owner: actor, repo, card, tasks: [], title: flow.name }, now);
    }
    if (crew.access(board, { kind: "person", name: actor })?.repo !== repo) throw Error(unavailable);
    crew.configure(board, true, now);
  });
}

/** Adds a step's newly filed tasks. A full crew never stops the work, so this says who was left out instead. */
export function joinWorkflowCrew(store: Store, card: number, tasks: readonly string[], now: Date): string {
  const crew = new Crew(store), board = boardOfRun(crew, card);
  const open = board === null ? null : crew.access(board, { kind: "workflow", card, step: "" });
  if (board === null || !open?.enabled) return "";
  const members = new Set(crew.members(board).map(m => String(m.lane_id)));
  // A report runs without the crew's tools, so it would only take a place.
  const waiting = tasks.filter(task => !members.has(task) && store.lookupRef(task)?.deliverable !== "report"), added = waiting.slice(0, Math.max(0, defaultCrewSize - members.size));
  if (added.length) crew.register({ thread: Number(open.lead_thread_id), owner: String(open.approver), repo: String(open.repo), card, tasks: added }, now);
  const left = waiting.slice(added.length);
  return left.length ? `Crew chat holds ${defaultCrewSize} agents, counting finished ones. ${left.join(", ")} can’t message the crew.` : "";
}
