/**
 * The engine's in-process service: what acting on the engine means for one actor, whatever surface carried the
 * request. A transport (the console's Engine API over HTTP, the paired phone over the companion's Noise channel) only
 * decodes the request, names its actor (`ActorContext`: who, through which surface, and how their standing is proved
 * again) and encodes the answer; the admission, the reads and the acts' bookkeeping are here, once.
 *
 *  - The phone's actor (`deviceActors`): Gate 1, the paired device still standing (not revoked, this recovery
 *    generation, this workspace, its account active at the generation it paired under), before AND after every read
 *    and inside every write's transaction; reads run under the account as the request actor (requestContext), so the
 *    console's ceiling and the account's projects decide what is in view; an approver's standing verified over the
 *    projects the console admits for it now. Gate 2 (the passkey) stays with each act (companion/actions.ts,
 *    companion/passkey-gate.ts), at the same points.
 *  - A write from a device (`deviceReceipts`): idempotent per tap, its key and request hash claimed and settled in the
 *    same transaction as the act; per-device and per-account minute and hour limits (`ActLimits`).
 *  - The reads the web and the phone share: a run's live window as the contract carries it (`liveWindowOf`), a family's
 *    results in view and the one asked for (`resultRunOf`).
 */
import { createHash } from "node:crypto";
import type { LiveSessionWindow } from "./contracts/engine-api.js";
import { resultRunsOf } from "./engine-reads.js";
import type { ChildWindow } from "./live-children-read.js";
import type { MainWindow } from "./live-main-read.js";
import { verifyApproverStanding, type VerifiedApprover } from "./principal.js";
import { requestContext } from "./server/request-context.js";
import type { ServerRuntime } from "./server/runtime.js";
import type { Run, Store, TaskFamily } from "./store.js";
import { TokenBucket } from "./companion/framing.js";
import type { PairedDevicePrincipal } from "./companion/daemon.js";
import { claimDeviceIdempotency, deviceAccountStands, DURABLE_RECEIPTS_PER_DEVICE, durableReceiptsOf, getDeviceIdempotency, getPairedDevice, settleDeviceIdempotency } from "./companion/store.js";

import { EngineError } from "./engine-error.js";
export { EngineError };

export function refuse(code: string, message: string): never {
  throw new EngineError(code, message);
}

/** Who is acting, through which surface, and how their standing is proved again (before and after a read, inside a
 * write). */
export interface ActorContext {
  readonly account: string;
  readonly surface: "web" | "terminal" | "phone";
  readonly kind: "person" | "device" | "local-owner";
  stands(): boolean;
}

const NOT_PAIRED = "This iPhone is no longer paired.";
export const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** The actor runtime a device needs. */
export type DeviceRuntime = Pick<ServerRuntime, "store" | "managedRepos" | "visible">;

/** The phone's actor and Gate 1, for one console. `sameWorkspace`: the principal's workspace id is this workspace's
 * too (the acts that write: work, chat). */
