/**
 * What `crew_post.claim_state` says about a post that stands in the chat itself: `leadMessage`, the message to everyone it
 * copies; `leadCard`, the Lead's card that shows it; `out`, once an agent, a workflow or the Lead was handed the copy.
 * Types only from the store, which calls this whenever it forgets a waiting message.
 */
import type { Store } from "../store.js";

type State = { leadMessage?: number; leadCard?: number; out?: 1 };
export const postState = (value: unknown): State => value === null || value === undefined ? {} : JSON.parse(String(value)) as State;
/** This post stands in the chat as a message to everyone, or as the Lead's card. */
export const standsInChat = (value: unknown) => { const { leadMessage, leadCard } = postState(value); return leadMessage !== undefined || leadCard !== undefined; };

/** Whoever these posts are given to has them from now on. In the transaction that reads or offers them, before anyone sees them.
 * False when one was taken back meanwhile: then nobody may see them. */
export function handedOut(store: Store, board: number, seqs: readonly number[]): boolean {
  const all = JSON.stringify(seqs);
  if (Number(store.handle.prepare("SELECT count(*) AS n FROM crew_post WHERE board_id=? AND seq IN (SELECT value FROM json_each(?))").get(board, all)!["n"]) !== new Set(seqs).size) return false;
  if (seqs.length) store.handle.prepare(`UPDATE crew_post SET claim_state=json_set(claim_state,'$.out',1) WHERE board_id=? AND seq IN (SELECT value FROM json_each(?))
    AND json_extract(claim_state,'$.leadMessage') IS NOT NULL AND json_extract(claim_state,'$.out') IS NULL`).run(board, all);
  return true;
}

export const copyOf = "json_extract(p.claim_state,'$.leadMessage')";
/** This post stands in the chat itself: as the message it copies, or as the Lead's card. `p` is crew_post. When only the
 * Lead's half of a message was forgotten, the crew's half shows as the person's post. */
export const SHOWN_AS_MESSAGE = `(json_extract(p.claim_state,'$.leadCard') IS NOT NULL OR ${copyOf} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM lead_message m WHERE m.id=${copyOf} AND m.text=''))`;

/** Only the chat's own person writes to everyone, so their posts (crew_rate) are all there is to look through. */
export const BY_ITS_PERSON = "p.author=json_object('kind','person','name',t.approver)";
const copy = (store: Store, message: number) => store.handle.prepare(`SELECT p.id,p.claim_state FROM lead_message m CROSS JOIN lead_thread t ON t.id=m.thread CROSS JOIN crew_board b ON b.lead_thread_id=t.id
  CROSS JOIN crew_post p ON p.board_id=b.id AND ${BY_ITS_PERSON} WHERE m.id=? AND json_extract(p.claim_state,'$.leadMessage')=m.id`).get(message);
/** This message also went to a crew. */
export const wentToCrew = (store: Store, message: number) => copy(store, message) !== undefined;

/** Takes the crew's copy of a message back. False when somebody may have it already: then it stays. */
export function takeFromCrew(store: Store, message: number): boolean {
  return store.transact(() => {
    const post = copy(store, message);
    if (!post) return true;
    if (postState(post["claim_state"]).out) return false;
    store.handle.prepare("DELETE FROM crew_post WHERE id=?").run(post["id"]!);
    return true;
  });
}
