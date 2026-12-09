/**
 * The Telegram bridge orchestrator: public entrypoints (`bridgePass`, `followBridge`,
 * push webhook receiver, wakeups) and re-exports over `telegram-api.ts`, `telegram-chat.ts`,
 * and `chat-channel.ts`.
 */

import { randomBytes } from "node:crypto";
import { readTelegramUpdate } from "./contracts/telegram-callback.js";
import { nameTelegramBot } from "./chat-voice.js";
import { retryWriteOnBusy } from "./busy-retry.js";
import { writerFree } from "./loop-yield.js";
import { briefly, isDatabaseBusy, type Store } from "./store.js";
import { BRIDGE_LEASE_MS, type TelegramTransport } from "./telegram-api.js";
import {
  deliverTelegramOutbox, deliverTelegramTeam, drainTelegramInbox, drainTelegramUpdates,
  processTelegramConversations, type BridgeReport, type TelegramConversationOptions, type TelegramReadProjects,
} from "./telegram-chat.js";

export {
  TOKEN_ENV, TOKEN_ENVS, PAIRING_TTL_MS,
  telegramHookSecret, telegramPushUrl, pushedByTelegram,
  type TokenSource, loadBotToken, saveBotToken, clearBotToken, redactToken, scrub,
  type TelegramTransport, type TelegramUpload, createTransport,
  networkFence, networkFenceLine, multipartOf, hashPairingCode, mintPairingCode,
} from "./telegram-api.js";

export {
  CONVERSATION_CLAIM_MS, CONVERSATION_WAIT_MAX_AGE_MS,
  PART_RETRY_MS, PART_CAP,
  type TelegramReadProjects, type TelegramConversationOptions, type BridgeReport,
  replyContextFor,
  NO_PHONE_LINK, NO_TASK_LINK, confirmedLink, proposalPreview,
  confirmedCardText, TELEGRAM_ACTION_PARITY, parityGaps,
  teamCommand, teamRequestId, PAIR_FIRST,
  telegramRequestId, mintCardTokens, splitParts,
  deliverTelegramTeam,
} from "./telegram-chat.js";

export const MAX_POLL_SECONDS = 25;
/** Minutes after which an unsent reply is considered stale. */
export const UNSENT_REPLY_MS = 2 * 60_000;
const FOLLOW_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const;
const FOLLOW_IDLE_FLOOR_MS = 1_000;
const DELIVERY_CHECK_MS = 1_000;
const PUSH_CHECK_MS = 60_000, PUSH_GIVE_UP_MS = 5 * 60_000, PUSH_RETRY_MS = 15 * 60_000, PUSH_IDLE_MS = 2_000;

export type FollowReport = {
  cycles: number;
  sent: number;
  answered: number;
  paired: number;
  ignored: number;
  problems: string[];
  statusReplies?: number;
  chatQueued?: number;
  chatAnswered?: number;
  chatRefused?: number;
  chatConfirmed?: number;
};

const TELEGRAM_COMMANDS = [
  { command: "tasks", description: "Pick a task to talk about" },
  { command: "status", description: "Recent work across your projects" },
  { command: "lead", description: "Back to the lead" },
  { command: "help", description: "What you can do here" },
];

export function keepPushedUpdate(store: Store, botId: string, body: Buffer, now: Date): { ok: true; kept: boolean } | { ok: false } {
  let raw: unknown;
  try { raw = JSON.parse(body.toString("utf8")); } catch { return { ok: false }; }
  const update = readTelegramUpdate(raw);
  if (!update.ok) {
    console.warn(`Ignoring a pushed Telegram update: ${update.issues.map(issue => issue.line).join("; ")}`);
    return { ok: true, kept: false };
  }
  const kept = store.queueTelegramUpdate(botId, update.value.update_id, JSON.stringify(raw), now);
  if (kept) wakeTelegramBridge(botId);
  return { ok: true, kept };
}

async function processConversations(
  store: Store, botId: string, transport: TelegramTransport, owner: string, clock: () => Date, report: BridgeReport,
  readProjects: TelegramReadProjects, conversation: TelegramConversationOptions, signal?: AbortSignal, only?: "turns" | "replies",
): Promise<void> {
  const chat = { answered: 0, refused: 0, problems: [] as string[] };
  await processTelegramConversations({ store, botId, transport, owner, clock, readProjects, options: conversation, report: chat, ...(signal === undefined ? {} : { signal }), ...(only === undefined ? {} : { only }) });
  if (chat.answered > 0) report.chatAnswered = (report.chatAnswered ?? 0) + chat.answered;
  if (chat.refused > 0) report.chatRefused = (report.chatRefused ?? 0) + chat.refused;
  report.problems.push(...chat.problems);
}

