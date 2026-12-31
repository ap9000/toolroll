import { decodeMove, fromMovingDevice, heldReceipt, macReplyId, movedBy, moveReceipt, moveRequest, MoveError } from "../agent-thread/chat-move.js";
import { authorizePhoneChange, phoneAct, PhoneProofRequired, protectedProject } from "./phone-policy.js";
import { openedSince } from "../thread-alerts.js";
import { directOpening } from "../thread-opening.js";
import { answerSecret, localItemFor, secretChoices, secretFallback, secretView } from "../agent-thread/secret-answer.js";
import { turboProject, changeTurbo, decideStep, guardrails, stepHistory } from "../turbo.js";
import { randomBytes } from "node:crypto";
import { currentActor, withActor } from "../actor.js";
import { directChatProviderLabel, isDirectChatProvider, type DirectChatHost, type DirectChatThreadRow } from "../agent-thread/direct-host.js";
import { boundedPatch, DIFF_CUT } from "../agent-thread/turn-patch.js";
import { CLAUDE_INTERRUPTED, INTERRUPTED_QUEUE } from "../agent-thread/claude-recovery.js";
import { canvasProjectId } from "../canvas-reads.js";
import { currentDirectCard, sharedActionPayload } from "../chat-actions.js";
import { publicChatBody, publicChatText } from "../chat-display.js";
import type { SessionViewState } from "../contracts/session-view.js";
import { dispatchDirectCard } from "../direct-chat-card.js";
import { EngineError, ActLimits, deviceActors, deviceReceipts, idempotencyKeyOf, onlyKeys, refuse, sha256, stringOf, type DeviceRuntime } from "../engine-service.js";
import { liveInstallOwner } from "../owner-mode.js";
import { projectName } from "../project.js";
import { activeRemote } from "../remote-run.js";
import { parseReviewDiff } from "../result-projection.js";
import { countsWritesOf, dataVersionThisTurn, writesSoFar } from "../sqlite-telemetry.js";
import type { LeadProposal } from "../store.js";
import type { DirectChatQueue } from "../contracts/engine-api.js";
import { canvasIdKey } from "./canvas.js";
import type { PairedDevicePrincipal as Phone } from "./daemon.js";
import { activePasskeyLease, verifyBoundPhoneAction, sessionRequested, provePhoneSecret, renewPasskeyLease } from "./passkey-gate.js";
import { listActiveAccountPasskeys, movedFrom, savePasskeyChallenge, settleDeviceIdempotency } from "./store.js";
import { digest, TerminalRefusal, type TerminalAccess } from "./terminal-access.js";
import { buildActionChallenge, PASSKEY_RP_ID, type WebAuthnAssertionPayload } from "./webauthn.js";
import { TOO_MANY_ITEMS } from "../agent-thread/onepassword.js";
import { plainLines, secretCommand } from "../secret-shapes.js";
import { FILING_LIMITS, noSecrets, WORK_LIMITS } from "./work.js";