export function deviceActors(runtime: DeviceRuntime, { sameWorkspace = false } = {}) {
  const store: Store = runtime.store;
  /** The device and its account still stand: the same facts the daemon checks before dispatch, read again. */
  const stands = (p: PairedDevicePrincipal): boolean => {
    const device = getPairedDevice(store.handle, p.deviceId);
    const identity = store.workspaceIdentity();
    return device !== null && device.revokedAt === null && device.activatedAt !== null && device.recoveryGeneration === identity.recoveryGeneration
      && device.accountName === p.accountName && identity.recoveryGeneration === p.recoveryGeneration && (!sameWorkspace || identity.id === p.workspaceId)
      && deviceAccountStands(device, store.accountOf(p.accountName));
  };
  const admit = (p: PairedDevicePrincipal): void => { if (!stands(p)) refuse("standing_revoked", NOT_PAIRED); };
  /** Runs `work` as the device's account: the shared guards (visible, familyOf, managedRepos) read this actor. */
  const as = <T>(p: PairedDevicePrincipal, work: () => T): T => requestContext.run({ csrf: "", returnTo: "/", actor: p.accountName }, work);
  return {
    stands, admit, as,
    actor: (p: PairedDevicePrincipal): ActorContext => ({ account: p.accountName, surface: "phone", kind: "device", stands: () => stands(p) }),
    /** Runs `work` as the device's account, refused before and after. */
    guarded: async <T>(p: PairedDevicePrincipal, work: () => T | Promise<T>): Promise<T> => {
      admit(p);
      const result = await as(p, work);
      admit(p);
      return result;
    },
    /** The account as an approver over the projects the console admits for it now, or `not_approver` (`words`). */
    approver: (p: PairedDevicePrincipal, words: string): VerifiedApprover => {
      const account = store.accountOf(p.accountName);
      if (account === null || account.revokedAt !== null) return refuse("standing_revoked", NOT_PAIRED);
      if (account.role !== "approver") return refuse("not_approver", words);
      const verified = verifyApproverStanding(store, p.accountName, account.generation, as(p, () => runtime.managedRepos()), "personal");
      return verified.ok ? verified.who : refuse("not_approver", words);
    },
    /** A project the account may see now: the console's guard for the account, and the account's own projects. */
    canSee: (p: PairedDevicePrincipal, repo: string | null): boolean =>
      repo !== null && as(p, () => runtime.visible(repo)) && store.accountCanAccess(p.accountName, repo),
  };
}

/** A minute and an hour bucket per device and per account, each its own; a take takes from all four or none.
 * chat.send's numbers: per iPhone 6 a minute and 60 an hour; per account, across its phones, 10 a minute and 120 an hour. */
export const CHAT_SEND_LIMITS = { device: { perMinute: 6, perHour: 60 }, account: { perMinute: 10, perHour: 120 } } as const;
export class ActLimits {
  private readonly buckets = new Map<string, TokenBucket>();
  constructor(private readonly limits: { device: { perMinute: number; perHour: number }; account: { perMinute: number; perHour: number } }) {}
  private bucket(key: string, perMin: number, burst: number, nowMs: number): TokenBucket {
    let bucket = this.buckets.get(key);
    if (bucket === undefined) {
      if (this.buckets.size > 4_096) this.buckets.clear();
      bucket = new TokenBucket(perMin, burst, nowMs);
      this.buckets.set(key, bucket);
    }
    return bucket;
  }
  take(deviceId: string, account: string, nowMs: number): "ok" | "minute" | "hour" {
    const { device, account: person } = this.limits;
    const minute = [this.bucket(`d:m:${deviceId}`, device.perMinute, device.perMinute, nowMs), this.bucket(`a:m:${account}`, person.perMinute, person.perMinute, nowMs)];
    const hour = [this.bucket(`d:h:${deviceId}`, device.perHour / 60, device.perHour, nowMs), this.bucket(`a:h:${account}`, person.perHour / 60, person.perHour, nowMs)];
    if (minute.some(one => one.available(nowMs) < 1)) return "minute";
    if (hour.some(one => one.available(nowMs) < 1)) return "hour";
    for (const one of [...minute, ...hour]) one.take(1, nowMs);
    return "ok";
  }
}

type Stored = { kind: "ok"; value: Record<string, unknown> };

