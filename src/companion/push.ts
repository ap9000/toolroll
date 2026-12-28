/**
 * Companion APNs push token storage, Noise RPC (`push.register.v1`), and
 * PresenceHold -> APNs Alert + Silent Withdrawal + Live Activity coordinator.
 *
 * Security / privacy invariants:
 * - Raw APNs device tokens and Live Activity tokens are NEVER logged or echoed back in RPC responses.
 * - Device standing (`companion_paired_device`, `recovery_generation`, `deviceAccountStands`) is
 *   re-proved on every `push.register.v1` RPC and before every outbound APNs push.
 * - Tokens are deleted automatically when a device is revoked, swept, restored (ADR 0001), or when
 *   APNs responds with `410 Unregistered` / `400 BadDeviceToken`.
 */

import { alertOpened } from "../thread-alerts.js";
import type { WorkIndexPage } from "../work-index.js";
import { phaseOf, previewLine } from "../activity-line.js";
import { runActivityOf } from "../task-activity.js";
import type { Notification, Store } from "../store.js";
import { checkProgressState, isLifecycleNotification, readNotification } from "../notification-rows.js";
import { releasePushOf, releasePromptAsked, releaseReadyObsolete } from "../release-approval.js";
import { alertLineOf } from "../push-line.js";
import {
  ApnsSender,
  isTimeSensitiveNotification,
  loadApnsConfig,
  normalizeApnsToken,
  type ApnsConfig,
  type ApnsDeliveryResult,
  type ApnsLiveActivityContentState,
  type ApnsTransport,
} from "../apns-push.js";
import { PresenceHold, type PresenceProbe } from "../presence-hold.js";
import {
  deviceAccountStands,
  getPairedDevice,
  type CompanionDb,
} from "./store.js";
import type { PairedDevicePrincipal } from "./daemon.js";

// These updates carry no stored attention class. An explicit decision or alert always wins.
const runUpdates = new Set(["run-started", "run-phase", "run-finished"]);
const routineUpdates = new Set(["check-progress", "turn-finished", ...runUpdates]);

function isRoutineUpdate(row: Notification) {
  return (row.pushClass === null || row.pushClass === "progress") && routineUpdates.has(row.kind)
    && !(row.kind === "run-finished" && isLifecycleNotification(row));
}

/** Re-read the same run at delivery, including after a presence hold. Only opted-in previews get prose. */
export function runAlertOf(store: Store, row: Notification, now: Date) {
  if (!runUpdates.has(row.kind) || (row.pushClass !== null && row.pushClass !== "progress")) return null;
  const run = row.run === null ? null : store.getRun(row.run);
  const matches = run && run.taskRef === row.taskRef && row.project !== null && store.refForId(run.taskRef)?.repo === row.project;
  const current = matches && run ? runActivityOf(store, run, now).now : undefined;
  const body = previewLine(row.kind, row.createdAt, now.getTime(), matches && run ? run.phase : null, current);
  return { body, detailedBody: current?.text ?? body };
}

function routineLine(row: Notification, now: Date) {
  if (!isRoutineUpdate(row)) return undefined;
  const checks = checkProgressState(row);
  const body = checks === "finished" ? "Checks finished" : checks === "running" ? "Checks in progress" :
    row.kind === "turn-finished" ? "Reply ready" : row.kind === "check-progress" ? "Checks updated" : previewLine(row.kind, row.createdAt, now.getTime(), null);
  return { body, url: row.taskRef === null ? "/" : `/n/${row.taskRef}` };
}

// Alert registrations have one delivery category per device. Live Activity
// registrations use the same key column for the individual activity id.
const ACTION_ALERTS = "needs-person";
export type CompanionPushTokenKind = "alert" | "liveactivity";

export interface CompanionPushTokenRow {
  onlyWhenNeeded: boolean;
  deviceId: string;
  accountName: string;
  deviceCreatedAt: string;
  tokenHex: string;
  kind: CompanionPushTokenKind;
  activityId: string;
  sandbox: boolean;
  updatedAt: string;
}

export interface CompanionPushHandlers {
  register: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown;
}

/** Max concurrent Live Activity tokens kept per paired device (oldest evicted first). */
const MAX_LIVE_ACTIVITY_TOKENS_PER_DEVICE = 8;
const ACTIVITY_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
/** Ignore notifications older than 24h when seeding APNs alerts. */
const APNS_MAX_NOTIFICATION_AGE_MS = 24 * 60 * 60 * 1000;

function rpcError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

// ---- SQLite token persistence -----------------------------------------------

