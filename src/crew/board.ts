import { handedOut, SHOWN_AS_MESSAGE, standsInChat } from "./copy.js";
import { createHash } from "node:crypto";
import { CREW_LIMITS as L, CREW_KINDS, CrewPostInputSchema, type CrewAuthor, type CrewOverlap, type CrewPort, type CrewPost, type CrewPostInput, type CrewPosted, type CrewRead, type CrewRefusal } from "../contracts/crew.js";
import { hasDisguisedText, hasForbiddenControls } from "../decision.js";
import { historyIncludesProject } from "../principal.js";
import { carriesKey } from "../secret-shapes.js";
import { publicChatText } from "../chat-display.js";
import type { Store } from "../store.js";
import { notifyWaiters } from "./wait.js";

type Row = Record<string, unknown>;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const deny = (reason: CrewRefusal, message = "Check the message and try again."): CrewPosted => ({ ok: false, reason, message });
const laneOf = (author: CrewAuthor) => author.kind === "lane" ? author.lane : null;
const parseAuthor = (row: Row) => JSON.parse(String(row.author)) as CrewAuthor;
const privileged = (a: CrewAuthor) => a.kind === "person" || a.kind === "lead";
const latest = "SELECT lease_id FROM claim WHERE task_ref=m.task_ref ORDER BY lease_generation DESC LIMIT 1";
export const defaultCrewSize = 5;
const maxMembers = 50;
// Two people can each have a private conversation with the same named Lead.
export const feedKey = (owner:string, lead:string) => JSON.stringify([owner,lead]);

export class Crew implements CrewPort {
  constructor(readonly store: Store) {}
  get db() { return this.store.handle; }

  // Membership comes only from the committed job, never a list of task ids sent by a device.
  register(job: { thread: number; owner: string; repo: string; tasks: readonly string[]; title?: string } & ({ card: number } | { sweep: number }), now: Date) {
    return this.store.transact(() => {
      const { thread, owner, repo, tasks } = job;
      const name = "card" in job ? `workflow:${job.card}` : `sweep:${job.sweep}`;
      if (tasks.length > defaultCrewSize) throw Error("Choose a job with up to five agents.");
      if ((!tasks.length && !("card" in job)) || !this.db.prepare("SELECT 1 FROM lead_thread WHERE id=? AND approver=? AND closed_at IS NULL").get(thread, owner)
        || !this.store.accountCanAccess(owner, repo)) throw Error("This project is unavailable.");
      if (tasks.some(id => !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/.test(id) || carriesKey(id))) throw Error("Invalid task.");
      const refs = tasks.map(task => this.store.lookupRef(task));
      if (refs.some(ref => ref?.repo !== repo)) throw Error("A task is outside this project.");
      const lead = this.db.prepare("SELECT lead FROM team_conversation WHERE thread=?").get(thread)?.lead ?? `lead:${thread}`;
      const title = "sweep" in job ? this.store.getSweep(job.sweep)?.title : job.title;
      this.db.prepare("INSERT OR IGNORE INTO crew_board(lead_thread_id,repo,job,card,created_at,lead_key,title) VALUES(?,?,?,?,?,?,?)")
        .run(thread, repo, name, "card" in job ? job.card : null, now.toISOString(), feedKey(owner,String(lead)), publicChatText(title ?? "", 200) || ("card" in job ? `Workflow ${job.card}` : `Job ${job.sweep}`));
      const row = this.db.prepare("SELECT id,seq FROM crew_board WHERE lead_thread_id=? AND job=? AND repo=?").get(thread, name, repo);
      if (!row) throw Error("This job belongs to another conversation.");
      const members = this.members(Number(row.id)).map(m=>String(m.lane_id));
      if (new Set([...members,...tasks]).size > defaultCrewSize) throw Error("Choose a job with up to five agents.");
      for (const ref of refs) this.db.prepare("INSERT INTO crew_member(board_id,lane_id,task_ref,joined_after) VALUES(?,?,?,?) ON CONFLICT(board_id,lane_id) DO NOTHING").run(row.id, ref!.externalId, ref!.id,row.seq);
      return Number(row.id);
    });
  }

