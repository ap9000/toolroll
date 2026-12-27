import { randomBytes } from "node:crypto";
import { parkSecret } from "../../src/agent-thread/secret-request.js";
import { recordDirectChatTools, type Store } from "../../src/store.js";
import { fakeOp, idOf } from "../../test/fake-op.mjs";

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

/** Puts the stand-in for 1Password in the seeded Mac's own folder, answering testOnePasswordItem step by step. */
export function offerOnePassword() {
  const names = ["Harbor rewards", "Accounting", "Domain registrar", "Email delivery", "Payments provider", "Shipping labels"];
  const half = randomBytes(16).toString("hex");
  fakeOp(process.env["PATH"]!.split(":")[0]!, {
    value: half + "." + half.split("").reverse().join(""),
    items: names.map((title, at) => ({ id: idOf("item" + "abcdef"[at]), title, vault: { id: "v".repeat(26), name: at % 2 ? "Shared with contractors" : "Shop" } })),
    fields: ["Test key", "Live key"].map((label, at) => ({ id: "field" + at, label, type: "CONCEALED" })),
  }).mode("signed-out", "hang", "ready", "gone", "ready", "ready", "ready", "hang", "locked", "ready");
}