function upsertCompanionPushToken(
  db: CompanionDb,
  row: {
    deviceId: string;
    tokenHex: string;
    kind: CompanionPushTokenKind;
    activityId: string;
    sandbox: boolean;
    updatedAt: string;
  },
): void {
  db.prepare(`
    INSERT INTO companion_push_token (device_id, token_hex, kind, activity_id, sandbox, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(device_id, kind, activity_id) DO UPDATE SET
      token_hex = excluded.token_hex,
      sandbox = excluded.sandbox,
      updated_at = excluded.updated_at
  `).run(row.deviceId, row.tokenHex, row.kind, row.activityId, row.sandbox ? 1 : 0, row.updatedAt);

  if (row.kind === "liveactivity") {
    const excess = db
      .prepare(`
        SELECT activity_id FROM companion_push_token
        WHERE device_id = ? AND kind = 'liveactivity'
        ORDER BY updated_at DESC, activity_id DESC
        LIMIT -1 OFFSET ?
      `)
      .all(row.deviceId, MAX_LIVE_ACTIVITY_TOKENS_PER_DEVICE) as { activity_id?: unknown }[];
    for (const stale of excess) {
      db.prepare("DELETE FROM companion_push_token WHERE device_id = ? AND kind = 'liveactivity' AND activity_id = ?").run(
        row.deviceId,
        String(stale.activity_id),
      );
    }
  }
}

function deleteCompanionPushToken(
  db: CompanionDb,
  filter: { deviceId: string; kind: CompanionPushTokenKind; activityId?: string; tokenHex?: string },
): number {
  if (filter.tokenHex !== undefined) {
    return Number(
      db.prepare("DELETE FROM companion_push_token WHERE device_id = ? AND kind = ? AND token_hex = ?")
        .run(filter.deviceId, filter.kind, filter.tokenHex).changes,
    );
  }
  if (filter.activityId !== undefined) {
    return Number(
      db.prepare("DELETE FROM companion_push_token WHERE device_id = ? AND kind = ? AND activity_id = ?")
        .run(filter.deviceId, filter.kind, filter.activityId).changes,
    );
  }
  return Number(
    db.prepare("DELETE FROM companion_push_token WHERE device_id = ? AND kind = ?")
      .run(filter.deviceId, filter.kind).changes,
  );
}

/** Auto-prune an invalidated token reported by APNs (`410 Unregistered` / `BadDeviceToken`). */
function prunePushTokenByHex(db: CompanionDb, tokenHex: string): number {
  const normalized = normalizeApnsToken(tokenHex) ?? tokenHex.trim().toLowerCase();
  return Number(db.prepare("DELETE FROM companion_push_token WHERE token_hex = ?").run(normalized).changes);
}

/** List active push tokens belonging to live, standing paired devices in this recovery generation. */
export function listActivePushTokens(
  store: Store,
  opts: { kind?: CompanionPushTokenKind; approver?: string | null } = {},
): CompanionPushTokenRow[] {
  const generation = store.workspaceIdentity().recoveryGeneration;
  const rows = (
    opts.kind === undefined
      ? store.handle.prepare(`
          SELECT t.device_id, t.token_hex, t.kind, t.activity_id, t.sandbox, t.updated_at,
                 d.account_name, d.account_generation, d.created_at AS device_created_at
          FROM companion_push_token t
          JOIN companion_paired_device d ON d.device_id = t.device_id
          WHERE d.revoked_at IS NULL AND d.activated_at IS NOT NULL AND d.recovery_generation = ?
          ORDER BY t.updated_at DESC
        `).all(generation)
      : store.handle.prepare(`
          SELECT t.device_id, t.token_hex, t.kind, t.activity_id, t.sandbox, t.updated_at,
                 d.account_name, d.account_generation, d.created_at AS device_created_at
          FROM companion_push_token t
          JOIN companion_paired_device d ON d.device_id = t.device_id
          WHERE t.kind = ? AND d.revoked_at IS NULL AND d.activated_at IS NOT NULL AND d.recovery_generation = ?
          ORDER BY t.updated_at DESC
        `).all(opts.kind, generation)
  ) as Record<string, unknown>[];

  const out: CompanionPushTokenRow[] = [];
  for (const r of rows) {
    const accountName = String(r["account_name"]);
    if (opts.approver != null && accountName !== opts.approver) continue;
    const account = store.accountOf(accountName);
    if (!deviceAccountStands({ accountGeneration: Number(r["account_generation"]) }, account)) continue;
    out.push({
      deviceId: String(r["device_id"]),
      accountName,
      deviceCreatedAt: String(r["device_created_at"]),
      tokenHex: String(r["token_hex"]),
      kind: String(r["kind"]) as CompanionPushTokenKind,
      onlyWhenNeeded: r["kind"] === "alert" && r["activity_id"] === ACTION_ALERTS,
      activityId: r["kind"] === "alert" ? "" : String(r["activity_id"]),
      sandbox: Number(r["sandbox"]) === 1,
      updatedAt: String(r["updated_at"]),
    });
  }
  return out;
}