  configure(board: number, enabled: boolean, now: Date) {
    this.store.transact(() => {
      const job = this.db.prepare("SELECT lead_thread_id,job FROM crew_board WHERE id=?").get(board);
      if (!job) throw Error("This job is unavailable.");
      this.db.prepare("UPDATE crew_board SET enabled=?,setup_revision=setup_revision+1 WHERE id=?").run(Number(enabled),board);
      this.db.prepare(`UPDATE lead_proposal SET state='expired',resolved_at=? WHERE id=(
        SELECT id FROM lead_proposal WHERE state='pending' AND kind='action' AND json_extract(payload_json,'$.operation')='crew_enable'
          AND thread=? AND json_extract(payload_json,'$.state.job')=? LIMIT 1)`).run(now.toISOString(),job.lead_thread_id,job.job);
    });
  }

  /** Takes these agents out of the chat. What they posted stays; their reserved files are free again. */
  leave(board: number, tasks: readonly string[]) {
    this.store.transact(() => {
      for (const task of tasks) this.db.prepare("DELETE FROM crew_member WHERE board_id=? AND lane_id=?").run(board, task);
    });
  }

  /** The agents' tasks that a message with these fields reaches: everyone in the chat, or the two sides of a private thread. */
  reached(board: number, message: { toLane?: string | null | undefined; replyTo?: number | null | undefined }): string[] {
    const root = message.replyTo ? this.db.prepare(`SELECT r.to_lane,r.author,r.claim_state FROM crew_post p JOIN crew_post r ON r.id=COALESCE(p.thread_root_id,p.id)
      WHERE p.board_id=? AND p.id=?`).get(board, message.replyTo) : undefined;
    const only = root?.to_lane && !standsInChat(root.claim_state) ? [String(root.to_lane), laneOf(parseAuthor(root))] : message.toLane ? [message.toLane] : null;
    return this.members(board).map(member => String(member.lane_id)).filter(task => !only || only.includes(task));
  }

  members(board: number) {
    return this.db.prepare(`SELECT m.*,r.repo FROM crew_member m JOIN task_ref r ON r.id=m.task_ref AND r.external_id=m.lane_id WHERE board_id=? LIMIT ?`).all(board, maxMembers + 1);
  }

  boardOf(member: { lane: string } | { card: number }) {
    const row = "lane" in member
      ? this.db.prepare("SELECT board_id AS id FROM crew_member WHERE lane_id=?").get(member.lane)
      : this.db.prepare("SELECT id FROM crew_board WHERE card=?").get(member.card);
    if (!row) return null;
    const id = Number(row.id);
    return this.access(id, "lane" in member ? { kind: "lane", ...member } : { kind: "workflow", card: member.card, step: "" })?.enabled ? id : null;
  }

  access(board: number, who: CrewAuthor) {
    const b = this.db.prepare(`SELECT b.*,t.approver,t.ceiling_digest FROM crew_board b JOIN lead_thread t ON t.id=b.lead_thread_id
      WHERE b.id=? AND t.closed_at IS NULL`).get(board);
    if (!b || (who.kind === "person" && b.approver !== who.name) || (who.kind === "workflow" && b.card !== who.card)) return null;
    const owner = String(b.approver), account = this.store.accountOf(owner);
    if (!account || account.revokedAt !== null || account.role !== "approver" || !this.store.accountCanAccess(owner, String(b.repo))) return null;
    const thread = Number(b.lead_thread_id);
    if (b.lead_key === feedKey(owner,"lead:" + thread)) {
      if (!historyIncludesProject(String(b.ceiling_digest), account, String(b.repo))) return null;
    } else {
      const team = this.db.prepare(`SELECT lead FROM team_conversation c WHERE c.thread=?
        AND EXISTS (SELECT 1 FROM json_each(c.projects_json) WHERE value=?)`).get(thread,b.repo);
      if (!team || b.lead_key !== feedKey(owner,String(team.lead)) || !this.store.canUseTeamMateThread(owner,account.generation,thread)) return null;
    }
    if (this.db.prepare(`SELECT 1 FROM crew_member m CROSS JOIN task_ref r ON m.task_ref=r.id
      WHERE m.board_id=? AND (r.repo IS NOT ? OR r.external_id<>m.lane_id) LIMIT 1`).get(board,b.repo)) return null;
    if (who.kind === "lane" && !this.db.prepare(`SELECT 1 FROM crew_member m JOIN task_ref r ON m.task_ref=r.id
      WHERE m.board_id=? AND m.lane_id=? AND r.repo=? AND r.external_id=m.lane_id`).get(board, who.lane, b.repo)) return null;
    return b;
  }

