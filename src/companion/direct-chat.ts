import { currentActor, withActor } from "../actor.js";
import { directChatProviderLabel, isDirectChatProvider, type DirectChatHost, type DirectChatThreadRow } from "../agent-thread/direct-host.js";
import { currentDirectCard, sharedActionPayload } from "../chat-actions.js";
import { publicChatBody, publicChatText } from "../chat-display.js";
import { dispatchDirectCard } from "../direct-chat-card.js";
import { ActLimits, deviceActors, deviceReceipts, idempotencyKeyOf, onlyKeys, refuse, sha256, stringOf, type DeviceRuntime } from "../engine-service.js";
import { liveInstallOwner } from "../owner-mode.js";
import { projectName } from "../project.js";
import { activeRemote } from "../remote-run.js";
import { parseReviewDiff } from "../result-projection.js";
import { countsWritesOf, dataVersionThisTurn, writesSoFar } from "../sqlite-telemetry.js";
import type { LeadProposal } from "../store.js";
import type { PairedDevicePrincipal as Phone } from "./daemon.js";
import { renewPasskeyLease, verifyPasskeyLease } from "./passkey-gate.js";
import { settleDeviceIdempotency } from "./store.js";
import { noSecrets, WORK_LIMITS } from "./work.js";

export const DIRECT_ROUTES = new Set(["chat.direct.list", "chat.direct.read", "chat.direct.diff", "chat.direct.start", "chat.direct.send", "chat.direct.stop"]);
export type CompanionDirectChat = ReturnType<typeof createCompanionDirectChat>;
const unavailable = (): never => refuse("not_found", "This chat is unavailable.");
const budget = 500 * 1024;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const hex = /^[0-9a-f]{32}$/;
const clip = (text: string, limit: number) => text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
export const phoneChatText = (text: string, limit: number) => clip(publicChatBody(text)
  .replace(/\bpid\s*[:=#]?\s*\d+\b/gi, "[private]")
  .replace(/\bsession(?:[_ -]?id)?\s*[:=#]\s*[\w-]+|\bsession[_ -]?id\s+[\w-]+|\bsession\s+(?:sess[-_]|thr[-_]|(?=[\w-]*\d))[\w-]+/gi, "[private]")
  .replace(/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi, "[private]"), limit);
const summary = (t: DirectChatThreadRow) => ({
  id: t.id, title: phoneChatText(t.title, 160), agent: directChatProviderLabel(t.provider), project: phoneChatText(t.project, 160),
  changed: t.diffCache.changedFiles.length, readOnly: t.isLegacy,
});
const HIDDEN = "[sensitive text hidden]";
// A private key spans lines and only its first one is recognizable, so a file holding one shows none of its text. A
// change inside a key may not include that first line: long runs of key characters are hidden too.
const holdsPrivateKey = (text: string) => /-----(?:BEGIN|END) [A-Z ]*PRIVATE KEY-----|PuTTY-User-Key-File-\d+:|^Private-Lines:/m.test(text);
const keyBody = (line: string) => /^\s*["']?[A-Za-z0-9+/]{60,}={0,2}(?:\\n)?["',]*\s*$/.test(line);
// Host failures can contain paths and process details. Only send a known explanation.
function holdReason(held: string) {
  if (held.startsWith("You stopped")) return "You stopped the agent before this message went out.";
  if (held.startsWith("Toolroll restarted")) return "Toolroll restarted before this message went out.";
  if (held.startsWith("Your queued agent switch")) return "The agent couldn't switch models.";
  if (held.includes("Your access changed")) return "Your access changed before this message went out.";
  if (held.startsWith("The agent hit an error")) return "The agent stopped with an error.";
  return "The agent couldn't take this message.";
}
type DirectCard = { receipt?: string; message?: string; agent?: string; queued?: boolean; held?: boolean; label: string; lines: string[]; reply: boolean; stamp?: string; threadId?: string; problem?: string };
type Runtime = DeviceRuntime & { clock: () => Date };

function directAccess(runtime: Runtime) {
  const { store, clock } = runtime;
  const gate = deviceActors(runtime, { sameWorkspace: true });
  function admit(p: Phone) {
    if (p.kind !== "paired-device" || p.requestFromThisComputer !== false || currentActor()?.lead || currentActor()?.grok || activeRemote() !== null)
      refuse("not_allowed", "Use your paired iPhone.");
    return standing(p);
  }
  // The phone's own right to these chats, whoever's work happens to be running.
  function standing(p: Phone) {
    gate.admit(p);
    const who = gate.approver(p, "An approver account is required.");
    // Fast mode also requires this live solo owner, even when explicitly selected (owner-mode.ts).
    const owner = liveInstallOwner(store, clock());
    if (store.isDemo() || !owner.ok || owner.owner !== who.name || !store.isInstanceOperator(who.name))
      refuse("not_allowed", "Direct Chat is available only to the owner of a solo workspace.");
    return who;
  }
  const canSee = (p: Phone, repo: string) => gate.canSee(p, repo) && gate.as(p, () => runtime.managedRepos().includes(repo));
  const visibleRepos = (p: Phone) => new Set(gate.as(p, () => runtime.managedRepos()).filter(repo => gate.canSee(p, repo)));
  return { admit, standing, canSee, visibleRepos };
}

// No content crosses workspace.events. A change wakes the visible reader, which proves access again.
export function directThreadRoom(runtime: Runtime, p: Phone) {
  const { admit, standing, visibleRepos } = directAccess(runtime);
  // A change is published from inside whatever made it, often Lead's own turn: the phone is re-proved as itself, never
  // as that actor, or it would lose its updates each time Lead works.
  const valid = () => withActor(null, () => { try { standing(p); return true; } catch { return false; } });
  try { admit(p); } catch { return null; }
  return { key: JSON.stringify(["threads", p.deviceId]), valid, fingerprint: () => withActor(null, () => {
    if (!valid()) return null;
    const repos = visibleRepos(p);
    const rows = runtime.store.handle.prepare(`SELECT th.repo, th.id, th.updated_at, t.status, t.byte_offset, t.stop_requested_at,
        c.settled_at FROM direct_chat_thread th LEFT JOIN direct_chat_turn t ON t.id =
        (SELECT id FROM direct_chat_turn WHERE thread_id=th.id ORDER BY seq DESC LIMIT 1)
        LEFT JOIN direct_chat_custody c ON c.turn_id=t.id WHERE th.owner=? AND th.archived_at IS NULL ORDER BY th.id`).all(p.accountName);
    return sha256(JSON.stringify(rows.filter(row => repos.has(String(row["repo"])))));
  }) };
}

function failure(status: unknown, error: string) {
  if (status === "interrupted") return "The connection to the agent was interrupted.";
  if (status === "stopped") return /spending allowance/i.test(error) ? "The agent reached its spending limit." : null;
  if (status !== "failed") return null;
  if (/budget|limit/i.test(error)) return "The agent reached its limit.";
  if (/login|sign.?in|auth/i.test(error)) return "The agent needs you to sign in again.";
  if (/could not launch/i.test(error)) return "The agent couldn't start.";
  return "The agent stopped before it could finish.";
}

export function createCompanionDirectChat({ runtime, host, onMutated }: { runtime: Runtime; host: DirectChatHost; onMutated: () => void }) {
  const { store, clock } = runtime;
  const { admit, canSee, visibleRepos } = directAccess(runtime);
  const limits = new ActLimits(WORK_LIMITS);
  const inFlight = new Map<string, Promise<Record<string, unknown>>>();
  const receipts = deviceReceipts(store, clock, admit, {
    conflict: "That request was already used.", unknown: "Try this message again.", full: "This iPhone has reached its saved request limit.",
  }, onMutated);
  const visible = (p: Phone, t: DirectChatThreadRow) => t.owner === p.accountName && hex.test(t.id) && canSee(p, t.repo);
  function thread(p: Phone, id: string) {
    const t = host.getThreadRecord(p.accountName, id);
    return t && visible(p, t) ? t : unavailable();
  }
  function take(p: Phone) {
    if (limits.take(p.deviceId, p.accountName, clock().getTime()) !== "ok") refuse("rate_limited", "Wait a moment, then try again.");
  }
  function unlocked(p: Phone, repo: string) {
    if (!verifyPasskeyLease(store, { accountName: p.accountName, repo, proof: { kind: "lease", deviceId: p.deviceId }, now: clock() }).ok)
      refuse("passkey_step_up_required", "Unlock approvals with your passkey, then try again.");
  }
  function receipt(turn: Record<string, unknown>) {
    switch (turn["status"]) {
      case "completed": return "used";
      case "failed": case "interrupted": return "failed";
      case "stopped": return "stopped";
      case "running": return host.progressOf(String(turn["id"])) || turn["has_reply"] ? "received" : "sent";
      default: return undefined;
    }
  }

  function live(last: Record<string, unknown> | undefined, held?: string | null) {
    const progress = last ? host.progressOf(String(last["id"])) : undefined;
    const running = last?.["status"] === "running";
    return {
      state: held ? "held" : last?.["stop_requested_at"] && last["status"] === "running" ? "stopping" : last?.["status"] ?? "empty",
      startedAt: last?.["created_at"], signalAt: (running ? null : last?.["finished_at"]) ?? progress?.at ?? null,
      activity: progress?.activity, steps: running ? progress?.plan.map(step => ({ state: step.state })) : undefined,
      problem: held ? holdReason(held) : failure(last?.["status"], String(last?.["error"] ?? "")),
    };
  }

  function list(p: Phone) {
    const repos = visibleRepos(p);
    const threads = host.listThreads(p.accountName).filter(t => t.owner === p.accountName && hex.test(t.id) && repos.has(t.repo));
    const rows = store.handle.prepare(`SELECT id, thread_id, status, created_at, finished_at, stop_requested_at, substr(error_text,1,500) AS error
      FROM direct_chat_turn WHERE id IN (SELECT (SELECT id FROM direct_chat_turn WHERE thread_id=j.value ORDER BY seq DESC LIMIT 1)
        FROM json_each(?) j)`).all(JSON.stringify(threads.map(t => t.id)));
    const latest = new Map(rows.map(row => [row["thread_id"], row]));
    return threads.map(t => ({ ...summary(t), live: live(latest.get(t.id), host.queuedFollowUpShown(t.id, t.running)?.held) }));
  }

  function replyStatus(id: string, request: string) {
    const queue = host.queuedFollowUpShown(id);
    if (!queue || !(queue.requestIds ?? [queue.requestId]).includes(request)) return {};
    return queue.held ? { held: true, problem: holdReason(queue.held) } : { queued: true };
  }
  function card(p: Phone, row: LeadProposal): DirectCard | null {
    const a = row.kind === "action" ? sharedActionPayload(row.payload) : null;
    if (!a || (a.operation !== "direct_chat_start" && a.operation !== "direct_chat_reply")) return null;
    const reply = a.operation === "direct_chat_reply";
    const hidden = { label: "Direct Chat", lines: [], reply, problem: "This chat card is unavailable." };
    try {
      const who = admit(p);
      if (!canSee(p, a.repo) || store.getLeadThread(row.thread)?.approver !== who.name) return hidden;
      const target = reply ? thread(p, String(a.request["chat"])) : null;
      if (target && target.repo !== a.repo) return hidden;
      const agent = target?.provider ?? a.request["provider"];
      if (!isDirectChatProvider(agent)) return hidden;
      const name = directChatProviderLabel(agent);
      const prompt = String(a.request["prompt"]);
      const model = target?.modelId ?? String(a.request["model"]);
      const effort = target?.effort ?? a.request["effort"];
      const label = reply ? `Send to “${phoneChatText(target!.title, 100)}”` : `Start a chat with ${name}`;
      const detail = [projectName(a.repo), reply ? name : "", model, effort].filter(Boolean).join(" · ");
      const href = String(row.outcome?.["href"] ?? "");
      const id = /^\/direct-chats\/([a-f0-9]{32})$/.exec(href)?.[1];
      if (row.state === "confirmed" && id && thread(p, id).repo === a.repo) {
        if (!reply) return { label, lines: [], reply, threadId: id };
        if (target?.id !== id) return hidden;
        const request = String(row.outcome?.["request"]);
        const queued = replyStatus(id, request);
        const turn = store.handle.prepare(`SELECT id, status, length(assistant_text)>0 AS has_reply,
          (SELECT switched_from_provider FROM direct_chat_turn n WHERE n.thread_id=t.thread_id AND n.seq>t.seq
            AND switched_from_provider IS NOT NULL ORDER BY seq LIMIT 1) AS provider
          FROM direct_chat_turn t WHERE thread_id=? AND (request_id=? OR id=?) ORDER BY seq DESC LIMIT 1`)
          .get(id, request, host.carriedTurn(id, request) ?? "");
        const provider = turn?.["provider"] ?? host.switchedFrom(id);
        const state = queued.held ? "held" : queued.queued ? "sent" : turn ? receipt(turn) : undefined;
        return { label, lines: [], reply, threadId: id, ...queued, message: phoneChatText(prompt, 4000),
          agent: isDirectChatProvider(provider) ? directChatProviderLabel(provider) : name, ...(state ? { receipt: state } : {}) };
      }
      noSecrets(prompt, detail);
      if (prompt.length > 4000 || detail.length > 500 || !prompt.trim() || [prompt, detail].some(text =>
        phoneChatText(text, 4000) !== text || publicChatText(text, 4200) !== text.replace(/\s+/g, " ").trim())) return hidden;
      const lines = [prompt, detail, ...(reply ? [] : ["Runs commands without asking in an isolated copy."])];
      if (bytes(lines) > 22000) return hidden;
      if (row.state === "pending" || row.state === "confirming") {
        if (!currentDirectCard(store, who, row.id, row.state, clock())) return hidden;
        if (row.state === "confirming" && (row.outcome?.["via"] !== "phone" || row.outcome["deviceId"] !== p.deviceId))
          return { label, lines, reply };
        return { label, lines, reply, stamp: sha256(JSON.stringify(a)) };
      }
      return { label, lines, reply, ...(row.state === "refused" ? { problem: reply ? "The message wasn't sent." : "The chat didn't start." } : {}) };
    } catch { return hidden; }
  }

  // A proposal can settle after its turn is saved. Reuse only the last version, and only
  // when both the in-memory inputs and the database are unchanged. Never cache chat text.
  let previous: { key: string; tag: string } | undefined;
  function read(t: DirectChatThreadRow, version: string | null) {
    const last = store.handle.prepare(`SELECT id, status, byte_offset, created_at, stop_requested_at, finished_at,
      substr(error_text,1,500) AS error FROM direct_chat_turn WHERE thread_id = ? ORDER BY seq DESC LIMIT 1`).get(t.id);
    const queued = host.queuedFollowUpShown(t.id);
    const now = live(last, queued?.held);
    // The list needs only each step's state. Titles are the agent's own words: one plain line, without paths.
    const plan = now.steps && host.progressOf(String(last!["id"]))?.plan;
    const head = { ...summary(t), live: { ...now, steps: plan ? plan.map(step => ({ state: step.state,
      title: publicChatText(phoneChatText(step.title, 1000).replace(/~[\w.-]*[\\/]\S*/g, "[path]"), 120) })) : now.steps } };
    const carried = new Map<string, string[]>();
    for (const [request, turn] of host.carriedRequests(t.id)) {
      const requests = carried.get(turn) ?? [];
      requests.push(request);
      carried.set(turn, requests);
    }
    const running = host.isTurnRunning(t.id) || (queued !== null && !queued.held);
    const inputs = [head, t.updatedAt, last, running, queued, [...carried], host.switchedFrom(t.id)];
    const db = store.handle;
    const revision = countsWritesOf(db) ? dataVersionThisTurn(db, true) : null;
    const key = revision === null ? null : sha256(JSON.stringify([t.owner, inputs, revision, writesSoFar()]));
    if (previous?.key === key && previous.tag === version) return { unchanged: true };
    const origins = new Map<string, string>();
    const prompts = new Map<string, string>();
    for (const row of store.handle.prepare(`SELECT json_extract(outcome_json, '$.request') AS request, json_extract(payload_json, '$.operation') AS operation,
        json_extract(payload_json, '$.request.prompt') AS prompt
        FROM lead_proposal WHERE state='confirmed' AND kind='action' AND resolved_by=? AND json_extract(outcome_json, '$.href')=?`)
        .all(t.owner, "/direct-chats/" + t.id)) {
      const request = String(row["request"]);
      const origin = row["operation"] === "direct_chat_start" ? "From Lead" : "You, through Lead";
      origins.set(request, origin);
      prompts.set(request, String(row["prompt"] ?? "").trim());
    }
    function originFor(requests: string[]) {
      const sources = new Set(requests.map(request => origins.get(request) ?? "You"));
      return sources.size > 1 ? "You, directly and through Lead" : sources.values().next().value ?? "You";
    }
    const tag = sha256(JSON.stringify([inputs, [...origins], [...prompts]]));
    if (key !== null) previous = { key, tag };
    if (tag === version) return { unchanged: true };
    const result = { chat: head, version: tag, running, stopping: running && !!last?.["stop_requested_at"],
      activity: running ? head.live.activity ?? null : null,
      waitingOrigin: queued ? originFor(queued.requestIds ?? [queued.requestId]) : null,
      waiting: queued ? phoneChatText(queued.prompt, 16000) : null, held: !!queued?.held,
      holdReason: queued?.held ? holdReason(queued.held) : null, earlier: false };
    const rows = store.handle.prepare(`SELECT id, request_id, switched_from_provider, seq, status, substr(user_prompt,1,16001) AS prompt, substr(assistant_text,1,40001) AS reply,
      substr(error_text,1,500) AS error FROM direct_chat_turn WHERE thread_id=? ORDER BY seq DESC LIMIT 41`).all(t.id);
    const turns = [];
    let size = bytes(result);
    let provider = host.switchedFrom(t.id) ?? t.provider;
    for (const r of rows) {
      const prompt = String(r["prompt"]), reply = String(r["reply"]);
      const error = String(r["error"] ?? "");
      const problem = failure(r["status"], error);
      const agent = directChatProviderLabel(provider);
      if (isDirectChatProvider(r["switched_from_provider"])) provider = r["switched_from_provider"];
      // Automatic dispatch gives the batch its own synthetic request id. A held batch can also
      // be sent with a new message, so only omit that id when the recorded parts explain the text.
      const request = String(r["request_id"]);
      const parts = carried.get(String(r["id"])) ?? [];
      const onlyLead = parts.length > 0 && parts.every(id => prompts.has(id)) && parts.map(id => prompts.get(id)).join("\n\n") === prompt;
      const origin = originFor(onlyLead ? parts : [request, ...parts]);
      const shownPrompt = phoneChatText(prompt, 16000);
      const turn = { id: Number(r["seq"]), agent, origin, receipt: t.isLegacy ? undefined : receipt({ ...r, has_reply: !!reply }), prompt: shownPrompt, reply: phoneChatText(reply, 40000), problem,
        retryable: !!problem && r["status"] !== "stopped" && shownPrompt === prompt,
        status: String(r["status"]).slice(0, 16), truncated: prompt.length > 16000 || reply.length > 40000 };
      size += bytes(turn) + 1;
      if (size > budget || turns.length === 40) { result.earlier = true; break; }
      turns.push(turn);
    }
    return { ...result, turns: turns.reverse() };
  }

  function diff(t: DirectChatThreadRow) {
    const patch = t.diffCache.diffText;
    const parsed = parseReviewDiff(patch.slice(0, 40000));
    const files: Array<{ file: number; path: string; meta: string[]; hunks: ReturnType<typeof parseReviewDiff>["files"][number]["hunks"] }> = [];
    let truncated = parsed.linesTruncated || patch.length >= 40000 || parsed.files.length < t.diffCache.changedFiles.length;
    let size = 0;
    // The cut can land inside a token, which its own pattern then misses: the last, partial line isn't shown.
    if (patch.length >= 40000) parsed.files.at(-1)?.hunks.at(-1)?.lines.pop();
    for (const f of parsed.files) {
      const hidden = holdsPrivateKey(f.hunks.flatMap(h => [h.header, ...h.lines.map(line => line.text)]).join("\n"));
      const file = { file: files.length, path: phoneChatText(f.path, 300), meta: [], hunks: f.hunks.map(h => ({
        header: hidden ? HIDDEN : phoneChatText(h.header, 300), lines: h.lines.map(line => {
          if (line.text.length > 2000) truncated = true;
          return { ...line, text: hidden || keyBody(line.text) ? HIDDEN : phoneChatText(line.text, 2000) };
        }),
      })) };
      size += bytes(file) + 1;
      if (size > budget || files.length >= 100) { truncated = true; break; }
      files.push(file);
    }
    return { files, truncated };
  }

  async function call(p: Phone, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const who = admit(p);
    if (!DIRECT_ROUTES.has(method)) return unavailable();
    if (method === "chat.direct.list") {
      onlyKeys(params, []);
      return { chats: list(p) };
    }
    const start = method === "chat.direct.start", send = method === "chat.direct.send";
    const id = start ? "" : stringOf(params, "threadId", true)!;
    const target = start ? null : thread(p, id);
    if (target && !send) {
      onlyKeys(params, method === "chat.direct.read" ? ["threadId", "version"] : ["threadId"]);
      if (method === "chat.direct.read") return read(target, stringOf(params, "version", false));
      if (method === "chat.direct.diff") return diff(target);
      const stopped = host.stopThread(who.name, id);
      if (!stopped.ok) refuse("refused", "Couldn't stop this reply. Try again.");
      return { threadId: id };
    }
    onlyKeys(params, start ? ["card", "stamp", "idempotencyKey"] : ["threadId", "message", "idempotencyKey"]);
    const key = idempotencyKeyOf(params);
    const requestId = sha256(JSON.stringify([p.deviceId, key])).slice(0, 32);
    const cardId = params["card"];
    if (start && (typeof cardId !== "number" || !Number.isSafeInteger(cardId))) return unavailable();
    const row = start ? store.getLeadProposal(Number(cardId)) : null;
    const action = row?.kind === "action" ? sharedActionPayload(row.payload) : null;
    const repo = target?.repo ?? action?.repo ?? unavailable();
    const message = send ? stringOf(params, "message", true)!.trim() : "";
    if (send && (!message || message.length > 16000)) refuse("invalid_params", "Write a message of up to 16,000 characters.");
    noSecrets(message);
    const stamp = start ? stringOf(params, "stamp", true) : null;
    const hash = sha256(JSON.stringify([method, id, message, cardId, stamp]));
    function check(phase?: "queued") {
      admit(p);
      if (!canSee(p, repo) || (target && thread(p, id).repo !== repo)) unavailable();
      if (row) {
        const saved = store.getLeadProposal(row.id);
        if (action?.operation === "direct_chat_reply" && thread(p, String(action.request["chat"])).repo !== repo) unavailable();
        if (!saved || store.getLeadThread(saved.thread)?.approver !== who.name || !action || sha256(JSON.stringify(action)) !== stamp
          || JSON.stringify(saved.payload) !== JSON.stringify(row.payload)) return unavailable();
        if (saved.state === "confirming" && !currentDirectCard(store, who, row.id, "confirming", clock())) unavailable();
      }
      if (phase !== "queued") unlocked(p, repo);
    }
    check();
    const prior = receipts.replay(p, key, method, hash);
    if (prior?.["threadId"]) return { threadId: thread(p, String(prior["threadId"])).id, replayed: true };
    if (prior?.["refused"]) refuse("refused", "The agent couldn't take this message.");
    const active = inFlight.get(requestId);
    if (active) { const answer = await active; check(); return answer; }
    const dispatch = async () => {
      if (row?.state === "confirmed" && row.outcome?.["via"] === "phone" && row.outcome["request"] === requestId && prior) {
        const threadId = card(p, row)?.threadId ?? unavailable();
        return { threadId };
      }
      if (start && (!row || !action || card(p, row)?.stamp !== stamp || (row.state === "confirming" && row.outcome?.["request"] !== requestId))) return unavailable();
      take(p);
      // The durable receipt binds this key to one dispatch before any async work. A crash
      // replays that intent with the identical host request id, including a queued send.
      if (!prior) receipts.claim(p, key, method, hash, () => { check(); return { pending: true }; });
      check();
      const result = row && action
        ? await dispatchDirectCard(store, host, who, row.id, clock(), { authority: "full", via: "phone", deviceId: p.deviceId }, requestId, null, check)
        : await host.sendMessage({ owner: who.name, threadId: id, requestId, prompt: message, queueIfRunning: true,
          stillAllowed: phase => { try { check(phase); return true; } catch { return false; } } });
      // A temporary block at the confirmation door leaves the same card and key usable.
      if (!result.ok && row && store.getLeadProposal(row.id)?.state === "pending") {
        check();
        refuse("refused", "This card is still waiting. Refresh the conversation and try again.");
      }
      if (!result.ok && send) check();
      const value = result.ok ? { threadId: "threadId" in result ? result.threadId : id } : { refused: true };
      // Save the host's result before refusing a phone that lost access during launch.
      // Removing a pairing deletes its receipts, and this update never recreates them.
      settleDeviceIdempotency(store.handle, p.deviceId, key, "completed", JSON.stringify({ kind: "ok", value }), clock());
      onMutated();
      check();
      if (!result.ok) refuse("refused", start ? "The chat card couldn't be used. Refresh the conversation." : "The agent couldn't take this message.");
      renewPasskeyLease(store, { deviceId: p.deviceId, accountName: who.name, now: clock() });
      return value;
    };
    const work = dispatch();
    inFlight.set(requestId, work);
    try { const answer = await work; check(); return answer; } finally { inFlight.delete(requestId); }
  }
  return { call, card, replyStatus };
}
