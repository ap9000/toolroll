/**
 * What goes with a message or a thread when the store removes it (unified/chat-v2.md §2: "chat-take-back.ts and
 * retention.ts cascade on MessageKey"). The v226 tables name messages by key text, not by foreign key, so the two
 * removers call here inside their own transaction, right after the delete they already make.
 *
 * A removed message takes its decision anchors and app references with it; an aside that replied to it keeps its
 * words and loses the reply; a pin that sat under it stays (it is the lead's living status, not the message's) and
 * is placed by its own time; a read mark keeps its position (thread_read.last_read_at), so nothing becomes unread.
 */
import type { Database } from "../store.js";

/** The side rows of these messages, by key (`lm:<id>`, `dct:<id>:u`, …). Returns how many rows went. */
export function cascadeRemovedMessages(db: Database, keys: readonly string[]): number {
  let gone = 0;
  for (let at = 0; at < keys.length; at += 200) {
    const slice = keys.slice(at, at + 200), marks = slice.map(() => "?").join(",");
    gone += Number(db.prepare(`DELETE FROM decision_anchor WHERE under_message_key IN (${marks})`).run(...slice).changes);
    gone += Number(db.prepare(`DELETE FROM chat_external_ref WHERE message_key IN (${marks})`).run(...slice).changes);
    db.prepare(`UPDATE thread_aside SET reply_to_key = NULL WHERE reply_to_key IN (${marks})`).run(...slice);
    db.prepare(`UPDATE thread_pin SET message_key = NULL WHERE message_key IN (${marks})`).run(...slice);
  }
  return gone;
}

/** The keys of lead messages: `lm:<id>` each. */
export const leadMessageKeys = (ids: readonly number[]): string[] => ids.map(id => `lm:${id}`);

/** Every side row of a thread that is gone (`lead:<id>`, `team:<id>`, `direct:<id>`), its asides' files through their cascade. */
export function cascadeRemovedThread(db: Database, threadKey: string): number {
  let gone = 0;
  for (const table of ["thread_aside", "thread_pin", "decision_anchor", "chat_external_ref", "thread_read", "thread_notify"]) {
    gone += Number(db.prepare(`DELETE FROM ${table} WHERE thread_key = ?`).run(threadKey).changes);
  }
  return gone;
}