export const SECRET_FEATURE = "chat.direct.secret.v1";
/** `/secret`, and asking about a key in a message (`askSecrets`). */
export const SECRET_ENTRY_FEATURE = "chat.direct.secret.entry.v1";
const NOT_ITS_PROJECT = "This Mac isn’t authorized for this project. Check the pairing and project rules.";
const TERMINAL_NOT_STARTED = "You can watch this terminal once it starts.";
/** Looking through 1Password changes nothing, so it leaves the write limits to the answer. */
const LOOK_LIMITS = { device: { perMinute: 30, perHour: 300 }, account: { perMinute: 60, perHour: 600 } } as const;
/** `secretRef`, and choosing it with `chat.direct.secret.choices`. */
export const SECRET_ONEPASSWORD_FEATURE = "chat.direct.secret.onepassword.v1";
/** What waits in a chat, each message on its own, and changing it. */
export const QUEUE_FEATURE = "chat.direct.queue.v1";
export const MAC_MOVE_ROUTES: ReadonlySet<string> = new Set([
  "chat.direct.move.target", "chat.direct.move.check", "chat.direct.move.receive", "chat.direct.move.read", "chat.direct.move.reply",
]);
export const DIRECT_ROUTES = new Set([
  ...MAC_MOVE_ROUTES, "chat.direct.move.preview", "chat.direct.move.seal",
  "chat.direct.list",
  "chat.direct.read",
  "chat.direct.diff",
  "chat.direct.start",
  "chat.direct.send",
  "chat.direct.queue",
  "chat.direct.secret", "chat.direct.secret.choices",
  "chat.direct.steps", "chat.direct.step", "chat.direct.turbo",
  "chat.direct.stop",
  "chat.direct.terminal.challenge",
  "chat.direct.terminal.commit",
  "chat.direct.terminal.close",
]);
export type CompanionDirectChat = ReturnType<typeof createCompanionDirectChat>;
export type CompanionDirectChatSessionViews = {
  describe(owner: string, threadId: string): SessionViewState | null;
  openTerminal(input: {
    owner: { name: string; generation: number; localGeneration: null };
    threadId: string;
    admit: () => string | null;
    waitForTurn?: boolean;
  }): Promise<
    | { ok: true; terminalId: string; threadId: string; alreadyOpen: boolean; state: SessionViewState }
    | { ok: false; status: number; error: string; waiting?: boolean; state?: SessionViewState }
  >;
  closeTerminal(owner: string, threadId: string): Promise<{ ok: true; closed: boolean } | { ok: false; status: number; error: string }>;
};
const unavailable = (): never => refuse("not_found", "This chat is unavailable.");
const budget = 500 * 1024;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const hex = /^[0-9a-f]{32}$/;
const clip = (text: string, limit: number) => text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
export const scrubPhoneText = (text: string) => publicChatBody(text)
  .replace(/\bpid\s*[:=#]?\s*\d+\b/gi, "[private]")
  .replace(/\bsession(?:[_ -]?id)?\s*[:=#]\s*[\w-]+|\bsession[_ -]?id\s+[\w-]+|\bsession\s+(?:sess[-_]|thr[-_]|(?=[\w-]*\d))[\w-]+/gi, "[private]")
  .replace(/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi, "[private]");
export const phoneChatText = (text: string, limit: number) => clip(scrubPhoneText(text), limit);
const summary = (t: DirectChatThreadRow) => ({
  id: t.id, title: phoneChatText(t.title, 160), agent: directChatProviderLabel(t.provider), project: phoneChatText(t.project, 160),
  changed: t.diffCache.changedFiles.length, readOnly: t.isLegacy,
});
// Remove the diff sign before checking a line beginning with a path.
function phonePatch(patch: string) {
  let truncated = false;
  const lines = patch.split("\n").map(line => {
    const sign = /^[-+ ]/.test(line) ? line[0]! : "";
    const text = line.slice(sign.length);
    const shown = scrubPhoneText(text);
    if (shown.length <= 2000) return sign + shown;
    truncated = true;
    return sign + clip(shown, 2000) + "…";
  });
  const failedPatch = boundedPatch(lines.join("\n"));
  return { failedPatch, truncated: truncated || failedPatch.endsWith(DIFF_CUT) };
}
/** What waits, as this phone may see it. Words it can't show whole can't be edited here: saving them would lose the rest. */
function phoneQueue(queue: DirectChatQueue): DirectChatQueue {
  let left = 200_000;
  return { ...queue, held: queue.held && { ...queue.held, words: holdReason(queue.held.words) }, switch: queue.switch && { ...queue.switch, held: queue.switch.held && "The agent couldn't switch models." },
    items: queue.items.map(one => { const text = phoneChatText(one.text, Math.min(16000, left)); left -= text.length; return { ...one, text, canEdit: one.canEdit && text === one.text }; }) };
}
// Host failures can contain paths and process details. Only send a known explanation.
function holdReason(held: string) {
  if (held === INTERRUPTED_QUEUE) return INTERRUPTED_QUEUE;
  if (held.startsWith("You stopped")) return "You stopped the agent before this message went out.";
  if (held.startsWith("Toolroll restarted")) return "Toolroll restarted before this message went out.";
  if (held.startsWith("Your queued agent switch")) return "The agent couldn't switch models.";
  if (held.includes("Your access changed")) return "Your access changed before this message went out.";
  // Apps add "It goes out with your next message."
  if (held.startsWith("Toolroll couldn’t read")) return "Toolroll couldn’t read a message, so it wasn’t sent. Write it again.";
  if (held.startsWith("The agent hit an error")) return "The agent stopped with an error.";
  return "The agent couldn't take this message.";
}
function pendingPromptHeadline(kind: string, agent: string): string {
  const subject = agent || "Claude";
  switch (kind) {
    case "permission": return `${subject} is asking for permission`;
    case "question": return `${subject} is asking a question`;
    case "menu": return `${subject} is asking for a choice`;
    case "trust": return `${subject} is asking to trust this folder`;
    default: return `${subject} needs your answer`;
  }
}

function parseAssertion(value: unknown): WebAuthnAssertionPayload {
  if (!value || typeof value !== "object" || Array.isArray(value)) refuse("invalid_params", "Invalid passkey proof.");
  const rec = value as Record<string, unknown>;
  const keys = ["credentialId", "authenticatorData", "signature", "userHandle", "clientDataJSON"];
  if (keys.length !== Object.keys(rec).length || !keys.every(k => Object.hasOwn(rec, k) && typeof rec[k] === "string" && /^[A-Za-z0-9_-]{1,8192}$/.test(rec[k] as string))) {
    refuse("invalid_params", "Invalid passkey proof.");
  }
  return rec as unknown as WebAuthnAssertionPayload;
}

type PendingDirectTerminalReview = {
  operation: string;
  deviceId: string;
  accountName: string;
  threadId: string;
  repo: string;
  projectId: string;
  projectName: string;
  principal: string;
  revision: number;
  policy: string;
  route: string | null;
  challenge: string;
  scopeDigest: string;
  scope: Record<string, unknown>;
  at: number;
  monotonicExpiry: number;
};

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
export function directThreadRoom(runtime: Runtime, p: Phone, sessionViewOf?: (owner: string, threadId: string) => SessionViewState | null) {
  const { admit, standing, visibleRepos } = directAccess(runtime);
  // A change is published from inside whatever made it, often Lead's own turn: the phone is re-proved as itself, never
  // as that actor, or it would lose its updates each time Lead works.
  const valid = () => withActor(null, () => { try { standing(p); return true; } catch { return false; } });
  try { admit(p); } catch { return null; }
  return { key: JSON.stringify(["threads", p.deviceId]), valid, fingerprint: () => withActor(null, () => {
    if (!valid()) return null;
    const repos = visibleRepos(p);
    const rows = runtime.store.handle.prepare(`SELECT th.repo, th.id, th.updated_at,
        (SELECT last_read_at FROM thread_read WHERE thread_key='alerts:direct:'||th.id AND account=th.owner) AS opened, (SELECT version FROM turbo_project WHERE repo=th.repo) AS turbo,
        (SELECT MAX(id) FROM turbo_step WHERE thread_id=th.id) AS last_step,
        (SELECT COUNT(*) FROM turbo_step WHERE thread_id=th.id AND state='pending') AS pending_steps,
        t.status, t.byte_offset, t.stop_requested_at,
        (SELECT json_array(json_extract(tools_json,'$.secret.outcome'), json_type(tools_json,'$.secret.held'))
          FROM direct_chat_tool_delivery WHERE turn_id=t.id) AS secret_state,
        c.settled_at FROM direct_chat_thread th LEFT JOIN direct_chat_turn t ON t.id =
        (SELECT id FROM direct_chat_turn WHERE thread_id=th.id ORDER BY seq DESC LIMIT 1)
        LEFT JOIN direct_chat_custody c ON c.turn_id=t.id WHERE th.owner=? AND th.archived_at IS NULL ORDER BY th.id`).all(p.accountName);
    const visibleRows = rows.filter(row => repos.has(String(row["repo"])));
    const views = sessionViewOf === undefined ? null : visibleRows.map(row => {
      const sv = sessionViewOf(p.accountName, String(row["id"]));
      return sv === null ? null : [sv.open, sv.driver, sv.terminalId, sv.switchingToTerminal ?? false, sv.pendingPrompt?.kind ?? null];
    });
    return sha256(JSON.stringify(views === null ? visibleRows : [visibleRows, views]));
  }) };
}

// Before the first message to a new agent, a restart loses the pending switch.
function replyAgent(turn: Record<string, unknown> | undefined, provider: DirectChatThreadRow["provider"]) {
  return turn?.["status"] === "interrupted" && turn["error"] === CLAUDE_INTERRUPTED ? "Claude" : directChatProviderLabel(provider);
}

function failure(status: unknown, error: string, agent: string) {
  if (status === "interrupted" && agent === "Claude") return CLAUDE_INTERRUPTED;
  if (status === "interrupted") return "The connection to the agent was interrupted.";
  if (status === "stopped") return /spending allowance/i.test(error) ? "The agent reached its spending limit." : null;
  if (status !== "failed") return null;
  if (/budget|limit/i.test(error)) return "The agent reached its limit.";
  if (/login|sign.?in|auth/i.test(error)) return "The agent needs you to sign in again.";
  if (/could not launch/i.test(error)) return "The agent couldn't start.";
  return "The agent stopped before it could finish.";
}

export function createCompanionDirectChat({ runtime, host, onMutated, sessionViews, terminalAccess, workspaceLabel }: {
  runtime: Runtime;
  host: DirectChatHost;
  onMutated: () => void;
  sessionViews?: CompanionDirectChatSessionViews;
  terminalAccess?: Pick<TerminalAccess, "read" | "policy">;
  workspaceLabel?: () => string;
}) {
  const { store, clock } = runtime;
  const { admit, canSee, visibleRepos } = directAccess(runtime);
  const limits = new ActLimits(WORK_LIMITS), looks = new ActLimits(LOOK_LIMITS);
  // Changing what waits starts no agent, and people clear and sort a list quickly.
  const queueLimits = new ActLimits(FILING_LIMITS);
  const inFlight = new Map<string, Promise<Record<string, unknown>>>();
  const pendingTerminalReviews = new Map<string, PendingDirectTerminalReview>();
  const terminalQueued = new Map<string, { requestId: string; prompt: string; queuedAt: string }>();
  const projectId = (repo: string) => canvasProjectId(repo, canvasIdKey(store));
  const labelOf = () => workspaceLabel?.() ?? "Mac";
  const receipts = deviceReceipts(store, clock, admit, {
    conflict: "That request was already used.", unknown: "Try this message again.", full: "This iPhone has reached its saved request limit.",
  }, onMutated);
  const visible = (p: Phone, t: DirectChatThreadRow) => t.owner === p.accountName && hex.test(t.id) && canSee(p, t.repo);
  function thread(p: Phone, id: string) {
    const t = host.getThreadRecord(p.accountName, id);
    return t && visible(p, t) ? t : unavailable();
  }
  function lock(deviceId: string) {
    for (const [k, review] of pendingTerminalReviews) {
      if (review.deviceId === deviceId) pendingTerminalReviews.delete(k);
    }
  }
  function readTerminalGrant(p: Phone, route: string | null, repo: string) {
    if (!terminalAccess) return null;
    try {
      return terminalAccess.read(p, route, projectId(repo));
    } catch {
      return null;
    }
  }
  function phoneSessionView(p: Phone, route: string | null, t: DirectChatThreadRow): SessionViewState | undefined {
    const raw = sessionViews?.describe(p.accountName, t.id) ?? null;
    if (raw === null) return undefined;
    const sanitizeReason = (reason: string | null | undefined) =>
      reason === null || reason === undefined ? null : phoneChatText(reason, 240);
    const pendingPrompt = raw.pendingPrompt
      ? { kind: raw.pendingPrompt.kind, answerIn: raw.pendingPrompt.answerIn, message: phoneChatText(raw.pendingPrompt.message, 160) }
      : null;
    const base: SessionViewState = {
      views: [...raw.views],
      driver: raw.driver,
      open: raw.open,
      terminalId: raw.open ? raw.terminalId : null,
      terminalUnavailableReason: sanitizeReason(raw.terminalUnavailableReason),
      ...(raw.switchingToTerminal ? { switchingToTerminal: true, switchingReason: sanitizeReason(raw.switchingReason) } : {}),
      ...(pendingPrompt ? { pendingPrompt } : {}),
    };
    const grant = readTerminalGrant(p, route, t.repo);
    if (grant === null) {
      return {
        ...base,
        views: ["chat"],
        open: false,
        terminalId: null,
        terminalUnavailableReason: terminalAccess ? "Check terminal access in Settings." : base.terminalUnavailableReason ?? "Terminals are unavailable.",
      };
    }
    if (!raw.open && raw.views.includes("terminal") && (grant.level !== "control" || !grant.mayStart)) {
      return {
        ...base,
        views: ["chat"],
        terminalUnavailableReason: grant.level !== "control"
          ? "This phone can only watch. Allow typing in Settings → Terminals."
          : TERMINAL_NOT_STARTED,
      };
    }
    return base;
  }
  function pendingTerminalQueueFor(threadId: string, sv: SessionViewState | undefined) {
    const queued = terminalQueued.get(threadId);
    if (!queued) return null;
    if (sv && !sv.open) {
      terminalQueued.delete(threadId);
      return null;
    }
    const landed = store.handle.prepare("SELECT 1 FROM direct_chat_turn WHERE thread_id = ? AND request_id = ? LIMIT 1").get(threadId, queued.requestId);
    if (landed) {
      terminalQueued.delete(threadId);
      return null;
    }
    return { requestId: queued.requestId, requestIds: [queued.requestId], prompt: queued.prompt, queuedAt: queued.queuedAt, held: null as string | null };
  }
  function take(p: Phone, from = limits) {
    if (from.take(p.deviceId, p.accountName, clock().getTime()) !== "ok") refuse("rate_limited", "Too many requests. Wait a minute.");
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

  function live(t: DirectChatThreadRow, last: Record<string, unknown> | undefined, held?: string | null, sv?: SessionViewState) {
    const progress = last ? host.progressOf(String(last["id"])) : undefined;
    const running = last?.["status"] === "running";
    if (sv?.pendingPrompt) {
      return {
        state: "asking",
        startedAt: last?.["created_at"],
        signalAt: (running ? null : last?.["finished_at"]) ?? progress?.at ?? null,
        activity: pendingPromptHeadline(sv.pendingPrompt.kind, directChatProviderLabel(t.provider)),
        steps: undefined,
        problem: null,
      };
    }
    return {
      state: held ? "held" : last?.["stop_requested_at"] && last["status"] === "running" ? "stopping" : last?.["status"] ?? "empty",
      startedAt: last?.["created_at"], signalAt: (running ? null : last?.["finished_at"]) ?? progress?.at ?? null,
      activity: progress?.activity, steps: running ? progress?.plan.map(step => ({ state: step.state })) : undefined,
      problem: held ? holdReason(held) : failure(last?.["status"], String(last?.["error"] ?? ""), replyAgent(last, host.switchedFrom(t.id) ?? t.provider)),
    };
  }

  function list(p: Phone, route: string | null) {
    const repos = visibleRepos(p);
    const threads = host.listThreads(p.accountName).filter(t => t.owner === p.accountName && hex.test(t.id) && repos.has(t.repo));
    const rows = store.handle.prepare(`SELECT id, thread_id, status, created_at, finished_at, stop_requested_at, substr(error_text,1,500) AS error
      FROM direct_chat_turn WHERE id IN (SELECT (SELECT id FROM direct_chat_turn WHERE thread_id=j.value ORDER BY seq DESC LIMIT 1)
        FROM json_each(?) j)`).all(JSON.stringify(threads.map(t => t.id)));
    const latest = new Map(rows.map(row => [row["thread_id"], row]));
    return threads.map(t => {
      const sv = phoneSessionView(p, route, t);
      return {
        ...summary(t), seen: openedSince(store, p.accountName, "direct:" + t.id, t.updatedAt),
        live: live(t, latest.get(t.id), host.queuedFollowUpShown(t.id, t.running)?.held, sv),
        ...(sv ? { sessionView: sv } : {}),
      };
    });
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
            AND switched_from_provider IS NOT NULL AND switched_from_provider <> 'local-slash-receipt' ORDER BY seq LIMIT 1) AS provider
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
  async function read(p: Phone, route: string | null, t: DirectChatThreadRow, version: string | null, connected?: () => boolean, asksQueue = false) {
    const latest = () => store.handle.prepare(`SELECT id, status, byte_offset, created_at, stop_requested_at, finished_at,
      substr(error_text,1,500) AS error FROM direct_chat_turn WHERE thread_id = ? ORDER BY seq DESC LIMIT 1`).get(t.id);
    let last = latest();
    const inline = connected !== undefined && !t.isLegacy;
    const finished = () => inline && last?.["status"] === "completed" ? String(last["id"]) : undefined;
    let turnId = finished();
    let item: Awaited<ReturnType<typeof localItemFor>> | undefined;
    // A turn can finish during the check. Its card needs its own answer, never the earlier turn's.
    for (let checked: string | undefined; turnId && turnId !== checked && connected; turnId = finished()) {
      checked = turnId;
      item = await localItemFor(store, t, turnId, clock(), host.stateRoot);
      admit(p);
      const current = thread(p, t.id);
      if (!connected() || current.repo !== t.repo) return unavailable();
      t = current;
      last = latest();
    }
    const sv = phoneSessionView(p, route, t);
    const queued = host.queuedFollowUpShown(t.id) ?? pendingTerminalQueueFor(t.id, sv);
    const now = live(t, last, queued?.held, sv);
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
    const rails = guardrails(store, t, directChatProviderLabel(t.provider));
    const cardFor = (id: string) => {
      const card = secretView(store, t, id, clock(), id === turnId ? item : undefined).secretCard;
      return card && { ...card, chat: head.title };
    };
    const latestCard = turnId ? cardFor(turnId) : undefined;
    const waits = asksQueue ? phoneQueue(host.queueOf(t)) : undefined;
    const inputs = [inline, latestCard, rails, head, waits, t.updatedAt, last, running, queued, [...carried], host.switchedFrom(t.id), sv ?? null];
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
    const result = { ...directOpening(store, p.accountName, clock(), t.id), guardrails: rails, chat: head, version: tag, running, stopping: running && !!last?.["stop_requested_at"],
      activity: running ? head.live.activity ?? null : null,
      waitingOrigin: queued ? originFor(queued.requestIds ?? [queued.requestId]) : null,
      waiting: queued ? phoneChatText(queued.prompt, 16000) : null, held: !!queued?.held,
      holdReason: queued?.held ? holdReason(queued.held) : null, earlier: false,
      ...(waits ? { queue: waits } : {}),
      ...(sv ? { sessionView: sv } : {}) };
    const rows = store.handle.prepare(`SELECT id, request_id, switched_from_provider, seq, status, substr(user_prompt,1,16001) AS prompt, substr(assistant_text,1,40001) AS reply,
      substr(error_text,1,500) AS error FROM direct_chat_turn WHERE thread_id=? ORDER BY seq DESC LIMIT 41`).all(t.id);
    const patches = host.failedPatches(t, rows.filter(r => r["status"] === "failed").map(r => String(r["id"])));
    // What came with a moved chat, or was sent into it from the other Mac, is never shown as typed here.
    const moved = movedBy(String(store.handle.prepare("SELECT request_id FROM direct_chat_turn WHERE thread_id=? AND seq=1").get(t.id)?.["request_id"] ?? ""));
    const elsewhere = moved === null ? "" : "From " + movedFrom(store, moved);
    const turns = [];
    let size = bytes(result);
    let provider = host.switchedFrom(t.id) ?? t.provider;
    for (const r of rows) {
      const id = String(r["id"]);
      const secretCard = inline ? (id === turnId ? latestCard : cardFor(id)) : undefined;
      const prompt = String(r["prompt"]), reply = inline ? String(r["reply"])
        : [String(r["reply"]), secretFallback(store, t, id, clock())].filter(Boolean).join("\n\n");
      const error = String(r["error"] ?? "");
      const agent = replyAgent(r, provider);
      const problem = failure(r["status"], error, agent);
      const interruptedClaude = problem === CLAUDE_INTERRUPTED;
      if (isDirectChatProvider(r["switched_from_provider"])) provider = r["switched_from_provider"];
      // Automatic dispatch gives the batch its own synthetic request id. A held batch can also
      // be sent with a new message, so only omit that id when the recorded parts explain the text.
      const request = String(r["request_id"]);
      const parts = carried.get(String(r["id"])) ?? [];
      const onlyLead = parts.length > 0 && parts.every(id => prompts.has(id)) && parts.map(id => prompts.get(id)).join("\n\n") === prompt;
      const origin = request === t.createRequestId && Number(r["seq"]) > 1
        ? "Continued on " + phoneChatText(labelOf(), 100)
        : fromMovingDevice(t.id, moved, r["request_id"] === null ? null : request) ? elsewhere : originFor(onlyLead ? parts : [request, ...parts]);
      const shownPrompt = phoneChatText(prompt, 16000);
      const patch = patches.get(String(r["id"]));
      const shown = patch ? phonePatch(patch) : null;
      const turn = { id: Number(r["seq"]), agent, origin, receipt: t.isLegacy ? undefined : receipt({ ...r, has_reply: !!reply }), prompt: shownPrompt, reply: phoneChatText(reply, 40000), problem,
        ...(secretCard ? { turnId: id, secretCard } : {}),
        ...(shown ? { failedPatch: shown.failedPatch } : {}),
        retryable: !!problem && !interruptedClaude && r["status"] !== "stopped" && prompt !== "" && shownPrompt === prompt,
        status: String(r["status"]).slice(0, 16), truncated: prompt.length > 16000 || reply.length > 40000 || shown?.truncated === true };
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
    let truncated = parsed.linesTruncated || patch.length >= 40000 || patch.endsWith(DIFF_CUT) || parsed.files.length < t.diffCache.changedFiles.length;
    let size = 0;
    // The cut can land inside a token, which its own pattern then misses: the last, partial line isn't shown.
    if (patch.length >= 40000) parsed.files.at(-1)?.hunks.at(-1)?.lines.pop();
    for (const f of parsed.files) {
      const file = { file: files.length, path: phoneChatText(f.path, 300), meta: [], hunks: f.hunks.map(h => ({
        header: phoneChatText(h.header, 300), lines: h.lines.map(line => {
          if (line.text.length > 2000) truncated = true;
          return { ...line, text: phoneChatText(line.text, 2000) };
        }),
      })) };
      size += bytes(file) + 1;
      if (size > budget || files.length >= 100) { truncated = true; break; }
      files.push(file);
    }
    return { files, truncated };
  }

  function directTerminalChallenge(p: Phone, route: string | null, params: Record<string, unknown>): Record<string, unknown> {
    onlyKeys(params, ["threadId"]);
    if (!sessionViews || !terminalAccess) refuse("not_found", "Terminals aren't available on this Mac.");
    const id = stringOf(params, "threadId", true)!;
    const target = thread(p, id);
    if (target.isLegacy) refuse("refused", "Imported chats are read-only history.");
    let grant;
    try { grant = terminalAccess.read(p, route, projectId(target.repo)); }
    catch (err) { refuse(err instanceof TerminalRefusal ? err.code : "not_found", "Terminal unavailable."); }
    if (grant.level !== "control") refuse("not_found", "Terminal unavailable.");
    if (!grant.mayStart) refuse("local_confirmation", TERMINAL_NOT_STARTED);
    const sv = sessionViews.describe(p.accountName, target.id);
    if (!sv || !sv.views.includes("terminal")) {
      refuse("refused", phoneChatText(sv?.terminalUnavailableReason ?? "Terminal view isn't available for this chat.", 240));
    }
    const allowCredentials = listActiveAccountPasskeys(store.handle, p.workspaceId, p.accountName, p.recoveryGeneration)
      .map(key => ({ id: key.credentialId, type: "public-key" }));
    if (allowCredentials.length === 0) refuse("passkey_required", "Set up a passkey to open a terminal.");
    const operation = randomBytes(16).toString("hex");
    const nowMs = clock().getTime();
    const policy = terminalAccess.policy(p, grant.repo);
    const scope = {
      action: "start-direct-chat",
      project: grant.id,
      name: grant.name,
      machine: labelOf(),
      hardSeconds: 300,
      idleSeconds: 60,
      terminal: target.id,
      threadId: target.id,
      threadTitle: phoneChatText(target.title, 160),
      program: "claude",
      branch: phoneChatText(target.branch, 160),
      source: "direct-chat",
    };
    const scopeDigest = digest({
      scope, principal: grant.principal, device: p.deviceId, route, revision: grant.revision, policy, issued: nowMs,
    });
    const binding = { verb: "terminal" as const, action: "start-and-control" as const, operation, terminal: `direct:${target.id}`, scopeDigest };
    const { challenge, bindingJson } = buildActionChallenge({
      workspaceId: p.workspaceId, recoveryGeneration: p.recoveryGeneration, accountName: p.accountName, deviceId: p.deviceId, binding,
    });
    const expiresAt = new Date(nowMs + 60_000).toISOString();
    store.transact(() => {
      const again = terminalAccess.read(p, route, grant.id);
      if (again.principal !== grant.principal || again.revision !== grant.revision || again.level !== "control" || !again.mayStart) {
        refuse("control_changed", "Access changed. Try again.");
      }
      savePasskeyChallenge(store.handle, {
        kind: "terminal", workspaceId: p.workspaceId, accountName: p.accountName, deviceId: p.deviceId,
        recoveryGeneration: p.recoveryGeneration, challenge, bindingJson, expiresAt,
      });
    });
    lock(p.deviceId);
    pendingTerminalReviews.set(`${p.deviceId}:${operation}`, {
      operation, deviceId: p.deviceId, accountName: p.accountName, threadId: target.id, repo: target.repo,
      projectId: grant.id, projectName: grant.name, principal: grant.principal, revision: grant.revision,
      policy, route, challenge, scopeDigest, scope, at: nowMs, monotonicExpiry: performance.now() + 60_000,
    });
    return { challenge, binding, scope, expiresAt, rpId: PASSKEY_RP_ID, allowCredentials, userVerification: "required" };
  }

  async function directTerminalCommit(p: Phone, route: string | null, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    onlyKeys(params, ["operation", "scopeDigest", "challenge", "assertion", ...("wait" in params ? ["wait"] : [])]);
    if (!sessionViews || !terminalAccess) refuse("not_found", "Terminals aren't available on this Mac.");
    const operation = stringOf(params, "operation", true)!;
    const scopeDigest = stringOf(params, "scopeDigest", true)!;
    const challenge = stringOf(params, "challenge", true)!;
    if (!hex.test(operation) || !/^[0-9a-f]{64}$/.test(scopeDigest)) refuse("invalid_params", "Invalid terminal request.");
    const proof = sessionRequested(params) ? null : parseAssertion(params["assertion"]);
    let sessionId: string | undefined;
    const wait = params["wait"] === true;
    const key = `${p.deviceId}:${operation}`;
    const review = pendingTerminalReviews.get(key);
    if (!review || review.accountName !== p.accountName || review.route !== route || review.challenge !== challenge || review.scopeDigest !== scopeDigest) {
      refuse("control_changed", "This confirmation expired. Review it again.");
    }
    const grant = store.transact(() => {
      admit(p);
      const liveThread = thread(p, review.threadId);
      if (liveThread.repo !== review.repo || liveThread.isLegacy) refuse("not_found", "This chat is unavailable.");
      let current;
      try { current = terminalAccess.read(p, route, review.projectId); }
      catch (err) { refuse(err instanceof TerminalRefusal ? err.code : "not_found", "Terminal unavailable."); }
      const now = clock();
      if (current.principal !== review.principal || current.revision !== review.revision || current.level !== "control" || !current.mayStart
        || terminalAccess.policy(p, current.repo) !== review.policy
        || performance.now() >= review.monotonicExpiry || now.getTime() < review.at || now.getTime() >= review.at + 60_000) {
        refuse("control_changed", "Access changed. Review it again.");
      }
      const expectedDigest = digest({
        scope: review.scope, principal: current.principal, device: p.deviceId, route, revision: current.revision, policy: review.policy, issued: review.at,
      });
      if (expectedDigest !== review.scopeDigest) refuse("control_changed", "Scope changed. Review it again.");
      const expectedBinding = {
        verb: "terminal" as const, action: "start-and-control" as const, operation: review.operation, terminal: `direct:${review.threadId}`, scopeDigest: expectedDigest,
      };
      if (!proof) sessionId = activePasskeyLease(store, p.deviceId, p.accountName, now)?.id;
      const checked = verifyBoundPhoneAction(store, {
        accountName: p.accountName, repo: current.repo, verb: "terminal", expectedBinding, now,
        proof: proof === null ? { kind: "lease", deviceId: p.deviceId, sessionId: sessionId ?? "", challenge } : { deviceId: p.deviceId, challenge: review.challenge, assertion: proof },
      });
      if (!checked.ok) {
        refuse(!proof ? "passkey_step_up_required" : "passkey_failed", "Couldn't verify your passkey.");
      }
      store.handle.prepare("INSERT INTO terminal_audit VALUES (?,?,?,?,?,?,?,?)")
        .run(p.accountName, p.deviceId, review.threadId, "start-direct-chat", review.operation, now.getTime(), null, "committed");
      return current;
    });
    pendingTerminalReviews.delete(key);
    const stillAllowed = (): string | null => {
      if (proof === null && (!sessionId || activePasskeyLease(store, p.deviceId, p.accountName, clock())?.id !== sessionId)) return "Unlock again.";
      try {
        admit(p);
        const liveThread = thread(p, review.threadId);
        if (liveThread.repo !== review.repo || liveThread.isLegacy) return "This chat is unavailable.";
        const current = terminalAccess.read(p, route, review.projectId);
        if (current.principal !== review.principal || current.revision !== review.revision || current.level !== "control" || !current.mayStart
          || terminalAccess.policy(p, current.repo) !== review.policy) return "Your access changed.";
        return null;
      } catch { return "Your access changed."; }
    };
    const opened = await sessionViews.openTerminal({
      owner: { name: p.accountName, generation: grant.generation, localGeneration: null },
      threadId: review.threadId,
      admit: stillAllowed,
      waitForTurn: wait,
    });
    const refreshedThread = host.getThreadRecord(p.accountName, review.threadId);
    const sv = refreshedThread ? phoneSessionView(p, route, refreshedThread) : undefined;
    if (!opened.ok) {
      if (opened.waiting) {
        return { ok: false, waiting: true, error: phoneChatText(opened.error, 240), ...(sv ? { sessionView: sv } : {}) };
      }
      if (/live terminals? running|already have \d+ live/i.test(opened.error)) refuse("running_limit", phoneChatText(opened.error, 240));
      if (/terminals? kept|remove an ended/i.test(opened.error)) refuse("kept_limit", phoneChatText(opened.error, 240));
      refuse("refused", phoneChatText(opened.error, 240));
    }
    onMutated();
    if (sessionId) renewPasskeyLease(store, { ...p, id: sessionId, now: clock() });
    return { ok: true, terminalId: opened.terminalId, threadId: opened.threadId, ...(sv ? { sessionView: sv } : {}) };
  }

  async function directTerminalClose(p: Phone, route: string | null, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    onlyKeys(params, ["threadId"]);
    if (!sessionViews || !terminalAccess) refuse("not_found", "Terminals aren't available on this Mac.");
    const id = stringOf(params, "threadId", true)!;
    const target = thread(p, id);
    let grant;
    try { grant = terminalAccess.read(p, route, projectId(target.repo)); }
    catch (err) { refuse(err instanceof TerminalRefusal ? err.code : "not_found", "Terminal unavailable."); }
    if (grant.level !== "control") refuse("not_found", "Terminal unavailable.");
    const closed = await sessionViews.closeTerminal(p.accountName, target.id);
    if (!closed.ok) refuse("refused", phoneChatText(closed.error, 240));
    terminalQueued.delete(target.id);
    onMutated();
    const sv = phoneSessionView(p, route, target);
    return { ok: true, closed: closed.closed, ...(sv ? { sessionView: sv } : {}) };
  }

  async function call(p: Phone, method: string, params: Record<string, unknown>, route: string | null = null, connected?: () => boolean, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const who = admit(p);
    const mac = p.deviceId.startsWith("mac_");
    if (mac && !MAC_MOVE_ROUTES.has(method)) return unavailable();
    phoneAct(method, params);
    let use: ReturnType<typeof authorizePhoneChange>;
    function authorize(repo: string, preview = false) {
      use = authorizePhoneChange(store, p, method, params, repo, clock(), protectedProject(store, repo), undefined, preview);
      return use;
    }
    if (!DIRECT_ROUTES.has(method)) return unavailable();
    if (method.startsWith("chat.direct.move.")) {
      const field = (name: string) => stringOf(params, name, true)!;
      const targetKey = (repo: string) => sha256(JSON.stringify([p.workspaceId, p.recoveryGeneration, p.deviceId, projectId(repo)]));
      const targetRepo = (project: string) => {
        if (mac) {
          // One answer for every other project here, so a paired Mac can't learn their names. Two projects may share one.
          const own = [...visibleRepos(p)].find(repo => p.deviceId.startsWith("mac_" + projectId(repo) + "_"));
          return own !== undefined && projectName(own) === project ? own : refuse("refused", NOT_ITS_PROJECT);
        }
        const matches = [...visibleRepos(p)].filter(repo => projectName(repo) === project);
        if (matches.length !== 1) return refuse("refused", "Connect exactly one project with this name on the other Mac.");
        return matches[0]!;
      };
      const ready = (repo: string) => {
        if (!connected?.() || admit(p).generation !== who.generation || !canSee(p, repo)) return unavailable();
        if (mac && (!p.deviceId.startsWith("mac_" + projectId(repo) + "_") || protectedProject(store, repo) ||
            !store.listProjects().some(project => project.path === repo)))
          return refuse("refused", NOT_ITS_PROJECT);
        if (turboProject(store, repo).enabled) refuse("refused", "Pause Turbo on the receiving Mac before moving this chat.");
      };
      try {
        if (!connected?.()) return unavailable();
        if (method === "chat.direct.move.read" || method === "chat.direct.move.reply") {
          if (!mac) return unavailable();
          const reply = method === "chat.direct.move.reply";
          onlyKeys(params, ["source", "project", "snapshot", ...(reply ? ["message", "request"] : [])]);
          const repo = targetRepo(field("project")), source = field("source"), snapshot = field("snapshot");
          if (!hex.test(source) || !/^[0-9a-f]{64}$/.test(snapshot)) return unavailable();
          const moved = moveReceipt(p.deviceId, targetKey(repo), snapshot);
          const lookup = () => {
            ready(repo);
            const row = store.handle.prepare(`SELECT h.id FROM direct_chat_thread h JOIN direct_chat_turn t ON t.thread_id=h.id
              WHERE h.owner=? AND h.account_generation=? AND h.repo=? AND h.archived_at IS NULL AND h.create_request_id=?
              AND t.seq=1 AND (t.request_id=? OR (t.request_id=? AND EXISTS (SELECT 1 FROM direct_chat_turn launch
                WHERE launch.thread_id=h.id AND launch.request_id=h.create_request_id)))`).get(who.name, who.generation, repo, moveRequest(source), heldReceipt(moved), moved);
            return row ? thread(p, String(row["id"])) : null;
          };
          const current = lookup();
          if (!current) return { arrived: false };
          take(p, reply ? limits : looks);
          if (reply) {
            if (host.moveIsHeld(current.id)) return refuse("refused", "The files that arrived with this chat wait for a review on the receiving Mac.");
            const message = plainLines(field("message")).trim(), key = field("request");
            if (!message || message.length > 16000 || message.startsWith("/") || secretCommand(message) || !hex.test(key))
              return refuse("refused", "Send a plain message of up to 16,000 characters.");
            noSecrets(message);
            const allowed = () => {
              try {
                const live = lookup(), view = sessionViews?.describe(who.name, current.id);
                return live?.id === current.id && !live.isLegacy && !view?.open && !view?.switchingToTerminal && !view?.pendingPrompt;
              } catch { return false; }
            };
            if (!allowed()) return unavailable();
            const requestId = macReplyId(current.id, p.deviceId, source, key, message);
            const sent = await host.sendMessage({ owner: who.name, threadId: current.id, prompt: message, requestId,
              otherMac: true, stillAllowed: allowed });
            if (!sent.ok || !allowed()) return refuse("refused", "Check the chat on the receiving Mac before retrying.");
            onMutated();
          }
          // Only public conversation text. No terminal, secret cards, files or approval actions.
          const conversation = await read(p, route, current, null);
          if (lookup()?.id !== current.id || !("turns" in conversation) || !conversation.turns) return unavailable();
          return { arrived: true, running: conversation.running, earlier: conversation.earlier, readOnly: current.isLegacy, ...(host.moveIsHeld(current.id) ? { held: true } : {}),
            turns: conversation.turns.map(({ id, prompt, reply, status, problem, truncated }) => ({ id, prompt, reply, status, problem, truncated })) };
        }
        if (method === "chat.direct.move.target") {
          onlyKeys(params, ["project"]);
          take(p, looks);
          const repo = targetRepo(field("project"));
          ready(repo);
          return { destination: targetKey(repo) };
        }
        if (method === "chat.direct.move.check") {
          onlyKeys(params, ["project", "destination", "base", "provider", "model", "source"]);
          const repo = targetRepo(field("project"));
          ready(repo);
          if (field("destination") !== targetKey(repo)) return unavailable();
          take(p, looks);
          host.checkMoveTarget(repo, field("base"), field("provider"), field("model"), who.name, field("source"));
          ready(repo);
          return { ready: true };
        }
        if (method === "chat.direct.move.receive") {
          onlyKeys(params, ["data", "digest"]);
          const data = field("data");
          if (sha256(data) !== field("digest")) return unavailable();
          const move = decodeMove(data), repo = targetRepo(move.project);
          if (move.destination !== targetKey(repo)) return unavailable();
          ready(repo);
          // A Mac's standing grant is only for imports in its one project. It is
          // rechecked by ready() at every commit point, including after clone preparation.
          const grant = mac ? null : store.transact(() => authorizePhoneChange(store, p, method, params, repo, clock(), true));
          if (!mac && !grant) return unavailable();
          take(p);
          host.checkMoveTarget(repo, move.base, move.provider, move.model, who.name, move.source);
          const allowed = () => {
            try {
              ready(repo);
              return targetKey(repo) === move.destination && (mac || !!grant?.valid(clock()));
            } catch { return false; }
          };
          const res = await host.receiveMove({ owner: who.name, accountGeneration: who.generation, repo, device: p.deviceId,
            destination: move.destination, data, stillAllowed: allowed });
          if (!allowed()) return unavailable();
          if (!res.ok) return refuse("refused", "The receiving Mac couldn’t restore the chat or start its agent. Retry the move from the original chat.");
          onMutated();
          return { threadId: res.thread.id, started: !res.held && res.turn.status !== "failed", ...(res.held ? { held: true } : {}) };
        }
        const id = field("threadId"), destination = field("destination");
        if (!/^[a-f0-9]{64}$/.test(destination)) return unavailable();
        const source = thread(p, id);
        if (destination === targetKey(source.repo)) return refuse("refused", "Choose a different Mac.");
        const validSource = () => {
          if (!connected?.() || admit(p).generation !== who.generation || thread(p, id).repo !== source.repo) return unavailable();
          const view = sessionViews?.describe(who.name, id);
          if (view?.open || view?.switchingToTerminal || view?.pendingPrompt || terminalQueued.has(id))
            refuse("refused", "Close the terminal and answer any waiting question before moving this chat.");
        };
        validSource();
        if (method === "chat.direct.move.preview") {
          onlyKeys(params, ["threadId", "destination"]);
          take(p, looks);
          const { move, digest, files, sealed } = host.previewMove(who.name, id, destination);
          validSource();
          return { digest, sealed, base: move.base, provider: move.provider, model: move.model,
            project: move.project, files, commits: move.commits.length, turns: move.turns.length,
            dirty: !!(move.index.patch || move.work.patch) };
        }
        if (method !== "chat.direct.move.seal") return unavailable();
        onlyKeys(params, ["threadId", "destination", "digest"]);
        authorizePhoneChange(store, p, method, params, source.repo, clock(), true, undefined, true);
        take(p);
        const data = host.sealMove(who.name, id, destination, field("digest"), () => {
          validSource();
          authorizePhoneChange(store, p, method, params, source.repo, clock(), true);
        });
        validSource();
        onMutated();
        return { data };
      } catch (error) {
        if (error instanceof EngineError) throw error;
        return refuse("refused", error instanceof MoveError ? error.message : "Couldn’t verify the chat and Git changes. Check the project and try again.");
      }
    }
    if (method === "chat.direct.list") {
      onlyKeys(params, []);
      return { chats: list(p, route) };
    }
    if (method === "chat.direct.terminal.challenge") return directTerminalChallenge(p, route, params);
    if (method === "chat.direct.terminal.commit") return directTerminalCommit(p, route, params);
    if (method === "chat.direct.terminal.close") return directTerminalClose(p, route, params);
    const start = method === "chat.direct.start", send = method === "chat.direct.send";
    const id = start ? "" : stringOf(params, "threadId", true)!;
    const target = start ? null : thread(p, id);
    if (target && method === "chat.direct.steps") {
      onlyKeys(params, ["threadId","before"]);
      const before = Number(params["before"] ?? Number.MAX_SAFE_INTEGER);
      if (!Number.isSafeInteger(before) || before <= 0) refuse("invalid_params","Invalid step cursor.");
      return stepHistory(store,id,before);
    }
    if (target && (method === "chat.direct.step" || method === "chat.direct.turbo")) {
      take(p);
      const { use, result } = store.transact(() => {
        const actor = admit(p), current = thread(p,id);
        const use = authorize(current.repo);
        if (method === "chat.direct.step") {
          onlyKeys(params,["threadId","step","digest","decision"]);
          const step = Number(params["step"]);
          if (!Number.isSafeInteger(step) || step < 1) refuse("invalid_params","Invalid step.");
          const decision = stringOf(params,"decision",true)!;
          const result = decideStep(store,id,actor.name,step,stringOf(params,"digest",true)!,decision,clock());
          if (!result.ok) refuse("refused", result.error);
          return { use, result };
        }
        onlyKeys(params,["threadId","action"]);
        const action = params["action"];
        if (action !== "pause" && action !== "resume") return refuse("invalid_params","Choose pause or resume.");
        const result = changeTurbo(store,current.repo,actor.name,clock(),{ action });
        if (!result.ok) refuse("refused", result.error);
        return { result, use };
      });
      use?.committed(clock());
      host.notifyThreadChanged(id);
      onMutated();
      return result;
    }
    if (target && (method === "chat.direct.secret" || method === "chat.direct.secret.choices")) {
      const reachable = () => {
        admit(p);
        if (!connected?.() || target.isLegacy || thread(p, id).repo !== target.repo) unavailable();
      };
      reachable();
      const stands = provePhoneSecret(store, p, target.repo, method, params, clock());
      const check = () => {
        reachable();
        if (!stands?.()) refuse("passkey_step_up_required", "Update the iPhone app to confirm this secret.");
      };
      check();
      const listing = method === "chat.direct.secret.choices";
      take(p, listing ? looks : limits);
      const fields = listing ? ["turn", "secretCard", "secretRef"] : ["turn", "secretCard", "secretName", "destination", "secretValue", "secretRef", "replace", "githubRepo"];
      if (Object.keys(params).some(k => k !== "threadId" && k !== "secretProof" && !fields.includes(k))) refuse("invalid_params", "Use the card in this chat.");
      const form = new URLSearchParams();
      for (const field of fields) if (field in params) form.set(field, stringOf(params, field, true)!);
      const card = { store, spend: () => { check(); stands!.spend(clock()); }, thread: target, turn: stringOf(params, "turn", true)!, clock,
        allowed: () => { try { check(); return true; } catch { return false; } }, ...(signal && { signal }) };
      if (listing) {
        const found = await secretChoices({ ...card, root: host.stateRoot }, form);
        return JSON.stringify(found).length > budget ? { ok: false, error: TOO_MANY_ITEMS } : found;
      }
      const result = await answerSecret({ ...card, host }, form);
      onMutated();
      // The answer is already decided. A window that ended while it was saved must not report it as refused.
      reachable();
      return result;
    }
    if (target && method === "chat.direct.queue") {
      onlyKeys(params, ["threadId", "act", "revision", "id", "text", "order", "askSecrets", "sendAnyway"]);
      const check = (phase?: "queued") => {
        admit(p);
        if (thread(p, id).repo !== target.repo) unavailable();
        if (phase !== "queued" && use && !use.valid(clock())) throw new PhoneProofRequired(true);
      };
      check();
      take(p, queueLimits);
      const of = (field: string) => stringOf(params, field, false) ?? "", text = of("text"), order = params["order"] ?? [];
      if (!Array.isArray(order) || order.length > 200 || !order.every(one => typeof one === "string")) return refuse("invalid_params", "Invalid order.");
      // Only an app that can ask about a key may be asked.
      const typed = params["askSecrets"] === true && connected?.() ? { asks: true, anyway: of("sendAnyway") } : undefined;
      if (!typed) noSecrets(text);
      const [done, grant] = store.transact(() => {
        const grant = authorize(target.repo);
        const done = host.changeQueue({ owner: who.name, threadId: id, act: of("act"), revision: of("revision"), id: of("id"), text, order, ...(typed ? { typed } : {}),
        stillAllowed: phase => { try { check(phase); return true; } catch { return false; } } });
        return [done, grant] as const;
      });
      check();
      if (!done.ok) return { ok: false, error: done.error, ...(done.code ? { code: done.code } : {}), ...(done.queue ? { queue: phoneQueue(done.queue) } : {}), ...(done.pastedSecret ? { pastedSecret: done.pastedSecret } : {}) };
      onMutated();
      grant?.committed(clock());
      return { ok: true, queue: phoneQueue(done.queue) };
    }
    if (target && !send) {
      onlyKeys(params, method === "chat.direct.read" ? ["threadId", "version", "queue"] : ["threadId"]);
      if (method === "chat.direct.read") return read(p, route, target, stringOf(params, "version", false), connected, params["queue"] === true);
      if (method === "chat.direct.diff") return diff(target);
      const stopped = host.stopThread(who.name, id);
      if (!stopped.ok) refuse("refused", "Couldn't stop this reply. Try again.");
      return { threadId: id };
    }
    onlyKeys(params, start ? ["card", "stamp", "idempotencyKey"] : ["threadId", "message", "idempotencyKey", "askSecrets", "sendAnyway", "secretProof"]);
    const key = idempotencyKeyOf(params);
    const requestId = sha256(JSON.stringify([p.deviceId, key])).slice(0, 32);
    const cardId = params["card"];
    if (start && (typeof cardId !== "number" || !Number.isSafeInteger(cardId))) return unavailable();
    const row = start ? store.getLeadProposal(Number(cardId)) : null;
    const action = row?.kind === "action" ? sharedActionPayload(row.payload) : null;
    const repo = target?.repo ?? action?.repo ?? unavailable();
    // Only an app that draws the card here may be asked about a key, or open a card of its own.
    const typed = send && params["askSecrets"] === true && connected?.() ? { asks: true, anyway: stringOf(params, "sendAnyway", false) ?? undefined } : undefined;
    const written = send ? plainLines(stringOf(params, "message", true)!) : "", secret = secretCommand(written);
    // Whatever followed the name may be the value. It goes before anything is kept, a digest of it included.
    const message = secret && !secret.long ? secret.name ? "/secret " + secret.name : "/secret" : written.trim();
    if (send && (!message || message.length > 16000)) refuse("invalid_params", "Write a message of up to 16,000 characters.");
    if (!typed) noSecrets(message);
    const stamp = start ? stringOf(params, "stamp", true) : null;
    const hash = sha256(JSON.stringify([method, id, message, cardId, stamp]));
    const prior = receipts.replay(p, key, method, hash);
    if (prior?.["threadId"]) return { ...prior, threadId: thread(p, String(prior["threadId"])).id, replayed: true };
    if (prior?.["refused"]) refuse("refused", "The agent couldn't take this message.");
    const active = inFlight.get(requestId);
    if (active) {
      const result = await active;
      admit(p);
      if (!canSee(p, repo)) unavailable();
      return result;
    }
    const secretStanding = typed?.anyway ? provePhoneSecret(store, p, repo, method, params, clock()) : null;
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
      if (typed?.anyway) {
        if (!secretStanding?.()) refuse("passkey_step_up_required", "Update the iPhone app to send this key.");
      } else if (phase !== "queued" && use && !use.valid(clock())) throw new PhoneProofRequired(true);
    }
    check();
    const said = { owner: who.name, threadId: id, requestId, prompt: message, by: "person" as const, ...(typed ? { typed } : {}) };
    const asked = send ? host.secretRefusal(said) : null;
    // Nothing of the message is written down before its person answers.
    if (asked && !secretStanding) authorize(repo, true);
    if (asked?.pastedSecret) return { ok: false, error: asked.error, pastedSecret: { ...asked.pastedSecret, start: asked.pastedSecret.start + written.length - written.trimStart().length } };
    if (asked) refuse("refused", asked.error);
    const dispatch = async () => {
      if (row?.state === "confirmed" && row.outcome?.["via"] === "phone" && row.outcome["request"] === requestId && prior) {
        const threadId = card(p, row)?.threadId ?? unavailable();
        return { threadId };
      }
      if (start && (!row || !action || card(p, row)?.stamp !== stamp || (row.state === "confirming" && row.outcome?.["request"] !== requestId))) return unavailable();
      take(p);
      // The durable receipt binds this key to one dispatch before any async work. A crash
      // replays that intent with the identical host request id, including a queued send.
      const claim = () => {
        check();
        if (secretStanding) secretStanding.spend(clock());
        else authorize(repo);
        return { pending: true };
      };
      if (!prior) receipts.claim(p, key, method, hash, claim);
      else store.transact(claim);
      check();
      // Read the time at each check: one older than the last check reads as a clock set back, and ends the session.
      const granted = use, phoneChange = granted && { ...granted, valid: () => granted.valid(clock()) };
      const result = row && action
        ? await dispatchDirectCard(store, host, who, row.id, clock(), { authority: "full", via: "phone", deviceId: p.deviceId, phoneChange }, requestId, null, check)
        : await host.sendMessage({ ...said, queueIfRunning: true,
          stillAllowed: phase => { try { check(phase); return true; } catch { return false; } } });
      if (send && result.ok && "queued" in result && result.queued && result.queuedFollowUp && !host.queuedFollowUpShown(id)?.requestIds.length) {
        terminalQueued.set(id, {
          requestId: result.queuedFollowUp.requestId,
          prompt: result.queuedFollowUp.prompt,
          queuedAt: result.queuedFollowUp.queuedAt,
        });
      }
      // A temporary block at the confirmation door leaves the same card and key usable.
      if (!result.ok && row && store.getLeadProposal(row.id)?.state === "pending") {
        check();
        refuse("refused", "This card is still waiting. Refresh the conversation and try again.");
      }
      if (!result.ok && send) check();
      const value = result.ok ? { ...(typed ? { ok: true } : {}), threadId: "threadId" in result ? result.threadId : id,
        ...(secret && "turn" in result ? { turnId: result.turn.id } : {}) } : { refused: true };
      // Save the host's result before refusing a phone that lost access during launch.
      // Removing a pairing deletes its receipts, and this update never recreates them.
      settleDeviceIdempotency(store.handle, p.deviceId, key, "completed", JSON.stringify({ kind: "ok", value }), clock());
      onMutated();
      check();
      // A card that couldn't be opened says why in fixed words of its own.
      if (!result.ok && secret && typed && "error" in result) refuse("refused", result.error);
      if (!result.ok) refuse("refused", start ? "The chat card couldn't be used. Refresh the conversation." : "The agent couldn't take this message.");
      use?.committed(clock());
      return value;
    };
    const work = dispatch();
    inFlight.set(requestId, work);
    try { const answer = await work; check(); return answer; } finally { inFlight.delete(requestId); }
  }
  return { call, card, replyStatus, lock };
}
