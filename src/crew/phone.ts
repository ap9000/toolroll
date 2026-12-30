import { publicChatText } from "../chat-display.js";
import { switchCrew } from "../workflow-chat-change.js";
import { CrewPostInputSchema, type CrewKind } from "../contracts/crew.js";
import { refuse, sha256, type deviceReceipts } from "../engine-service.js";
import type { VerifiedApprover } from "../principal.js";
import type { Store } from "../store.js";
import { Crew, defaultCrewSize } from "./board.js";
import { finishedCrew } from "./retention.js";
import { answerToSendBack, correctLeadAnswer } from "../lead-answer.js";
import { handAgain } from "../lead-sent.js";
import { verifiedAuthor } from "../store.js";
import { crewNeedsLive } from "./passkey.js";
import { spend } from "./spend.js";
import { taskNeedsLive } from "../companion/phone-policy.js";
import { crewRequests, type CrewPage, type CrewRequest } from "./wire.js";

type Request = { [K in keyof CrewRequest]: { method: K } & import("zod").output<typeof crewRequests[K]> }[keyof CrewRequest];
type Params = Record<string, unknown>;
const unavailable = () => refuse("not_found", "This conversation is unavailable.");
const filters: Record<string, CrewKind[]> = { decisions: ["decision"], failures: ["failure"], intents: ["intent","claim"] };

