import { parkSecret } from "../../src/agent-thread/secret-request.js";
import { recordDirectChatTools, type Store } from "../../src/store.js";

export function requestPaymentsKey(store: Store, person: string, repo: string) {
  const row = store.handle.prepare(`SELECT t.id, h.id AS thread FROM direct_chat_turn t
    JOIN direct_chat_thread h ON h.id=t.thread_id WHERE h.owner=? AND h.repo=? AND h.provider='codex'
    AND t.status='running' ORDER BY t.created_at DESC LIMIT 1`).get(person, repo);
  if (!row) throw Error("Missing scripted export turn");
  const turn = { turnId: String(row["id"]), threadId: String(row["thread"]), person, repo, agent: "codex" };
  const now = new Date();
  recordDirectChatTools(store, turn, '{"tools":[]}', now);
  parkSecret(store, turn, { name: "PAYMENTS_KEY", label: "Payments key",
    why: "Check whether the payment service includes refunded orders in the export totals." }, now);
}
