/**
 * "Message everyone": one message, for the Lead and for every agent of one job's crew. The crew's copy is written in the
 * message's own transaction and stays out of the chat, where the message itself stands. Agents read it as information;
 * the Lead answers and directs them. Taking the message back takes both, or neither.
 */
import { historyIncludesProject } from "../principal.js";
import { publicChatText } from "../chat-display.js";
import type { Store } from "../store.js";
import { Crew } from "./board.js";
import { BY_ITS_PERSON, copyOf } from "./copy.js";
import { crewNeedsLive } from "./passkey.js";
import { finishedCrew } from "./retention.js";

export class CrewShareError extends Error {}
export const CREW_HAS_IT = "The Lead or an agent already has this message, so it can't be taken back.";
const OFF = "This job's crew chat isn't open any more. Send your message to the Lead.";

/** Whether this person, where they are now, may use this project: the check every other crew act makes (phone.ts). */
export type MayUse = (repo: string) => boolean;

/** Whether this person may send one message to the Lead and this job's crew. From an iPhone never where writing to
 * that crew takes a passkey: in a protected project, or while one of its agents works on a release. */
export function takesEveryone(store: Store, account: string, board: number, thread: number, phone: boolean, mayUse: MayUse): boolean {
  const crew = new Crew(store), b = crew.access(board, { kind: "person", name: account });
  return !!b?.["enabled"] && b["lead_thread_id"] === thread && mayUse(String(b["repo"]))
    && !store.handle.prepare("SELECT 1 FROM team_conversation WHERE thread=?").get(thread) && !store.handle.prepare(finishedCrew).get(board)
    && !(phone && crewNeedsLive(store, board));
}

/** Hands the saved message to the crew, proving again that this person may. Throws, so the message isn't sent either, when the crew can't have it. */
export function shareWithCrew(store: Store, message: { id: number; text: string; account: string; board: number; thread: number; phone: boolean; mayUse: MayUse }, now: Date): void {
  store.transact(() => {
    if (!takesEveryone(store, message.account, message.board, message.thread, message.phone, message.mayUse)) throw new CrewShareError(OFF);
    // The Lead's half failed or was forgotten and it is sent again: the crew has its half already.
    const again = store.handle.prepare(`SELECT p.id FROM crew_post p JOIN lead_message m ON m.id=${copyOf} LEFT JOIN lead_queue q ON q.message=m.id LEFT JOIN mate_turn t ON t.id=m.turn
      WHERE p.id=(SELECT id FROM crew_post WHERE board_id=? ORDER BY seq DESC LIMIT 1)
        AND p.author=? AND p.body=? AND p.created_at BETWEEN ? AND ? AND json_extract(p.claim_state,'$.out') IS NULL
        AND (q.status IN ('failed','uncertain','cancelled') OR q.status IS NULL AND t.state='failed')`)
      .get(message.board, JSON.stringify({ kind: "person", name: message.account }), message.text.trim(), new Date(now.getTime() - 60_000).toISOString(), now.toISOString());
    const mark = (post: unknown) => store.handle.prepare(`UPDATE crew_post SET claim_state=json_set(COALESCE(claim_state,'{}'),
      '$.leadMessage',?, '$.summaryAfter',(SELECT max(id) FROM action_ledger)) WHERE id=?`).run(message.id, Number(post));
    if (again) return void mark(again["id"]);
    const sent = new Crew(store).post(message.board, { kind: "person", name: message.account }, { kind: "question", body: message.text, files: [], replyTo: null, toLane: null }, `lead-message:${message.id}`, now, undefined, "all");
    if (!sent.ok) throw new CrewShareError(sent.reason === "secret" || sent.reason === "invalid" ? sent.message : OFF);
    mark(sent.post.id);
  });
}

/** The crew each of these messages also went to, for its line in the chat: only where the reader may see that project. */
export function sharedWith(store: Store, person: string, repos: readonly string[], thread: number, messages: readonly number[]): Map<number, { board: number; job: string }> {
  const account = messages.length ? store.accountOf(person) : null;
  if (!account || account.revokedAt !== null) return new Map();
  return new Map(store.handle.prepare(`SELECT ${copyOf} AS message,b.id,b.title,b.repo,t.ceiling_digest FROM lead_thread t CROSS JOIN crew_board b ON b.lead_thread_id=t.id CROSS JOIN crew_post p ON p.board_id=b.id AND ${BY_ITS_PERSON}
    WHERE t.id=? AND t.approver=? AND p.claim_state IS NOT NULL AND ${copyOf} BETWEEN ? AND ?`).all(thread, person, Math.min(...messages), Math.max(...messages))
    .filter(row => repos.includes(String(row["repo"])) && store.accountCanAccess(person, String(row["repo"])) && historyIncludesProject(String(row["ceiling_digest"]), account, String(row["repo"])))
    .map(row => [Number(row["message"]), { board: Number(row["id"]), job: publicChatText(String(row["title"]), 200) }]));
}

/** For the Lead: who else has the words it answers. */
export const EVERYONE_NOTE = (board: number) => `Toolroll also gave this message to every agent in crew chat ${board}, as information. You answer it. If one of them has to act on it, direct that agent yourself. Don't wait for what you ask or tell an agent: you get to sum up their answers later.\n`;
/** For an agent: a person's message to everyone asks for no reply of its own. */
export const EVERYONE_RULE = "A person's message to everyone is for the Lead to answer. Post only if you know something about it that nobody has said.";