// ---- Noise RPC handler (`push.register.v1`) ---------------------------------

export function createCompanionPush(opts: {
  store: Store;
  nowMs?: () => number;
}): CompanionPushHandlers {
  const nowMs = opts.nowMs ?? (() => Date.now());

  return {
    register: (principal, params) => opts.store.transact(() => {
      const identity = opts.store.workspaceIdentity();
      const device = getPairedDevice(opts.store.handle, principal.deviceId);
      if (
        device === null ||
        device.revokedAt !== null ||
        device.activatedAt === null ||
        device.recoveryGeneration !== identity.recoveryGeneration ||
        !deviceAccountStands(device, opts.store.accountOf(device.accountName))
      ) {
        throw rpcError("standing_revoked", "This device no longer has standing on this Mac.");
      }

      const rawAction = params["action"] ?? "register";
      if (rawAction !== "register" && rawAction !== "unregister") {
        throw rpcError("invalid_params", "action must be 'register' or 'unregister'.");
      }

      const rawKind = params["kind"];
      if (rawKind !== "alert" && rawKind !== "liveactivity") {
        throw rpcError("invalid_params", "kind must be 'alert' or 'liveactivity'.");
      }

      const rawActivityId = params["activityId"];
      let activityId = "";
      if (rawKind === "liveactivity") {
        if (rawAction === "register") {
          if (typeof rawActivityId !== "string" || !ACTIVITY_ID_PATTERN.test(rawActivityId)) {
            throw rpcError("invalid_params", "liveactivity registration requires a valid activityId.");
          }
          activityId = rawActivityId;
        } else if (rawActivityId !== undefined) {
          if (typeof rawActivityId !== "string" || !ACTIVITY_ID_PATTERN.test(rawActivityId)) {
            throw rpcError("invalid_params", "invalid activityId.");
          }
          activityId = rawActivityId;
        }
      } else if (rawActivityId !== undefined && rawActivityId !== "" && rawActivityId !== null) {
        throw rpcError("invalid_params", "alert tokens do not take an activityId.");
      }

      if (rawAction === "unregister") {
        const rawToken = params["tokenHex"];
        let tokenHex: string | undefined;
        if (rawToken !== undefined) {
          if (typeof rawToken !== "string") throw rpcError("invalid_params", "tokenHex must be a string.");
          const normalized = normalizeApnsToken(rawToken);
          if (normalized === null) throw rpcError("invalid_params", "tokenHex must be a valid hex APNs token.");
          tokenHex = normalized;
        }
        const removed = deleteCompanionPushToken(opts.store.handle, {
          deviceId: principal.deviceId,
          kind: rawKind,
          ...(rawKind === "liveactivity" && activityId !== "" ? { activityId } : {}),
          ...(tokenHex !== undefined ? { tokenHex } : {}),
        });
        return {
          ok: true,
          registered: false,
          removed,
          kind: rawKind,
          activityId: activityId === "" ? null : activityId,
        };
      }

      const rawToken = params["tokenHex"];
      if (typeof rawToken !== "string") {
        throw rpcError("invalid_params", "tokenHex is required.");
      }
      const tokenHex = normalizeApnsToken(rawToken);
      if (tokenHex === null) {
        throw rpcError("invalid_params", "tokenHex must be a valid hex APNs token.");
      }

      const rawSandbox = params["sandbox"];
      if (rawSandbox !== undefined && typeof rawSandbox !== "boolean") {
        throw rpcError("invalid_params", "sandbox must be a boolean.");
      }
      const sandbox = rawSandbox ?? false;

      const onlyWhenNeeded = rawKind === "alert" && params["onlyWhenNeeded"] === true;
      if (rawKind === "alert") deleteCompanionPushToken(opts.store.handle, { deviceId: principal.deviceId, kind: rawKind });
      upsertCompanionPushToken(opts.store.handle, {
        deviceId: principal.deviceId,
        tokenHex,
        kind: rawKind,
        activityId: onlyWhenNeeded ? ACTION_ALERTS : activityId,
        sandbox,
        updatedAt: new Date(nowMs()).toISOString(),
      });

      // Never echo raw tokenHex in RPC responses.
      return {
        ok: true,
        registered: true,
        kind: rawKind,
        activityId: activityId === "" ? null : activityId,
        sandbox,
        ...(rawKind === "alert" && onlyWhenNeeded ? { onlyWhenNeeded } : {}),
      };
    }),
  };
}

