import { publicChatText } from "../chat-display.js";
import type { Store } from "../store.js";
import { Crew, feedKey } from "./board.js";
import { SHOWN_AS_MESSAGE } from "./copy.js";
import { takesEveryone } from "./everyone.js";
import { spend } from "./spend.js";
import { z } from "zod";

const crewCursor = z.int().nonnegative();
export const crewPage = z.strictObject({ crewCursor: crewCursor.optional(), crewBefore: crewCursor.optional(), jobCursor: crewCursor.optional() });
export type CrewPageOptions = z.infer<typeof crewPage>;
export function queryPage(query: URLSearchParams) {
  const fields = ["crewCursor", "crewBefore", "jobCursor"].filter(k => query.has(k));
  return crewPage.safeParse(Object.fromEntries(fields.map(k => [k,
    query.getAll(k).length === 1 && /^(0|[1-9]\d*)$/.test(query.get(k)!) ? Number(query.get(k)) : null]))).data;
}

export function conversation(store: Store, leadId: string, account: string, page: CrewPageOptions, now: Date,
  visible: (repo: string, thread: number) => boolean, runVisible: (run: NonNullable<ReturnType<Store["getRun"]>>) => boolean, phone = false) {
  const crew = new Crew(store), db = crew.db, key = feedKey(account,leadId);
  // Jobs with an agent at work first, then the newest, so an older job never hides one that can still be stopped.
  // The cursor counts jobs already shown: the order isn't by id, and the apps page only while it grows.
  const from = page.jobCursor ?? 0, jobs = db.prepare(`SELECT j.* FROM crew_board j WHERE j.lead_key=? AND j.enabled=1
    ORDER BY EXISTS(SELECT 1 FROM crew_member m JOIN claim c ON c.task_ref=m.task_ref
      WHERE m.board_id=j.id AND c.released_at IS NULL AND c.expires_at>?) DESC, j.id DESC LIMIT 3 OFFSET ?`).all(key, now.toISOString(), from);
  // Opening shows the latest messages and crewBefore walks back from them. Replies open with their thread, so a busy
  // thread cannot fill the page. crewCursor walks forward over everything that is new.
  const back = page.crewCursor === undefined;
  const scan = back
    ? db.prepare(`SELECT p.*,${SHOWN_AS_MESSAGE} AS copied FROM crew_post p WHERE p.lead_key=? AND p.id<? ORDER BY p.id DESC LIMIT 200`).all(key,page.crewBefore ?? Number.MAX_SAFE_INTEGER)
    : db.prepare(`SELECT p.*,${SHOWN_AS_MESSAGE} AS copied FROM crew_post p WHERE p.lead_key=? AND p.id>? ORDER BY p.id LIMIT 21`).all(key,page.crewCursor!);
  // Newest first, so only a later answer or the agent's own update can settle a request.
  const answered = new Set<number>(), updated = new Set<string>();
  const rows = back ? scan.filter(r => {
    if (r.copied) return false;
    const author = JSON.parse(String(r.author));
    const root = r.thread_root_id;
    if (author.kind === "lane" && r.kind !== "status" && r.kind !== "control") {
      const agent = r.board_id + ":" + author.lane;
      const latest = !updated.has(agent);
      updated.add(agent);
      return root === null || (latest && !answered.has(Number(root)) &&
        (r.kind === "failure" || (r.kind === "question" && r.to_lane === null)));
    }
    if (root !== null && (author.kind === "person" || author.kind === "lead")) answered.add(Number(root));
    return root === null;
  }) : scan;
  if (!jobs.length && !scan.length && back && page.crewBefore === undefined && page.jobCursor === undefined) return undefined;
  const checked = new Map<number, ReturnType<Crew["access"]>>();
  const access = (id: number) => {
    if (!checked.has(id)) {
      const b = crew.access(id, { kind:"person", name:account });
      checked.set(id, b?.enabled && b.lead_key === key && visible(String(b.repo), Number(b.lead_thread_id)) ? b : null);
    }
    return checked.get(id);
  };
  const meters = [], running = [];
  for (const row of jobs.slice(0,2)) {
    const board = Number(row.id);
    if (!access(board)) continue;
    const meter = { board, job: publicChatText(String(row.title), 200), ...spend(crew, board), ...(takesEveryone(store, account, board, Number(row.lead_thread_id), phone, repo => visible(repo, Number(row.lead_thread_id))) && { everyone: true as const }) };
    meters.push(meter);
    for (const member of crew.members(board)) {
      const task = String(member.lane_id), lease = crew.lease(board, task, now);
      if (!lease) continue;
      const latest = db.prepare("SELECT id FROM run WHERE task_ref=? ORDER BY id DESC LIMIT 1").get(member.task_ref);
      const run = latest && store.getRun(Number(latest.id));
      if (run && run.finishedAt === null && run.leaseId === lease.lease_id && runVisible(run))
        running.push({ board, task, run:run.id, provider:run.provider, title: publicChatText(store.getTask(task)?.title ?? task, 160) });
    }
  }
  // The database assigns the id at commit. A later job, or equal timestamps, cannot strand a post behind the cursor.
  const groups: { board:number; job:string; posts:ReturnType<Crew["details"]>[] }[] = [];
  let last = page.crewCursor ?? 0, bytes = 0, full = rows.length > 20;
  const shown: [number, string, ReturnType<Crew["details"]>][] = [];
  for (const row of rows.slice(0,20)) {
    const board = Number(row.board_id), b = access(board);
    // A message to everyone stands in the chat itself.
    if (b && !row.copied) {
      const post = crew.details(crew.view(row),now);
      if (back && post.threadRoot !== null && post.settled) {
        last = post.id;
        continue;
      }
      bytes += Buffer.byteLength(JSON.stringify(post));
      if (bytes > 160_000 && shown.length) { full = true; break; }
      shown.push([board, publicChatText(String(b.title), 200), post]);
    }
    last = Number(row.id);
  }
  for (const [board, job, post] of back ? shown.reverse() : shown) {
    const group = groups.at(-1);
    if (group?.board === board) group.posts.push(post);
    else groups.push({ board, job, posts:[post] });
  }
  if (back && !full && scan.length === 200) { full = true; last = Number(scan.at(-1)!.id); }
  return { leadId, groups, next: back ? Number(scan[0]?.id ?? 0) : last, more: !back && full, ...(back && full && { before:last }), meters, running,
    nextJob: jobs.length > 2 ? from + 2 : null };
}
export type CrewConversation = NonNullable<ReturnType<typeof conversation>>;