export function phoneCrew(store: Store, method: keyof CrewRequest, params: Params, clock: () => Date, gate: {
  who(): VerifiedApprover; visible(repo: string): boolean; runVisible(run: NonNullable<ReturnType<Store["getRun"]>>): boolean;
  write(key: string, hash: string, act: Parameters<ReturnType<typeof deviceReceipts>["claim"]>[4]): Params;
  /** `live`: this change takes a fresh passkey on an iPhone (passkey.ts). */
  authorize(repo: string, defer: (signal: () => void) => void, live: () => boolean): void;
  control(act: "task.steer" | "task.stop", fields: Params, guard: () => void): Params;
}) {
  const data = crewRequests[method].safeParse(params).data ?? refuse("invalid_params", "Check the message and try again.");
  const args = { ...data, method } as Request;
  const crew = new Crew(store), who = gate.who(), author = { kind: "person" as const, name: who.name };
  const audience = (thread: number, ceiling: string, repo?: string) => {
    const team = crew.db.prepare("SELECT projects_json FROM team_conversation WHERE thread=?").get(thread);
    if (!team) return who.acceptsHistory(ceiling);
    return store.canUseTeamMateThread(who.name,who.generation,thread)
      && (!repo || !!crew.db.prepare("SELECT 1 FROM json_each(?) WHERE value=? LIMIT 1").get(team.projects_json,repo));
  };
  const readable = (thread: number, repo: string) => {
    const t = store.getLeadThread(thread);
    return !!t && t.closedAt === null && t.approver === who.name && audience(thread,t.ceilingDigest,repo) && gate.visible(repo)
      && (t.scope.kind === "lead" || (t.scope.kind === "project" ? t.scope.key === repo : store.lookupRef(t.scope.key)?.repo === repo));
  };
  const check = (board: number) => {
    const b = crew.access(board, author);
    if (!b || !readable(Number(b.lead_thread_id), String(b.repo))) return unavailable();
    return b;
  };
  const membersOf = (board: number) => crew.members(board).map(m => {
    const latest = crew.db.prepare("SELECT id FROM run WHERE task_ref=? ORDER BY id DESC LIMIT 1").get(m.task_ref);
    const run = latest && store.getRun(Number(latest.id));
    return run && gate.runVisible(run) ? { task: String(m.lane_id), provider:run.provider, run:run.finishedAt ? null : run.id }
      : { task:String(m.lane_id), provider:null, run:null };
  });
  if (args.method === "crew.board.list") {
    const thread = store.getLeadThread(args.thread);
    if (!thread || thread.approver !== who.name || thread.closedAt || !audience(args.thread,thread.ceilingDigest)) return unavailable();
    const rows = crew.db.prepare("SELECT id,job,title,enabled,repo FROM crew_board WHERE lead_thread_id=? AND id>? ORDER BY id LIMIT ?")
      .all(args.thread, args.cursor, args.limit);
    const jobs = rows.filter(r => readable(args.thread, String(r.repo)) && crew.access(Number(r.id), author))
      .map(r => ({ board: r.id, job: r.job, title: publicChatText(String(r.title), 200), enabled: !!r.enabled,
        finished: !!crew.db.prepare(finishedCrew).get(r.id), members: r.enabled ? membersOf(Number(r.id)) : [] }));
    const sweeps = crew.db.prepare(`SELECT s.id,s.repo,s.title,b.id AS board FROM lead_sweep s
      LEFT JOIN crew_board b ON b.lead_thread_id=s.thread AND b.job='sweep:'||s.id
      WHERE s.thread=? AND s.owner=? AND s.id>? ORDER BY s.id LIMIT ?`).all(args.thread,who.name,args.sweepCursor,args.limit);
    const available = sweeps.filter(r => !r.board && readable(args.thread,String(r.repo))).map(r => ({ sweep:r.id, title: publicChatText(String(r.title), 200) }));
    return { jobs, available, more: rows.length === args.limit || sweeps.length === args.limit, next: rows.at(-1)?.id ?? args.cursor, nextSweep: sweeps.at(-1)?.id ?? args.sweepCursor };
  }
  if ("answer" in args) {
    const given = store.getLeadProposal(args.card), task = given?.outcome?.["taskId"], question = given?.outcome?.["answered"];
    const project = typeof task === "string" ? store.lookupRef(task)?.repo : null;
    // The chat it was given in may be closed by now, so the task shows it too: whose Lead it was decides, and the project.
    const mine = () => !!project && gate.visible(project) && store.getLeadThread(given!.thread)?.approver === who.name;
    if (typeof question !== "number" || !mine()) return unavailable();
    if (store.isDemo()) return refuse("refused", "The demo authorizes nothing.");
    return gate.write(args.idempotencyKey, sha256(JSON.stringify([method,args])), defer => {
      if (gate.who().generation !== who.generation || !mine()) return unavailable();
      gate.authorize(project!, defer, () => taskNeedsLive(store, String(task)));
      const changed = correctLeadAnswer(store, { question, words: args.answer, person: who.name, at: clock(), file: (id, note) => store.fileSteerNote(id, verifiedAuthor(who.name), note, clock()) });
      return changed.ok ? { sent: !changed.finished, ...(changed.finished && { finished: true, sendBack: answerToSendBack(store, question) }) } : refuse("refused", changed.message);
    });
  }
  if ("card" in args) {
    const sent = store.getLeadProposal(args.card), task = sent?.outcome?.["taskId"], note = sent?.outcome?.["note"];
    const project = typeof task === "string" ? store.lookupRef(task)?.repo : null;
    if (sent?.kind !== "steer" || sent.state !== "confirmed" || typeof note !== "number" || !project || !readable(sent.thread, project)) return unavailable();
    if (store.isDemo()) return refuse("refused", "The demo authorizes nothing.");
    return gate.write(args.idempotencyKey, sha256(JSON.stringify([method,args])), defer => {
      if (gate.who().generation !== who.generation || !gate.visible(project)) return unavailable();
      gate.authorize(project, defer, () => taskNeedsLive(store, String(task)));
      if (!handAgain(store, note)) return refuse("refused", "This note was read meanwhile, or that attempt has ended.");
      return { sent: true };
    });
  }
  const sweep = "sweep" in args ? store.getSweep(args.sweep) : null;
  const repo = "board" in args ? String(check(args.board).repo)
    : sweep?.thread && sweep.owner === who.name && readable(sweep.thread, sweep.repo) ? sweep.repo : unavailable();
  if ("board" in args && !("enabled" in args) && !check(args.board).enabled) return unavailable();
  if ("task" in args) {
    const guard = () => {
      if (!check(args.board).enabled || crew.boardOf({ lane: args.task }) !== args.board) unavailable();
    };
    guard();
    // The original request holds the non-enumerable passkey proof for this exact change.
    return gate.control("note" in args ? "task.steer" : "task.stop", params, guard);
  }
  if ("cursor" in args) {
    const filter = "thread" in args ? { thread: args.thread } : { kinds: filters[args.filter] ?? [] };
    const page = crew.read(args.board, author, args.cursor, args.limit, "filter" in args && args.filter === "all" ? {} : filter);
    const posts = [];
    let bytes = 0;
    for (const post of page.posts) {
      const item = crew.details(post,clock());
      bytes += Buffer.byteLength(JSON.stringify(item));
      if (bytes > 900_000) break;
      posts.push(item);
    }
    const members = membersOf(args.board);
    return { posts, next: posts.at(-1)?.seq ?? args.cursor, skipped: 0, members } satisfies CrewPage;
  }
  if (!("idempotencyKey" in args)) return spend(crew, args.board);
  if (store.isDemo()) return refuse("refused", "The demo authorizes nothing.");
  return gate.write(args.idempotencyKey, sha256(JSON.stringify([method,args])), defer => {
    const current = gate.who();
    if (current.generation !== who.generation || !gate.visible(repo)) return unavailable();
    let board: number;
    if ("sweep" in args) {
      const job = store.getSweep(args.sweep);
      if (!job?.thread || job.owner !== who.name || job.repo !== repo || job.thread !== sweep?.thread || !readable(job.thread, repo)) return unavailable();
      const tasks = crew.db.prepare("SELECT root_task FROM lead_sweep_task WHERE sweep=? ORDER BY ordinal LIMIT ?").all(args.sweep,defaultCrewSize+1).map(r => String(r.root_task));
      if (tasks.length < 2 || tasks.length > defaultCrewSize || tasks.some(task => store.lookupRef(task)?.repo !== repo))
        return refuse("invalid_params","Crew chat needs two to five agents in one job.");
      board = crew.register({ owner: who.name, thread: job.thread, repo, tasks, sweep: args.sweep }, clock());
    } else board = args.board;
    // A change of the chat itself is asked below, once it is known who is in it.
    if (!("enabled" in args)) gate.authorize(repo, defer, () => crewNeedsLive(store, board, { ...("toLane" in args && { toLane: args.toLane }), ...("replyTo" in args && { replyTo: args.replyTo }) }));
    const b = check(board);
    if (crew.db.prepare(finishedCrew).get(board)) return refuse("refused","This job has finished.");
    if ("enabled" in args) {
      switchCrew(store,board,who.name,args.enabled,clock());
      gate.authorize(repo, defer, () => crewNeedsLive(store, board));
      store.recordAction({ at: clock().toISOString(), actor: who.name, repo, taskId: null, runId: null, action: "crew chat changed", outcome: args.enabled ? "on" : "off",
        source: "work", detail: JSON.stringify({ board }) });
      return { board, enabled: args.enabled };
    }
    if (!b.enabled) return unavailable();
    const release = "post" in args ? { post: args.post, path: args.path } : undefined;
    const { board: _, method: _method, idempotencyKey, ...input } = args;
    const post = CrewPostInputSchema.parse(release ? { kind: "decision", body: args.body, replyTo: release.post, files: [release.path] } : input);
    const sent = crew.post(board, author, post, idempotencyKey, clock(), release);
    if (!sent.ok) return refuse(sent.reason, sent.message);
    return { id: sent.post.id, seq: sent.post.seq };
  });
}