// ---- APNs + PresenceHold + Silent Withdrawal coordinator --------------------

export interface ApnsPassReport {
  sent: number;
  held: number;
  flushed: number;
  cancelled: number;
  withdrawn: number;
  pruned: number;
  failed: number;
}

interface PendingApnsAlert {
  notificationId: number;
  deviceId: string;
  tokenHex: string;
  sandbox: boolean;
  body: string;
  url: string;
  detailedTitle: string | null;
  detailedBody: string | null;
  timeSensitive: boolean;
  taskId: string | null;
}

export interface ApnsPushCoordinatorOptions {
  store: Store;
  sender?: ApnsSender;
  config?: ApnsConfig;
  transport?: ApnsTransport;
  probe?: PresenceProbe;
  idleThresholdMs?: number;
  holdWindowMs?: number;
  clock?: () => number;
}

export class ApnsPushCoordinator {
  readonly sender: ApnsSender;
  readonly presenceHold: PresenceHold<PendingApnsAlert>;
  private readonly store: Store;
  private readonly clock: () => number;
  private readonly seenPairs = new Map<string, string>();
  /** notificationId -> Map<tokenHex, { sandbox }> for alerts actually sent to APNs (eligible for withdrawal). */
  private readonly deliveredAlerts = new Map<number, Map<string, { sandbox: boolean; deviceId: string }>>();
  /** notificationId -> Set<holdKey> currently waiting in PresenceHold. */
  private readonly heldByNotification = new Map<number, Set<string>>();
  private readonly activities = new Map<string, { state: string; at: number }>();
  private prunedCounter = 0;
  private lastPassFailed = 0;

  constructor(opts: ApnsPushCoordinatorOptions) {
    this.store = opts.store;
    this.clock = opts.clock ?? (() => Date.now());

    if (opts.sender !== undefined) {
      this.sender = opts.sender;
    } else if (opts.config !== undefined) {
      this.sender = new ApnsSender({
        config: opts.config,
        ...(opts.transport === undefined ? {} : { transport: opts.transport }),
        clock: this.clock,
        onInvalidToken: tokenHex => {
          this.prunedCounter += prunePushTokenByHex(this.store.handle, tokenHex);
        },
      });
    } else {
      throw new Error("ApnsPushCoordinator requires sender or config");
    }

    this.presenceHold = new PresenceHold<PendingApnsAlert>({
      ...(opts.idleThresholdMs === undefined ? {} : { idleThresholdMs: opts.idleThresholdMs }),
      ...(opts.holdWindowMs === undefined ? {} : { holdWindowMs: opts.holdWindowMs }),
      ...(opts.probe === undefined ? {} : { probe: opts.probe }),
      clock: this.clock,
      isStillPending: item => this.isNotificationStillUnresolved(item.notificationId),
      deliver: async item => {
        await this.deliverAlert(item);
      },
    });
  }

  private isNotificationStillUnresolved(notificationId: number): boolean {
    const row = this.store.notificationById(notificationId);
    if (row === null || row.resolvedAt !== null) return false;
    if (releaseReadyObsolete(this.store, row)) return false;
    return true;
  }

  private async deliverAlert(item: PendingApnsAlert): Promise<void> {
    const { phoneNeedsCount } = await this.counts;
    const holdKey = `${item.notificationId}:${item.deviceId}:${item.tokenHex}`;
    this.heldByNotification.get(item.notificationId)?.delete(holdKey);
    if (this.heldByNotification.get(item.notificationId)?.size === 0) {
      this.heldByNotification.delete(item.notificationId);
    }

    // A held alert is re-proved at send time, not when it was queued (liveAlertToken), and the notification is still
    // one that phone's account may open: anything else drops the alert.
    const live = this.liveAlertToken(item.tokenHex, item.deviceId);
    if (live === undefined) return;
    const notif = this.store.notificationById(item.notificationId);
    if (notif === null || notif.resolvedAt !== null || alertOpened(this.store, live.accountName, notif)) return;
    if (live.onlyWhenNeeded && isRoutineUpdate(notif)) return;
    if (notif.recipient !== null && notif.recipient !== live.accountName) return;
    if (!this.store.accountCanAccess(live.accountName, notif.project) || !this.store.pingAllowed(notif, live.accountName)) return;

    const now = new Date(this.clock());
    const badge = phoneNeedsCount(this.store, live.accountName, now);
    const update = runAlertOf(this.store, notif, now);
    const res = await this.sender.sendAlert(
      item.tokenHex,
      {
        notificationId: String(item.notificationId),
        body: update?.body ?? item.body,
        detailedTitle: item.detailedTitle,
        detailedBody: update?.detailedBody ?? item.detailedBody,
        timeSensitive: item.timeSensitive,
        badge,
        url: item.url,
        taskId: item.taskId,
      },
      { sandbox: item.sandbox },
    );

    if (res.ok) {
      let sentForNotif = this.deliveredAlerts.get(item.notificationId);
      if (sentForNotif === undefined) {
        sentForNotif = new Map();
        this.deliveredAlerts.set(item.notificationId, sentForNotif);
      }
      sentForNotif.set(item.tokenHex, { sandbox: item.sandbox, deviceId: item.deviceId });
      if (alertOpened(this.store, live.accountName, notif)) await this.withdrawOpened(now, live.accountName);
    } else if (res.invalidToken) {
      // Auto-prune even if caller supplied a custom ApnsSender without an onInvalidToken hook.
      this.prunedCounter += prunePushTokenByHex(this.store.handle, item.tokenHex);
    } else {
      this.lastPassFailed += 1;
    }
  }