export async function bridgePass(
  store: Store,
  options: {
    botId: string;
    transport: TelegramTransport;
    clock?: () => Date;
    owner?: string;
    deliver?: boolean;
    readProjects?: TelegramReadProjects;
    canDeliver?: () => boolean;
    conversation?: TelegramConversationOptions;
  },
): Promise<{ ok: true; report: BridgeReport } | { ok: false; reason: "bridge-busy"; message: string }> {
  const clock = options.clock ?? (() => new Date());
  const owner = options.owner ?? randomBytes(8).toString("hex");
  const { botId, transport } = options;

  const lease = store.acquireBridgeLease(botId, owner, BRIDGE_LEASE_MS, clock());
  if (!lease.ok) {
    return {
      ok: false,
      reason: "bridge-busy",
      message: `another bridge holds the poll until ${lease.until} — one poller per bot, or taps get eaten`,
    };
  }

  const report: BridgeReport = { sent: 0, answered: 0, paired: 0, ignored: 0, backlog: false, problems: [] };
  let releaseError: Error | null = null;
  try {
    if (options.deliver !== false) {
      await deliverTelegramOutbox(store, botId, transport, owner, clock, report, options.readProjects, options.canDeliver, options.conversation?.phoneOrigin, options.conversation?.evidenceRoot);
      await deliverTelegramTeam(store, botId, transport, clock, report, options.readProjects, options.canDeliver, options.conversation?.phoneOrigin, owner);
    }
    const pushed = await drainTelegramInbox({
      store, botId, transport, clock, report,
      ...(options.readProjects === undefined ? {} : { readProjects: options.readProjects }),
      ...(options.conversation === undefined ? {} : { conversation: options.conversation }),
    }, owner, lease.generation);
    if (pushed > 0) report.pushed = pushed;
    await drainTelegramUpdates(store, botId, transport, owner, lease.generation, lease.cursor, clock, report, 0, undefined, options.readProjects, options.conversation);
    if (options.conversation !== undefined && options.readProjects !== undefined) {
      const renew = setInterval(() => { try { briefly(store, () => store.acquireBridgeLease(botId, owner, BRIDGE_LEASE_MS, clock()), 50); } catch { /* */ } }, 30_000);
      renew.unref?.();
      try {
        await processConversations(store, botId, transport, owner, clock, report, options.readProjects, options.conversation);
      } finally {
        clearInterval(renew);
      }
    }
  } finally {
    const released = await retryWriteOnBusy(store, () => store.releaseBridgeLease(botId, owner, clock()), { budgetMs: 2_000 });
    if (!released.ok) releaseError = released.error;
  }
  if (releaseError !== null) throw releaseError;
  return { ok: true, report };
}