  lease(board: number, lane: string, now: Date) {
    return this.db.prepare(`SELECT c.* FROM crew_member m JOIN claim c ON c.lease_id=(${latest})
      WHERE m.board_id=? AND m.lane_id=? AND c.released_at IS NULL AND c.expires_at>?`).get(board, lane, now.toISOString());
  }

  private overlaps(board: number, lane: string, files: readonly string[], now: Date) {
    const result = new Map<string, CrewOverlap>();
    const exact = new Set<string>();
    for (const path of files) {
      exact.add(path);
      for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) exact.add(path.slice(0, i + 1));
    }
    const find = (predicate: string, ...args: unknown[]) => {
      const matches = this.db.prepare(`SELECT a.* FROM crew_claim a INDEXED BY crew_active
        CROSS JOIN crew_member m ON m.board_id=a.board_id AND m.lane_id=a.lane_id
        CROSS JOIN claim c ON c.lease_id=(${latest})
        WHERE a.board_id=? AND ${predicate} AND a.released_at IS NULL AND a.lane_id<>? AND a.expires_at>?
        AND c.lease_generation=a.lease_generation AND c.released_at IS NULL AND c.expires_at>? LIMIT ?`)
        .all(board, ...args, lane, now.toISOString(), now.toISOString(), L.page);
      for (const r of matches) result.set(JSON.stringify([r.post_id, r.path]), { post: Number(r.post_id), lane: String(r.lane_id), path: String(r.path) });
    };
    find("a.path IN (SELECT value FROM json_each(?))", JSON.stringify([...exact]));
    for (const path of files) if (path.endsWith("/")) find("a.path>=? AND a.path<?", path, path.slice(0, -1) + "0");
    return [...result.values()].slice(0, L.page);
  }

  details(post: CrewPost, now: Date) {
    const activeFiles = post.kind === "claim" && post.author.kind === "lane" ? this.db.prepare(`SELECT path FROM crew_claim
      WHERE post_id=? AND released_at IS NULL AND expires_at>? AND lease_generation=? LIMIT 20`)
      .all(post.id, now.toISOString(), this.lease(post.board,post.author.lane,now)?.lease_generation ?? -1).map(r => String(r.path)) : [];
    const replies = post.threadRoot ? 0 : this.db.prepare("SELECT seq FROM crew_post WHERE board_id=? AND thread_root_id=? LIMIT 51").all(post.board,post.id).length;
    const request = post.author.kind === "lane" && (post.kind === "failure" || (post.kind === "question" && post.toLane === null));
    return { ...post, activeFiles, replies, ...(request && { settled: this.settled(post) }) };
  }

  private settled(post: CrewPost): boolean {
    // The feed and the reply count are both capped. Seek the thread and the author separately, from this post on.
    const answer = this.db.prepare(`SELECT 1 FROM crew_post p INDEXED BY crew_thread
      WHERE p.board_id=? AND p.thread_root_id=? AND p.seq>? AND json_extract(p.author,'$.kind') IN ('person','lead')
      AND NOT ${SHOWN_AS_MESSAGE} LIMIT 1`).get(post.board, post.threadRoot ?? post.id, post.seq);
    if (answer) return true;
    return !!this.db.prepare(`SELECT 1 FROM crew_post p INDEXED BY crew_rate
      WHERE p.board_id=? AND p.author=? AND p.created_at>=? AND p.seq>? AND p.kind NOT IN ('status','control')
      AND NOT ${SHOWN_AS_MESSAGE} LIMIT 1`).get(post.board, JSON.stringify(post.author), post.at, post.seq);
  }

  view(r: Row): CrewPost {
    const overlaps = this.db.prepare("SELECT other AS post,lane,path FROM crew_overlap WHERE post=? ORDER BY other DESC LIMIT ?").all(r.id, L.page) as CrewOverlap[];
    return { id: Number(r.id), seq: Number(r.seq), board: Number(r.board_id), kind: r.kind as CrewPost["kind"], author: parseAuthor(r),
      threadRoot: r.thread_root_id as number | null, toLane: r.to_lane as string | null, files: JSON.parse(String(r.files_json)), body: String(r.body), at: String(r.created_at), overlaps };
  }

  /** Whoever isn't a person has what it reads here, so a message to everyone among it can't be taken back any more. */
  read(board: number, reader: CrewAuthor, after: number, limit: number, filter?: Parameters<CrewPort["read"]>[4]): CrewRead {
    if (reader.kind === "person") return this.page(board, reader, after, limit, filter);
    return this.store.transact(() => {
      const page = this.page(board, reader, after, limit, filter);
      handedOut(this.store, board, page.posts.map(post => post.seq));
      return page;
    });
  }

  private page(board: number, reader: CrewAuthor, after: number, limit: number, filter?: Parameters<CrewPort["read"]>[4]): CrewRead {
    const empty = { posts: [], next: after, skipped: 0 };
    if (!Number.isSafeInteger(after) || !Number.isSafeInteger(limit) || limit <= 0 || !this.access(board, reader)?.enabled) return empty;
    const size = Math.min(limit, reader.kind==="person" ? L.page : L.wakePosts), lane = laneOf(reader);
    const kinds = filter?.kinds ? CREW_KINDS.filter(k => filter.kinds!.includes(k)) : [null];
    // Before joining there are no addressed rows. Only the public prefix belongs in this history.
    const joined = lane ? Number(this.db.prepare("SELECT joined_after FROM crew_member WHERE board_id=? AND lane_id=?")
      .get(board,lane)?.joined_after ?? 0) : 0;
    const rows = kinds.flatMap(kind => {
      const clauses = ["board_id=?", lane ? "post_seq>?" : "seq>?"];
      const args: unknown[] = [board, after];
      if (lane) { clauses.push("lane_id=?"); args.push(lane); }
      if (reader.kind === "workflow" || reader.kind === "lead") clauses.push("to_lane IS NULL");
      if (kind) { clauses.push("kind=?"); args.push(kind); }
      if (filter?.thread) { clauses.push(lane ? "root=?" : "thread_root_id=?"); args.push(filter.thread); }
      const query = lane ? `SELECT * FROM crew_post WHERE board_id=? AND seq IN
        (SELECT post_seq FROM crew_wake WHERE ${clauses.join(" AND ")} ORDER BY post_seq LIMIT ?)`
        : `SELECT * FROM crew_post WHERE ${clauses.join(" AND ")} ORDER BY seq LIMIT ?`;
      const visible = this.db.prepare(query).all(...(lane ? [board] : []), ...args, size);
      if (joined <= after) return visible;
      const earlier = ["board_id=?", "to_lane IS NULL", "seq>?", "seq<=?"];
      const range: unknown[] = [board,after,joined];
      if (kind) { earlier.push("kind=?"); range.push(kind); }
      if (filter?.thread) { earlier.push("thread_root_id=?"); range.push(filter.thread); }
      return this.db.prepare(`SELECT * FROM crew_post WHERE ${earlier.join(" AND ")} ORDER BY seq LIMIT ?`).all(...range,size).concat(visible);
    }).sort((a,b) => Number(a.seq) - Number(b.seq)).slice(0, size);
    const posts: CrewPost[] = [];
    let room = L.wakeChars;
    for (const row of rows) {
      const post = this.view(row);
      if (reader.kind!=="person" && post.body.length>room) break;
      posts.push(post);
      room -= post.body.length;
    }
    return { posts, next: posts.at(-1)?.seq ?? after, skipped: rows.length-posts.length };
  }

  /** `everyone`: a message that names nobody is handed to each agent, whatever it subscribed to. Never for an agent's own.
   * `all`: the person chose everyone, so naming one of them leaves nobody out. */
  post(board: number, author: CrewAuthor, input: CrewPostInput, key: string, now: Date, release?: { post: number; path: string }, everyone: boolean | "all" = author.kind === "person"): CrewPosted {
    const parsed = CrewPostInputSchema.safeParse(input);
    if (!parsed.success || !key.trim() || key.length > 200) return deny("invalid");
    const { kind, files, body, replyTo } = parsed.data;
    let { toLane } = parsed.data;
    if ([input.body, ...files, ...(author.kind === "workflow" ? [author.step] : [])].some(t => hasDisguisedText(t) || hasForbiddenControls(t) || carriesKey(t)))
      return deny("secret", "Remove passwords, keys or hidden characters and try again.");
    const lane = laneOf(author), claiming = kind === "claim", paths = claiming || kind === "intent";
    if ((!privileged(author) && (kind === "decision" || kind === "control" || (release && !lane))) ||
      (paths && (!lane || !files.length || toLane)) || (release && (lane ? kind !== "status" : kind !== "decision"))) return deny("invalid");
    // The Lead and a workflow read only what the whole crew reads, so nobody could answer them in private.
    const publicOnly = (a: CrewAuthor) => a.kind === "lead" || a.kind === "workflow";
    if (toLane && publicOnly(author)) return deny("invalid", "Send this to the whole crew. A private reply can’t reach you.");
    return this.store.transact(() => {
      const b = this.access(board, author);
      if (!b) return deny("not-member", "This conversation is unavailable.");
      if (!b.enabled) return deny("off", "Crew chat is off.");
      const by = JSON.stringify(author), digest = sha(JSON.stringify([parsed.data, release]));
      const prior = this.db.prepare("SELECT * FROM crew_post WHERE board_id=? AND author=? AND retry=?").get(board, by, sha(key));
      if (prior) return prior.digest === digest ? { ok: true, post: this.view(prior) } : deny("invalid", "This message was already sent with different details.");
      const members = this.members(board).filter(m => m.repo === b.repo);
      const lease = lane && this.lease(board, lane, now);
      if (lane && !lease) return deny("not-member", "This attempt has ended.");
      if (lane && this.db.prepare("SELECT 1 FROM crew_post WHERE board_id=? AND author=? AND created_at>? LIMIT 1 OFFSET ?")
        .get(board, by, new Date(now.getTime() - 60_000).toISOString(), L.postsPerMinute - 1)) return deny("rate-limited", "Wait a minute before sending more messages.");
      const get = (id: unknown) => this.db.prepare("SELECT * FROM crew_post WHERE board_id=? AND id=?").get(board, id);
      const parent = replyTo ? get(replyTo) : undefined, first = parent?.thread_root_id ? get(parent.thread_root_id) : parent;
      // A post that shows as a message or a card has no thread in the chat, so an answer to it stands by itself (everyone.ts).
      const root = standsInChat(first?.claim_state) ? undefined : first;
      if (replyTo && !first) return deny("unknown-post");
      let audience: (string | null)[] = [];
      if (root?.to_lane) {
        if (lane && publicOnly(parseAuthor(root))) return deny("invalid", "A private reply can’t reach the sender. Send it to the whole crew.");
        const sender = laneOf(parseAuthor(root)), both = [sender, String(root.to_lane)];
        if (author.kind === "workflow" || author.kind === "lead" || (lane && lane !== sender && lane !== root.to_lane)) return deny("unknown-post");
        const recipient = (lane ? lane === root.to_lane : toLane === sender) && sender ? sender : String(root.to_lane);
        if (paths || (toLane && toLane !== recipient)) return deny("invalid");
        toLane = recipient;
        // A person's reply is for both agents in the thread, whichever one it names.
        if (!lane) audience = both;
      } else if (root && toLane) return deny("invalid");
      if (toLane && !members.some(m => m.lane_id === toLane)) return deny("not-member");
      const at = now.toISOString(), seq = Number(b.seq) + 1;
      if (release) {
        if (toLane || replyTo !== release.post || !files.includes(release.path)) return deny("invalid");
        const active = this.db.prepare("SELECT * FROM crew_claim WHERE board_id=? AND post_id=? AND path=? AND released_at IS NULL AND expires_at>?")
          .get(board, release.post, release.path, at);
        if (!active || (lane && lane !== active.lane_id) || this.lease(board, String(active.lane_id), now)?.lease_generation !== active.lease_generation)
          return deny("invalid", "This file is no longer reserved. Refresh the conversation.");
        this.db.prepare("UPDATE crew_claim SET released_at=? WHERE post_id=? AND path=?").run(at, release.post, release.path);
      }
      if (paths) this.db.prepare(`UPDATE crew_claim SET released_at=? WHERE rowid IN (SELECT rowid FROM crew_claim
        WHERE board_id=? AND released_at IS NULL AND expires_at<=? ORDER BY expires_at LIMIT ?)`).run(at, board, at, L.files);
      const conflicts = paths && lane ? this.overlaps(board, lane, files, now) : [];
      this.db.prepare("UPDATE crew_board SET seq=? WHERE id=?").run(seq, board);
      const id = Number(this.db.prepare(`INSERT INTO crew_post(board_id,lead_key,seq,author,kind,thread_root_id,to_lane,body,files_json,claim_state,created_at,retry,digest)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(board, b.lead_key, seq, by, kind, root?.id ?? null, toLane, body, JSON.stringify(files), release ? JSON.stringify(release) : first && !root ? JSON.stringify({ answers: first.id }) : null, at, sha(key), digest).lastInsertRowid);
      if (claiming && lease) for (const path of files) this.db.prepare(`INSERT INTO crew_claim VALUES(?,?,?,?,?,?,NULL)
        ON CONFLICT(board_id,path,lane_id) DO UPDATE SET post_id=excluded.post_id,lease_generation=excluded.lease_generation,expires_at=excluded.expires_at,released_at=NULL`)
        .run(board, lane, path, id, lease.lease_generation, new Date(now.getTime() + 900_000).toISOString());
      for (const c of conflicts) {
        const save = this.db.prepare("INSERT OR IGNORE INTO crew_overlap VALUES(?,?,?,?)");
        save.run(id, c.post, c.lane, c.path);
        save.run(c.post, id, lane, files.find(p => p === c.path || (c.path.endsWith("/") && p.startsWith(c.path)) || (p.endsWith("/") && c.path.startsWith(p))));
      }
      const mentions = new Set(body.match(/@[\w.:-]+/g)?.map(m => m.slice(1).replace(/[.:]$/, "")));
      const quiet = kind === "status" || /^nothing to add[.!]?$/i.test(body);
      const all = privileged(author) && !toLane && (everyone === "all" || everyone && !quiet && !members.some(m => mentions.has(String(m.lane_id))));
      for (const m of members) {
        const target = String(m.lane_id);
        if (toLane && target !== toLane && target !== lane && !audience.includes(target)) continue;
        const reason = target === lane || quiet ? null
          : toLane ? "direct" : kind === "decision" ? "decision" : mentions.has(target) ? "mention"
          : conflicts.some(c => c.lane === target) ? "overlap"
          : (parent && laneOf(parseAuthor(parent)) === target) || (root && laneOf(parseAuthor(root)) === target) ? "reply" : null;
        const wake = all ? "everyone" : reason === "direct" || (reason && JSON.parse(String(m.subscriptions)).includes(reason)) ? reason : null;
        this.db.prepare("UPDATE crew_member SET visible=visible+1 WHERE lane_id=?").run(target);
        this.db.prepare("INSERT INTO crew_wake VALUES(?,?,?,?,?,NULL,?,?)").run(board, target, seq, wake, Number(m.visible) + 1, kind, root?.id ?? null);
        if (wake) this.store.afterCommit(`crew:${board}:${target}`, () => notifyWaiters(this.store, target));
      }
      if (kind === "question" && !toLane && author.kind !== "person" && (author.kind === "lead" || mentions.has("person")))
        this.alert(b, id, "Your crew has a question", now);
      return { ok: true, post: this.view(get(id)!) };
    });
  }

  alert(b: Row, id: number, subject: string, now: Date) {
    this.store.enqueueNotification({ kind: "lead-update", pushClass: "attention", source: { project: String(b.repo) }, recipient: String(b.approver),
      dedupeKey: `crew:${id}`, subject, body: "Check crew chat in Lead.", link: "/chat" }, now);
  }
}