  /** The alert token, if it still belongs to an activated, unrevoked device of a standing account in this recovery
   * generation (and to `deviceId`, when given): every send re-proves it here, never from what was true when queued. */
  private liveAlertToken(tokenHex: string, deviceId?: string): CompanionPushTokenRow | undefined {
    return listActivePushTokens(this.store, { kind: "alert" }).find(one => one.tokenHex === tokenHex && (deviceId === undefined || one.deviceId === deviceId));
  }

  /** Loaded with the coordinator: store.ts loads this file before the Work reads those figures come from. */
  private readonly counts = import("./counts.js");

  /**
   * Cancel any held alerts for `notificationId` (zero buzz!) and send silent withdrawal pushes
   * for any APNs alert already delivered for `notificationId`.
   */
  async withdrawNotification(notificationId: number, now: Date = new Date(this.clock())): Promise<{ cancelled: number; withdrawn: number }> {
    let cancelled = 0;
    const heldKeys = this.heldByNotification.get(notificationId);
    if (heldKeys !== undefined) {
      for (const key of heldKeys) {
        if (this.presenceHold.cancel(key)) cancelled += 1;
      }
      this.heldByNotification.delete(notificationId);
    }

    let withdrawn = 0;
    const delivered = this.deliveredAlerts.get(notificationId);
    if (delivered !== undefined) {
      this.deliveredAlerts.delete(notificationId);
      const { phoneNeedsCount } = await this.counts;
      for (const [tokenHex, meta] of delivered.entries()) {
        // A phone retired since its alert was delivered gets nothing more; a standing one, its own account's badge.
        const live = this.liveAlertToken(tokenHex, meta.deviceId);
        if (live === undefined) continue;
        const res = await this.sender.sendWithdrawal(tokenHex, String(notificationId), {
          sandbox: meta.sandbox,
          badge: phoneNeedsCount(this.store, live.accountName, now),
        });
        if (res.ok) {
          withdrawn += 1;
        } else if (res.invalidToken) {
          this.prunedCounter += prunePushTokenByHex(this.store.handle, tokenHex);
        } else {
          this.lastPassFailed += 1;
        }
      }
    }

    return { cancelled, withdrawn };
  }

  private async withdrawPair(id: number, token: CompanionPushTokenRow, now: Date) {
    const { phoneNeedsCount } = await this.counts;
    const live = this.liveAlertToken(token.tokenHex, token.deviceId);
    const row = this.store.notificationById(id);
    if (!live || !row || live.accountName !== token.accountName || !this.store.accountCanAccess(live.accountName, row.project)
      || !alertOpened(this.store, live.accountName, row)) return 0;
    const result = await this.sender.sendWithdrawal(live.tokenHex, String(id), {
      sandbox: live.sandbox, badge: phoneNeedsCount(this.store, live.accountName, now),
    });
    if (result.ok) return 1;
    if (result.invalidToken) this.prunedCounter += prunePushTokenByHex(this.store.handle, live.tokenHex);
    else {
      this.lastPassFailed++;
      this.seenPairs.delete(id + ":" + live.deviceId + ":" + live.tokenHex);
    }
    return 0;
  }