/** A device's durable receipts for its writes, in the words of the surface that keeps them. */
export function deviceReceipts(store: Store, clock: () => Date, admit: (p: PairedDevicePrincipal) => void,
  words: { conflict: string; unknown: string; full: string; claimed?: string }, committed: () => void) {
  return {
    /** Null when the key was never used; the stored answer (a replay) when it was used for this same request; refused
     * when it was used for anything else. */
    replay: (p: PairedDevicePrincipal, key: string, method: string, hash: string): Record<string, unknown> | null => {
      const row = getDeviceIdempotency(store.handle, p.deviceId, key);
      if (row === null) return null;
      if (row.method !== method || row.requestHash !== hash) return refuse("idempotency_key_conflict", words.conflict);
      if (row.state !== "completed" || row.outcomeJson === null) return refuse("outcome_unknown", words.unknown);
      return { ...(JSON.parse(row.outcomeJson) as Stored).value, replayed: true };
    },
    /** A receipt claimed, the act done and its answer settled in ONE transaction: a crash leaves all of them or none,
     * and a refusal (thrown) rolls the claim back with everything else, so the same tap may be tried again. The device
     * is re-proved inside it. Signals the act defers go out after the commit. */
    claim: (p: PairedDevicePrincipal, key: string, method: string, hash: string, act: (defer: (signal: () => void) => void) => Record<string, unknown>, ask?: () => void): Record<string, unknown> => {
      const signals: (() => void)[] = [];
      const save = () => {
        signals.length = 0;
        admit(p);
        const now = clock();
        // A new receipt only while the phone holds fewer than its cap (none is evicted, so replays keep their answer).
        if (getDeviceIdempotency(store.handle, p.deviceId, key) === null && durableReceiptsOf(store.handle, p.deviceId) >= DURABLE_RECEIPTS_PER_DEVICE) refuse("receipts_full", words.full);
        const claim = claimDeviceIdempotency(store.handle, { deviceId: p.deviceId, idempotencyKey: key, method, requestHash: hash, now });
        if (claim.status === "completed") return { ...(JSON.parse(claim.outcomeJson) as Stored).value, replayed: true };
        if (claim.status !== "claimed") return refuse(claim.status === "conflict" ? "idempotency_key_conflict" : "outcome_unknown", words.claimed ?? words.conflict);
        const value = act(signal => signals.push(signal));
        settleDeviceIdempotency(store.handle, p.deviceId, key, "completed", JSON.stringify({ kind: "ok", value } satisfies Stored), now);
        return { ...value, replayed: false };
      };
      const out = ask ? store.deciding(ask, save, () => refuse("stale_task", "The work changed. Try again.")) : store.transact(save);
      for (const signal of signals) signal();
      if (out["replayed"] !== true) committed();
      return out;
    },
  };
}

// ---- parameters (a phone's RPC params) ----

const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
export const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

export function onlyKeys(params: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(params)) if (!allowed.includes(key)) refuse("invalid_params", `unknown parameter ${key}`);
}

export function stringOf(params: Record<string, unknown>, key: string, required: boolean): string | null {
  const value = params[key];
  if (value === undefined || value === null) return required ? refuse("invalid_params", `${key} is required`) : null;
  return typeof value === "string" ? value : refuse("invalid_params", `${key} must be a string`);
}

export function idempotencyKeyOf(params: Record<string, unknown>): string {
  const key = params["idempotencyKey"];
  return typeof key === "string" && UUID.test(key) ? key.toLowerCase() : refuse("invalid_params", "idempotencyKey must be a UUID");
}

/** A positive whole id (`run`, `hold`, `incident`, `decision`), or the refusal `words`. */
export function idOf(params: Record<string, unknown>, key: string, words: string): number {
  const value = params[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : refuse("invalid_params", words);
}

// ---- reads the web and the phone share ----

/** A run's live window as the LiveSession contract carries it (null: not this computer's run). */
export function liveWindowOf(window: MainWindow | ChildWindow | null): LiveSessionWindow["window"] {
  if (window === null) return { ok: false, reason: "off" };
  return window.ok
    ? { ok: true, records: window.records, cursor: window.cursor, restarted: window.restarted, earlier: window.earlier, quarantined: window.quarantined, skipped: window.skipped, more: window.more }
    : { ok: false, reason: window.reason };
}

/** A family's results still in view (newest first) and the one asked for (the newest when none is named); null when
 * the run named isn't one of them. */
export function resultRunOf(store: Store, family: TaskFamily, runVisible: (run: Run) => boolean, run: number | null): { results: Run[]; run: Run | null } | null {
  const results = resultRunsOf(store, family).filter(runVisible);
  const chosen = run === null ? results[0] ?? null : results.find(one => one.id === run) ?? null;
  return run !== null && chosen === null ? null : { results, run: chosen };
}