export async function followBridge(
  store: Store,
  options: {
    botId: string;
    transport: TelegramTransport;
    signal: AbortSignal;
    clock?: () => Date;
    owner?: string;
    deliver?: boolean;
    readProjects?: TelegramReadProjects;
    canDeliver?: () => boolean;
    conversation?: TelegramConversationOptions;
    pollSeconds?: number;
    onCycle?: (report: BridgeReport) => void;
    sleep?: (ms: number) => Promise<void>;
    push?: { url: string; secret: string } | null;
    pushCheckMs?: number;
    deliveryCheckMs?: number;
    /** Tests: the pause after a poll cycle that sent and answered nothing (default FOLLOW_IDLE_FLOOR_MS, 1 s). */
    idleFloorMs?: number;
  },
): Promise<FollowReport> {
  const clock = options.clock ?? (() => new Date());
  const owner = options.owner ?? `follow-${randomBytes(8).toString("hex")}`;
  const { botId, transport, signal } = options;
  const pollSeconds = Math.max(1, Math.min(options.pollSeconds ?? MAX_POLL_SECONDS, MAX_POLL_SECONDS));

  const wait =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>(resolve => {
        const timer = setTimeout(finish, ms);
        function finish(): void {
          clearTimeout(timer);
          signal.removeEventListener("abort", finish);
          resolve();
        }
        signal.addEventListener("abort", finish, { once: true });
      }));

  const idle = (ms: number): Promise<void> => {
    if (bridgeWokenEarly.delete(botId)) return Promise.resolve();
    let wake: () => void = () => {};
    const woken = new Promise<void>(resolve => { wake = resolve; });
    const wakers = bridgeWakers.get(botId) ?? new Set<() => void>();
    bridgeWakers.set(botId, wakers);
    wakers.add(wake);
    return Promise.race([wait(ms), woken]).finally(() => {
      wakers.delete(wake);
      if (wakers.size === 0 && bridgeWakers.get(botId) === wakers) bridgeWakers.delete(botId);
    });
  };

  const total: FollowReport = { cycles: 0, sent: 0, answered: 0, paired: 0, ignored: 0, problems: [] };
  let commandsListed = false;
  let failures = 0;
  let inFlight: Promise<void> | null = null;
  const kick = (): void => {
    if (inFlight !== null || options.conversation === undefined || options.readProjects === undefined) return;
    const report: BridgeReport = { sent: 0, answered: 0, paired: 0, ignored: 0, backlog: false, problems: [] };
    inFlight = processConversations(store, botId, transport, owner, clock, report, options.readProjects, options.conversation, signal, "turns")
      .catch(error => { report.problems.push(`telegram chat: ${error instanceof Error ? error.message : String(error)}`); })
      .finally(() => {
        inFlight = null;
        if ((report.chatAnswered ?? 0) > 0) total.chatAnswered = (total.chatAnswered ?? 0) + (report.chatAnswered ?? 0);
        if ((report.chatRefused ?? 0) > 0) total.chatRefused = (total.chatRefused ?? 0) + (report.chatRefused ?? 0);
        total.problems.push(...report.problems);
        if ((report.chatAnswered ?? 0) > 0 || (report.chatRefused ?? 0) > 0 || report.problems.length > 0) options.onCycle?.(report);
      });
  };

  const push = options.push ?? null;
  const pushCheckMs = options.pushCheckMs ?? PUSH_CHECK_MS;
  let pushMode: "push" | "poll" = push === null ? "poll" : "push";
  let pushRegistered = false, pushCheckedAt = -Infinity, pushFailingSince: number | null = null, pollUntil = 0, pollNoted = false;
  const pushing = (): boolean => push !== null && pushMode === "push" && pushRegistered;
  const fallBack = (report: BridgeReport, problem: string): void => {
    pushMode = "poll"; pushRegistered = false; pushFailingSince = null; pollUntil = clock().getTime() + PUSH_RETRY_MS;
    report.problems.push(`${problem}. Asking Telegram for updates directly for now.`);
    store.setTelegramPush(botId, { url: null, problem }, clock());
  };
  const managePush = async (report: BridgeReport): Promise<void> => {
    if (push === null) {
      if (!pollNoted) { store.setTelegramPush(botId, { url: null, problem: null }, clock()); pollNoted = true; }
      return;
    }
    const now = clock().getTime();
    if (pushMode === "poll") { if (now < pollUntil) return; pushMode = "push"; pushRegistered = false; }
    if (pushRegistered && now - pushCheckedAt < pushCheckMs) return;
    pushCheckedAt = now;
    const info = await transport("getWebhookInfo", {}, signal);
    if (!info.ok) { report.problems.push(`getWebhookInfo: ${info.description ?? "failed"}`); return; }
    const hook = (info.result ?? {}) as { url?: string; pending_update_count?: number; last_error_date?: number; last_error_message?: string };
    if (hook.url !== push.url) {
      if (pushRegistered) report.problems.push(`Telegram stopped pushing to ${push.url} (${hook.url ? "another address was set" : "something switched this bot back to being asked for updates"}); set it again`);
      const set = await transport("setWebhook", { url: push.url, secret_token: push.secret, allowed_updates: ["message", "callback_query"], max_connections: 4 }, signal);
      if (!set.ok) { fallBack(report, `Telegram refused the push address ${push.url}: ${set.description ?? "failed"}`); return; }
      pushRegistered = true; pushFailingSince = null;
      store.setTelegramPush(botId, { url: push.url, problem: null }, clock());
      return;
    }
    pushRegistered = true;
    const failing = (hook.pending_update_count ?? 0) > 0 && typeof hook.last_error_date === "number" && now / 1000 - hook.last_error_date < 180;
    if (!failing) { pushFailingSince = null; store.setTelegramPush(botId, { url: push.url, problem: null }, clock()); return; }
    pushFailingSince ??= now;
    store.setTelegramPush(botId, { url: push.url, problem: `Telegram can't reach it: ${hook.last_error_message ?? "no answer"}` }, clock());
    if (now - pushFailingSince < PUSH_GIVE_UP_MS) return;
    await transport("deleteWebhook", { drop_pending_updates: false }, signal);
    fallBack(report, `Telegram couldn't reach ${push.url} (${hook.last_error_message ?? "no answer"})`);
  };

  try {
    while (!signal.aborted) {
      // Wait off-loop for SQLite's write lock so a busy database never stalls the worker event loop or kills the follower.
      if (!(await writerFree(store, 250))) {
        if (signal.aborted) break;
        await wait(FOLLOW_BACKOFF_MS[Math.min(failures, FOLLOW_BACKOFF_MS.length - 1)] as number);
        failures = Math.min(failures + 1, FOLLOW_BACKOFF_MS.length - 1);
        continue;
      }
      let lease: ReturnType<Store["acquireBridgeLease"]>;
      try {
        lease = briefly(store, () => store.acquireBridgeLease(botId, owner, BRIDGE_LEASE_MS, clock()), 50);
      } catch (error) {
        if (!isDatabaseBusy(error)) throw error;
        if (signal.aborted) break;
        await wait(FOLLOW_BACKOFF_MS[Math.min(failures, FOLLOW_BACKOFF_MS.length - 1)] as number);
        failures = Math.min(failures + 1, FOLLOW_BACKOFF_MS.length - 1);
        continue;
      }
      if (!lease.ok) {
        await wait(FOLLOW_BACKOFF_MS[Math.min(failures, FOLLOW_BACKOFF_MS.length - 1)] as number);
        failures = Math.min(failures + 1, FOLLOW_BACKOFF_MS.length - 1);
        continue;
      }
      const startedAt = Date.now();
      const report: BridgeReport = { sent: 0, answered: 0, paired: 0, ignored: 0, backlog: false, problems: [] };
      try {
        if (!commandsListed && options.conversation !== undefined) {
          commandsListed = true;
          try { await transport("setMyCommands", { commands: TELEGRAM_COMMANDS }, signal); } catch { /* */ }
          await nameTelegramBot(transport, "upgrade", signal);
        }
        await managePush(report);
        const deliveredThrough = newestNotificationIdOf(store);
        if (options.deliver !== false) {
          await deliverTelegramOutbox(store, botId, transport, owner, clock, report, options.readProjects, options.canDeliver, options.conversation?.phoneOrigin, options.conversation?.evidenceRoot);
          await deliverTelegramTeam(store, botId, transport, clock, report, options.readProjects, options.canDeliver, options.conversation?.phoneOrigin, owner);
        }
        if (options.conversation !== undefined && options.readProjects !== undefined) {
          await processConversations(store, botId, transport, owner, clock, report, options.readProjects, options.conversation, signal, "replies");
        }
        const pushed = await drainTelegramInbox({
          store, botId, transport, clock, report,
          ...(options.readProjects === undefined ? {} : { readProjects: options.readProjects }),
          ...(options.conversation === undefined ? {} : { conversation: options.conversation }),
        }, owner, lease.generation);
        if (pushed > 0) report.pushed = pushed;
        if (!pushing()) {
          const seconds = inFlight === null ? pollSeconds : 1;
          const poll = new AbortController();
          const endPoll = (): void => poll.abort();
          if (signal.aborted) poll.abort();
          else signal.addEventListener("abort", endPoll, { once: true });
          let woke = false;
          const checker = options.deliver !== false && seconds > 1
            ? setInterval(() => {
              if (woke || poll.signal.aborted) return;
              let due = false;
              try { due = telegramOutboxDue(store, botId, deliveredThrough, clock()); } catch { due = false; }
              if (!due) return;
              woke = true;
              poll.abort();
            }, options.deliveryCheckMs ?? DELIVERY_CHECK_MS)
            : null;
          (checker as { unref?: () => void } | null)?.unref?.();
          try {
            await drainTelegramUpdates(
              store, botId, transport, owner, lease.generation, lease.cursor, clock, report, seconds, poll.signal, options.readProjects, options.conversation,
              () => woke && !signal.aborted,
            );
          } finally {
            if (checker !== null) clearInterval(checker);
            signal.removeEventListener("abort", endPoll);
          }
          if (report.webhookActive === true && push === null) await transport("deleteWebhook", { drop_pending_updates: false }, signal);
        }
      } catch (error) {
        if (!isDatabaseBusy(error)) throw error;
        if (signal.aborted) break;
        await wait(FOLLOW_BACKOFF_MS[Math.min(failures, FOLLOW_BACKOFF_MS.length - 1)] as number);
        failures = Math.min(failures + 1, FOLLOW_BACKOFF_MS.length - 1);
        continue;
      }
      kick();

      total.cycles++;
      total.sent += report.sent;
      total.answered += report.answered;
      total.paired += report.paired;
      total.ignored += report.ignored;
      if (report.statusReplies !== undefined) total.statusReplies = (total.statusReplies ?? 0) + report.statusReplies;
      if (report.chatQueued !== undefined) total.chatQueued = (total.chatQueued ?? 0) + report.chatQueued;
      if (report.chatRefused !== undefined) total.chatRefused = (total.chatRefused ?? 0) + report.chatRefused;
      if (report.chatConfirmed !== undefined) total.chatConfirmed = (total.chatConfirmed ?? 0) + report.chatConfirmed;
      if (report.chatAnswered !== undefined) total.chatAnswered = (total.chatAnswered ?? 0) + report.chatAnswered;
      total.problems.push(...report.problems);
      if (report.sent > 0 || report.answered > 0 || report.paired > 0 || (report.statusReplies ?? 0) > 0 || (report.chatQueued ?? 0) > 0 || (report.chatAnswered ?? 0) > 0 || (report.chatRefused ?? 0) > 0 || (report.chatConfirmed ?? 0) > 0 || report.problems.length > 0) {
        options.onCycle?.(report);
      }

      if (report.problems.length > 0 && report.sent === 0 && report.answered === 0 && (report.chatAnswered ?? 0) === 0) {
        if (!signal.aborted) await wait(FOLLOW_BACKOFF_MS[Math.min(failures, FOLLOW_BACKOFF_MS.length - 1)] as number);
        failures = Math.min(failures + 1, FOLLOW_BACKOFF_MS.length - 1);
        continue;
      }
      failures = 0;

      const took = Date.now() - startedAt;
      const floor = pushing() ? PUSH_IDLE_MS : options.idleFloorMs ?? FOLLOW_IDLE_FLOOR_MS;
      if (!signal.aborted && report.deliveryWake !== true && report.sent === 0 && report.answered === 0 && (report.chatAnswered ?? 0) === 0 && took < floor) {
        await (pushing() ? idle(floor - took) : wait(floor - took));
      }
    }
  } finally {
    if (inFlight !== null) {
      await inFlight;
      if (options.conversation !== undefined && options.readProjects !== undefined) {
        const report: BridgeReport = { sent: 0, answered: 0, paired: 0, ignored: 0, backlog: false, problems: [] };
        await processConversations(store, botId, transport, owner, clock, report, options.readProjects, options.conversation, undefined, "replies").catch(() => {});
        if (report.chatAnswered !== undefined) total.chatAnswered = (total.chatAnswered ?? 0) + report.chatAnswered;
        total.problems.push(...report.problems);
      }
    }
    await retryWriteOnBusy(store, () => store.releaseBridgeLease(botId, owner, clock()), { budgetMs: 2_000 });
  }
  return total;
}

const bridgeWakers = new Map<string, Set<() => void>>();
const bridgeWokenEarly = new Set<string>();

function wakeTelegramBridge(botId: string): void {
  const wakers = bridgeWakers.get(botId);
  if (wakers === undefined || wakers.size === 0) { bridgeWokenEarly.add(botId); return; }
  for (const wake of wakers) wake();
}

function newestNotificationIdOf(store: Store): number {
  return Number(store.handle.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM notification").get()?.["id"] ?? 0);
}

function telegramOutboxDue(store: Store, botId: string, mark: number, now: Date): boolean {
  const approvers = [...new Set(store.liveTelegramBindings(botId).map(binding => binding.approver))];
  if (approvers.length === 0) return false;
  if (store.telegramRetryAt(botId) > now.toISOString()) return false;
  return store.handle.prepare(`SELECT 1 AS hit FROM notification WHERE id > ? AND resolved_at IS NULL
      AND (recipient IS NULL OR recipient IN (SELECT value FROM json_each(?))) LIMIT 1`).get(mark, JSON.stringify(approvers)) !== undefined;
}