  async withdrawOpened(now: Date, account?: string) {
    const tokens = listActivePushTokens(this.store, { kind: "alert", approver: account ?? null });
    const pending: Promise<number>[] = [];
    let cancelled = 0;
    for (const id of new Set([...this.heldByNotification.keys(), ...this.deliveredAlerts.keys()])) {
      const row = this.store.notificationById(id);
      if (!row || row.resolvedAt) continue;
      const held = this.heldByNotification.get(id), delivered = this.deliveredAlerts.get(id);
      for (const token of tokens) {
        const key = id + ":" + token.deviceId + ":" + token.tokenHex;
        const sent = delivered?.get(token.tokenHex)?.deviceId === token.deviceId;
        if (!held?.has(key) && !sent) continue;
        if (!alertOpened(this.store, token.accountName, row)) continue;
        if (held?.delete(key) && this.presenceHold.cancel(key)) cancelled++;
        if (sent && delivered?.delete(token.tokenHex)) pending.push(this.withdrawPair(id, token, now));
      }
      if (!held?.size) this.heldByNotification.delete(id);
      if (!delivered?.size) this.deliveredAlerts.delete(id);
    }
    return { cancelled, withdrawn: (await Promise.all(pending)).reduce((sum, one) => sum + one, 0) };
  }

  /** Spend each window on new deliveries. Keep decisions oldest first and pick the newest routine updates. */
  private eligibleAlerts(tokens: CompanionPushTokenRow[], cutoff: string, routine: boolean) {
    const limit = 64;
    const page = this.store.handle.prepare(routine
      ? `SELECT * FROM notification WHERE push_class IS NULL AND kind IN (SELECT value FROM json_each(?))
           AND resolved_at IS NULL AND created_at >= ? AND id < ? ORDER BY id DESC LIMIT ?`
      : `SELECT * FROM notification WHERE push_class IS NOT NULL
           AND resolved_at IS NULL AND created_at >= ? AND id > ? ORDER BY id ASC LIMIT ?`);
    const kinds = routine ? [JSON.stringify([...routineUpdates])] : [];
    let cursor = routine ? Number.MAX_SAFE_INTEGER : 0;
    const alerts: { notif: Notification; recipients: CompanionPushTokenRow[] }[] = [];
    while (alerts.length < limit) {
      const rows = page.all(...kinds, cutoff, cursor, limit).map(readNotification);
      for (const notif of rows) {
        cursor = notif.id;
        if (/^lead-promise:(telegram|slack|discord|teams):/.test(notif.dedupeKey)) continue;
        if (releaseReadyObsolete(this.store, notif)) continue;
        const recipients = tokens.filter(token => {
          if (notif.recipient !== null && notif.recipient !== token.accountName) return false;
          if (notif.createdAt < token.deviceCreatedAt) return false;
          const key = `${notif.id}:${token.deviceId}:${token.tokenHex}`;
          if (this.seenPairs.has(key)) return false;
          if (!this.store.accountCanAccess(token.accountName, notif.project) || !this.store.pingAllowed(notif, token.accountName)) return false;
          if (!token.onlyWhenNeeded || !isRoutineUpdate(notif)) return true;
          // Changing preferences later should not replay progress the phone chose to skip.
          this.seenPairs.set(key, notif.createdAt);
          return false;
        });
        if (recipients.length > 0) alerts.push({ notif, recipients });
        if (alerts.length === limit) break;
      }
      if (rows.length < limit) break;
    }
    return routine ? alerts.reverse() : alerts;
  }

