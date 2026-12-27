import type { DirectChatHost, DirectChatProvider } from "./agent-thread/direct-host.js";
import { sharedActionPayload } from "./chat-actions.js";
import { livePairedDevices } from "./companion/store.js";
import { EngineError } from "./engine-service.js";
import { confirmLeadProposal, type DoorOptions, type DoorOutcome } from "./lead-doors.js";
import type { VerifiedApprover } from "./principal.js";
import type { Store } from "./store.js";

type Result = { ok: true; threadId: string; said: string } | { ok: false; status: number; said: string; door?: Extract<DoorOutcome, { ok: false }> };

/** Confirm and bind the dispatch together. Only the phone's same durable request may resume a dispatch.
 * No transaction spans clone preparation, credential lookup or launch. */
export async function dispatchDirectCard(store: Store, host: DirectChatHost | null, who: VerifiedApprover,
  id: number, now: Date, options: DoorOptions & { via: "web" | "phone" },
  requestId: string, localGeneration: number | null, check?: (phase?: "queued") => void): Promise<Result> {
  const via = options.via;
  const stale = { ok: false as const, status: 409, said: "This card is no longer available." };
  const proposal = store.getLeadProposal(id);
  const card = proposal?.kind === "action" ? sharedActionPayload(proposal.payload) : null;
  if (!card || (card.operation !== "direct_chat_start" && card.operation !== "direct_chat_reply")) return stale;
  const matches = (state: "confirming" | "confirmed" = "confirming") => {
    const row = store.getLeadProposal(id);
    return row?.state === state && row.resolvedBy === who.name && row.outcome?.["via"] === via
      && row.outcome["request"] === requestId && (via !== "phone" || row.outcome["deviceId"] === options.deviceId)
      && JSON.stringify(row.payload) === JSON.stringify(proposal?.payload);
  };
  const refused = store.transact(() => {
    check?.();
    if (via === "phone" && matches()) return null;
    const result = confirmLeadProposal(store, who, id, now, via === "phone" ? { ...options, directChatRequest: requestId } : options);
    if (!result.ok) return { ok: false as const, status: result.reason === "standing" ? 403 : result.reason === "not-yours" ? 404 : 409, said: result.said, door: result };
    if (via === "web") store.casLeadProposal(id, "confirmed", "confirming", who.name, { via, request: requestId }, now);
    return matches() ? null : stale;
  });
  if (refused) return refused;
  const req = card.request;
  const starting = card.operation === "direct_chat_start";
  let locked = false;
  const stillAllowed = (phase?: "queued") => {
    try { check?.(phase); }
    catch (error) {
      locked = error instanceof EngineError && error.code === "passkey_step_up_required";
      return false;
    }
    return matches() || (!starting && matches("confirmed"));
  };
  const common = { owner: who.name, requestId, prompt: String(req["prompt"]), stillAllowed };
  const unstarted = { ok: false as const, status: 500, error: "Direct Chat couldn't start. Try again." };
  const asked = !host ? { ok: false as const, status: 503, error: "Direct Chat host is not available on this server." }
    : starting ? host.createThread({ ...common, localGeneration, accountGeneration: who.generation, repo: card.repo,
      provider: String(req["provider"]) as DirectChatProvider, modelId: String(req["model"] ?? ""),
      ...(typeof req["effort"] === "string" ? { effort: req["effort"] } : {}) })
    : host.sendMessage({ ...common, threadId: String(req["chat"]), by: "lead", queueIfRunning: via === "phone" });
  // The web has no durable key to try again with, so its card settles on a throw. The phone's stays open for the same tap.
  const sent = via === "web" ? await Promise.resolve(asked).catch(() => unstarted) : await asked;
  // Record the host's answer even if the caller can no longer receive it. The phone checks access
  // again after saving its receipt. A lease lost before admission can retry the same tap.
  return store.transact(() => {
    if (!matches()) return stale;
    if (!sent.ok && locked) {
      reopenDirectCard(store, id);
      return stale;
    }
    if (!sent.ok) {
      const said = via === "web" ? sent.error : starting ? "The agent couldn't start this chat." : "The agent couldn't take this message.";
      store.casLeadProposal(id, "confirming", "refused", who.name, { ok: false, kind: "action", reason: "refused", said, via }, now);
      return { ok: false as const, status: sent.status, said };
    }
    const proposalBinding = { via, request: requestId, deviceId: options.deviceId };
    const threadId = "thread" in sent ? sent.thread.id : String(req["chat"]);
    const said = "thread" in sent ? `Started Direct Chat "${sent.thread.title}".` : "queued" in sent && sent.queued ? "Message queued." : "Sent follow-up message to Direct Chat.";
    store.casLeadProposal(id, "confirming", "confirmed", who.name, { ok: true, kind: "action", taskId: null, said, href: `/direct-chats/${threadId}`, ...proposalBinding }, now);
    return { ok: true as const, threadId, said };
  });
}

// The usual proposal CAS preserves the previous resolver and outcome when given null.
function reopenDirectCard(store: Store, id: number) {
  store.handle.prepare(`UPDATE lead_proposal SET state='pending', resolved_by=NULL, resolved_at=NULL, outcome_json=NULL
    WHERE id=? AND state='confirming'`).run(id);
}

/** A saved turn settles the card. Only a still-paired phone can resume an unfinished tap. */
export function settleInterruptedDirectCards(store: Store, now: Date): void {
  store.transact(() => {
    const rows = store.handle.prepare("SELECT id FROM lead_proposal WHERE state = 'confirming' AND kind = 'action'").all();
    for (const row of rows) {
      const id = Number(row["id"]);
      const proposal = store.getLeadProposal(id);
      const card = proposal?.kind === "action" ? sharedActionPayload(proposal.payload) : null;
      const request = proposal?.outcome?.["request"];
      const via = proposal?.outcome?.["via"];
      if (!proposal || !card || (via !== "web" && via !== "phone") || typeof request !== "string") continue;
      if (card.operation !== "direct_chat_start" && card.operation !== "direct_chat_reply") continue;
      const turn = store.handle.prepare(`SELECT t.thread_id AS thread, t.status, t.pid FROM direct_chat_turn t JOIN direct_chat_thread c ON c.id = t.thread_id
        WHERE t.request_id = ? AND c.owner = ?`).get(request, proposal.resolvedBy);
      if (turn?.["status"] === "failed" && turn["pid"] === null) {
        store.casLeadProposal(id, "confirming", "refused", proposal.resolvedBy, { ok: false, kind: "action", reason: "refused", said: "The agent couldn't start.", via }, now);
      } else if (turn) store.casLeadProposal(id, "confirming", "confirmed", proposal.resolvedBy, { ok: true, kind: "action", taskId: null,
        said: card.operation === "direct_chat_start" ? "Started Direct Chat." : "Sent follow-up message to Direct Chat.", href: `/direct-chats/${String(turn["thread"])}`, via, request }, now);
      else if (via === "web" || !livePairedDevices(store, { now }).some(d => d.deviceId === proposal.outcome?.["deviceId"] && d.accountName === proposal.resolvedBy))
        reopenDirectCard(store, id);
    }
  });
}