  /**
   * Run one APNs pass:
   * 1. Withdraw / cancel any tracked notification that was resolved on Mac/Web.
   * 2. Enqueue new unresolved waiting notifications through `PresenceHold`.
   * 3. Flush due held alerts (Mac locked, idle >= 5m, or hold window elapsed).
   */
  async pass(now: Date = new Date(this.clock())): Promise<ApnsPassReport> {
    const prunedBefore = this.prunedCounter;
    this.lastPassFailed = 0;
    const report: ApnsPassReport = {
      sent: 0,
      held: 0,
      flushed: 0,
      cancelled: 0,
      withdrawn: 0,
      pruned: 0,
      failed: 0,
    };

    if (this.store.isDemo()) return report;

    this.store.resolveObsoletePhoneAsks(now);

    const opened = await this.withdrawOpened(now);
    report.cancelled += opened.cancelled;
    report.withdrawn += opened.withdrawn;
    // 1. Check tracked notifications for resolution -> cancel held (zero buzz) or send silent withdrawal!
    const trackedIds = new Set<number>([
      ...this.heldByNotification.keys(),
      ...this.deliveredAlerts.keys(),
    ]);
    for (const id of trackedIds) {
      if (!this.isNotificationStillUnresolved(id)) {
        const out = await this.withdrawNotification(id, now);
        report.cancelled += out.cancelled;
        report.withdrawn += out.withdrawn;
      }
    }

    // 2. Discover new eligible unresolved notifications for active companion alert tokens.
    const tokens = listActivePushTokens(this.store, { kind: "alert" });
    const cutoffIso = new Date(now.getTime() - APNS_MAX_NOTIFICATION_AGE_MS).toISOString();
    if (tokens.length > 0) {
      const rows = this.eligibleAlerts(tokens, cutoffIso, false);
      rows.push(...this.eligibleAlerts(tokens, cutoffIso, true));

      for (const { notif, recipients } of rows) {
        const release = releasePushOf(this.store, notif);
        const line = routineLine(notif, now) ?? alertLineOf(notif.pushClass === null ? { ...notif, pushClass: "attention" } : notif, release);
        const timeSensitive = isTimeSensitiveNotification({
          pushClass: release !== null ? "release" : notif.pushClass,
          kind: notif.kind,
        });

        for (const token of recipients) {
          const pairKey = `${notif.id}:${token.deviceId}:${token.tokenHex}`;
          if (this.seenPairs.has(pairKey)) continue;
          this.seenPairs.set(pairKey, notif.createdAt);

          // After restart there is no delivery ledger. A silent removal is harmless on a phone that missed the alert.
          if (alertOpened(this.store, token.accountName, notif)) {
            report.withdrawn += await this.withdrawPair(notif.id, token, now);
            continue;
          }
          const pending: PendingApnsAlert = {
            notificationId: notif.id,
            deviceId: token.deviceId,
            tokenHex: token.tokenHex,
            sandbox: token.sandbox,
            body: line.body,
            url: line.url,
            detailedTitle: notif.subject,
            detailedBody: notif.body,
            timeSensitive,
            taskId: notif.taskId,
          };

          if (releasePromptAsked(notif)) {
            await this.deliverAlert(pending);
            report.sent += 1;
            continue;
          }
          const outcome = await this.presenceHold.enqueue(pairKey, pending);
          if (outcome === "sent") {
            report.sent += 1;
          } else if (outcome === "held") {
            report.held += 1;
            let keys = this.heldByNotification.get(notif.id);
            if (keys === undefined) {
              keys = new Set();
              this.heldByNotification.set(notif.id, keys);
            }
            keys.add(pairKey);
          }
        }
      }
    }

    // 3. Flush due held alerts (Mac locked / idle >= threshold / hold window expired).
    const tick = await this.presenceHold.tick();
    report.flushed += tick.flushed.length;
    report.cancelled += tick.cancelled.length;

    // Paging can revisit every row in the discovery window. Never evict a pair while it is still eligible.
    for (const [key, created] of this.seenPairs) if (created < cutoffIso) this.seenPairs.delete(key);

    report.pruned = this.prunedCounter - prunedBefore;
    report.failed = this.lastPassFailed;
    return report;
  }

  /** The console supplies Work as this phone's account, including its project limits.
   * The titles preference lives on the phone. Send only counts, a task link and fixed status words. */
  async syncLiveActivities(read: (name: string) => { page: WorkIndexPage; other: number } | null): Promise<void> {
    if (this.store.isDemo()) return;
    const { groupedNeeds } = await this.counts;
    const tokens = listActivePushTokens(this.store, { kind: "liveactivity" });
    for (const key of this.activities.keys()) {
      if (!tokens.some(t => t.tokenHex === key)) this.activities.delete(key);
    }
    for (const token of tokens) {
      const { accountName, tokenHex } = token;
      const work = read(accountName);
      if (!work) return;
      const { page, other } = work;
      const asking = groupedNeeds(this.store, accountName, page, new Date(this.clock()));
      const needsCount = asking.count + other;
      const runningCount = page.totals.running;
      const top = page.items[0];
      const topNeedsYou = asking.top !== null || (top?.status.views.includes("needs-you") ?? false);
      const run = top?.liveRunId == null ? null : this.store.getRun(top.liveRunId);
      const active = needsCount > 0 || runningCount > 0;
      const state = {
        needsCount, runningCount, runningMore: false, topNeedsYou,
        topTaskId: asking.top ?? (topNeedsYou || run ? top?.rootId ?? null : null),
        topStatus: topNeedsYou ? "Needs you" : run ? phaseOf(run.phase)?.live ?? "Running" : null,
        workspaceLabel: "Your Mac", topTitle: null,
      };
      const now = this.clock();
      const fingerprint = JSON.stringify(state);
      const last = this.activities.get(tokenHex);
      // Refresh long phases before the phone's 15-minute stale mark. Retry failures on the next pass.
      if (last?.state === fingerprint && now - last.at < 10 * 60_000) continue;
      const result = await this.pushLiveActivityUpdate({ ...state, updatedAt: new Date(now) }, {
        approver: accountName, target: token,
        ...(active ? { staleDateSec: now / 1000 + 900 } : { event: "end", dismissalDateSec: now / 1000 }),
      });
      if (!result.sent) continue;
      if (active) this.activities.set(tokenHex, { state: fingerprint, at: now });
      else deleteCompanionPushToken(this.store.handle, token);
    }
  }

  /** Push a remote Live Activity update (or end event) to every active registered Live Activity token. */
  async pushLiveActivityUpdate(
    contentState: ApnsLiveActivityContentState,
    opts: { event?: "update" | "end"; staleDateSec?: number; dismissalDateSec?: number; approver?: string | null; target?: CompanionPushTokenRow } = {},
  ): Promise<{ sent: number; pruned: number; failed: number; results: ApnsDeliveryResult[] }> {
    const tokens = listActivePushTokens(this.store, {
      kind: "liveactivity",
      ...(opts.approver === undefined ? {} : { approver: opts.approver }),
    });
    const prunedBefore = this.prunedCounter;
    let sent = 0;
    let failed = 0;
    const results: ApnsDeliveryResult[] = [];

    for (const token of tokens) {
      // Re-prove this exact registration after any earlier asynchronous send.
      const target = opts.target;
      if (target && (target.deviceId !== token.deviceId || target.activityId !== token.activityId || target.tokenHex !== token.tokenHex)) continue;
      const res = await this.sender.sendLiveActivity(
        token.tokenHex,
        {
          event: opts.event ?? "update",
          contentState,
          ...(opts.staleDateSec === undefined ? {} : { staleDateSec: opts.staleDateSec }),
          ...(opts.dismissalDateSec === undefined ? {} : { dismissalDateSec: opts.dismissalDateSec }),
        },
        { sandbox: token.sandbox },
      );
      results.push(res);
      if (res.ok) {
        sent += 1;
      } else if (res.invalidToken) {
        this.prunedCounter += prunePushTokenByHex(this.store.handle, token.tokenHex);
      } else {
        failed += 1;
      }
    }

    return { sent, pruned: this.prunedCounter - prunedBefore, failed, results };
  }

  close(): void {
    this.presenceHold.clear();
    this.sender.close();
  }
}

// ---- Per-store coordinator registry for pushPass & immediate withdrawals ----

const storeCoordinators = new WeakMap<Store, ApnsPushCoordinator>();

/** Register an explicit coordinator on a store (useful for tests or custom server wiring). */
export function setStoreApnsCoordinator(store: Store, coordinator: ApnsPushCoordinator | null): void {
  if (coordinator === null) {
    storeCoordinators.delete(store);
  } else {
    storeCoordinators.set(store, coordinator);
  }
}

/** Whether this Mac can send iPhone alerts at all: a sender is running, or its key is in place. */
export function canSendApns(store: Store, configDir?: string): boolean {
  return storeCoordinators.has(store) || loadApnsConfig(configDir === undefined ? {} : { configDir }) !== null;
}

/** Retrieve the active APNs coordinator for a store, auto-creating one if APNs config is available. */
export function getOrCreateStoreApnsCoordinator(
  store: Store,
  opts: { configDir?: string; clock?: () => number } = {},
): ApnsPushCoordinator | null {
  const existing = storeCoordinators.get(store);
  if (existing !== undefined) return existing;

  const config = loadApnsConfig({ ...(opts.configDir === undefined ? {} : { configDir: opts.configDir }) });
  if (config === null) return null;

  const coordinator = new ApnsPushCoordinator({
    store,
    config,
    ...(opts.clock === undefined ? {} : { clock: opts.clock }),
  });
  storeCoordinators.set(store, coordinator);
  return coordinator;
}

/**
 * Trigger immediate APNs cancellation / silent withdrawal when notifications are resolved on Mac/Web.
 * Safe no-op if no APNs coordinator is active for this store.
 */
export function triggerApnsWithdrawalsForStore(store: Store, notificationIds: readonly number[], now: Date = new Date()): void {
  const coordinator = storeCoordinators.get(store);
  if (coordinator === undefined || notificationIds.length === 0) return;
  for (const id of notificationIds) {
    void coordinator.withdrawNotification(id, now).catch(() => {
      // Best-effort immediate withdrawal; next pushPass tick retries if needed.
    });
  }
}

export function triggerOpenedAlerts(store: Store, account: string, now: Date) {
  void storeCoordinators.get(store)?.withdrawOpened(now, account).catch(() => {});
}
