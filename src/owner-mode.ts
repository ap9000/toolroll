/**
 * Owner mode (`fast` | `secure`) and action-specific fast-owner authorization (plan-v2 §Slice B, items 1–2).
 *
 * Precedence for `ownerMode(store)`:
 * 1. Explicit saved choice in `owner_mode` (`fast` or `secure`) always wins and survives restarts, upgrades and restores.
 * 2. No saved choice:
 *    - An explicit Passwordless-off entry in `action_ledger` maps to `secure`.
 *    - Otherwise, `fast` when the install is Solo now: one active approver, and no other unrevoked accounts, pending
 *      invites, other chat identities with approver rights (or group rooms), or live external tokens (lead tokens do not
 *      count). Otherwise `secure`.
 * 3. Fail closed: anything unreadable returns `secure`.
 */
import { currentActor } from "./actor.js";
import { defaultChainOf, installModeNow } from "./install-mode.js";
import { activeRemote } from "./remote-run.js";
import { PASSWORDLESS_ACTION } from "./passwordless.js";
import { currentLocalOwner, localBindingStands, localModeOn, localOwnerInFlight, localOwnerStandsNow, type Authority } from "./local-owner.js";
import type { Store } from "./store.js";

/** Same idle (12h) and absolute (7d) bounds as server/session.ts (kept local to avoid circular server imports). */
const SESSION_IDLE_MS = 12 * 60 * 60_000;
const SESSION_ABSOLUTE_MS = 7 * 24 * 60 * 60_000;
const withinSessionLifetime = (session: { lastSeen: number; createdAt: number }, now: number): boolean =>
  now - session.lastSeen <= SESSION_IDLE_MS && now - session.createdAt <= SESSION_ABSOLUTE_MS;

export type OwnerMode = "fast" | "secure";

export const OWNER_MODE_ACTION = "owner mode changed";

export const OWNER_MODE_WARNING =
  "Agents run with your sign-ins. A task's checkout isn't a security sandbox. Choose Secure to restrict them.";

export type OwnerModeReason = "explicit" | "passwordless-off" | "solo-now" | "not-solo" | "unreadable";

export type OwnerModeRead = {
  readonly mode: OwnerMode;
  readonly explicit: boolean;
  readonly updatedBy: string | null;
  readonly updatedAt: string | null;
  readonly reason: OwnerModeReason;
};

const CHAT_IDENTITIES = "SELECT DISTINCT provider, installation, team, member FROM chat_binding WHERE revoked IS NULL";

function safeCount(store: Pick<Store, "handle">, sql: string, ...args: (string | number)[]): number {
  const n = Number(store.handle.prepare(sql).get(...args)?.["n"]);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("owner mode: unreadable count");
  return n;
}

/**
 * Whether the install is Solo now (live facts only, ignoring revoked history and lead tokens):
 * - exactly one active approver and zero other unrevoked accounts (no viewers or second approvers);
 * - zero pending (unconsumed, unrevoked, unexpired) invites;
 * - zero other live chat identities with approver rights and zero live chat groups;
 * - zero live external tokens (`kind <> 'lead'`, unrevoked and unexpired).
 */
export function soloNowForOwnerMode(store: Pick<Store, "handle">, now = new Date()): boolean {
  try {
    if (installModeNow(store).mode !== "solo") return false;
    const stamp = now.toISOString();
    const active = store.handle.prepare("SELECT name, role FROM approver WHERE revoked_at IS NULL").all();
    if (active.length !== 1 || active[0]?.["role"] !== "approver") return false;
    const owner = String(active[0]["name"]);
    if (safeCount(store, "SELECT count(*) AS n FROM invite WHERE consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?", stamp) > 0) return false;
    if (safeCount(store, `SELECT count(*) AS n FROM (${CHAT_IDENTITIES})`) > 1) return false;
    if (safeCount(store, "SELECT count(*) AS n FROM chat_binding WHERE revoked IS NULL AND approver <> ?", owner) > 0) return false;
    if (safeCount(store, "SELECT count(*) AS n FROM chat_room WHERE revoked IS NULL AND kind = 'group'") > 0) return false;
    if (safeCount(store, "SELECT count(*) AS n FROM credential WHERE revoked_at IS NULL AND kind <> 'lead' AND (expires_at IS NULL OR expires_at > ?)", stamp) > 0) return false;
    if (safeCount(store, "SELECT count(*) AS n FROM credential WHERE revoked_at IS NULL AND kind = 'lead' AND (account <> ? OR created_by <> ?)", owner, owner) > 0) return false;
    return true;
  } catch {
    return false;
  }
}

/** Read the full owner-mode state live from the store. Fail closed: anything unreadable is `secure`. */
export function ownerModeSetting(store: Pick<Store, "handle">, now = new Date()): OwnerModeRead {
  try {
    const saved = store.handle.prepare("SELECT mode, updated_by, updated_at FROM owner_mode WHERE id = 1").get();
    if (saved !== undefined) {
      const mode = saved["mode"];
      if (mode === "fast" || mode === "secure") {
        return {
          mode,
          explicit: true,
          updatedBy: typeof saved["updated_by"] === "string" ? saved["updated_by"] : null,
          updatedAt: typeof saved["updated_at"] === "string" ? saved["updated_at"] : null,
          reason: "explicit",
        };
      }
      return { mode: "secure", explicit: false, updatedBy: null, updatedAt: null, reason: "unreadable" };
    }
    const pw = store.handle.prepare(
      "SELECT outcome FROM action_ledger WHERE repo IS NULL AND task_id IS NULL AND action = ? ORDER BY id DESC LIMIT 1",
    ).get(PASSWORDLESS_ACTION);
    if (pw !== undefined && pw["outcome"] !== "on") {
      return { mode: "secure", explicit: false, updatedBy: null, updatedAt: null, reason: "passwordless-off" };
    }
    if (soloNowForOwnerMode(store, now)) {
      return { mode: "fast", explicit: false, updatedBy: null, updatedAt: null, reason: "solo-now" };
    }
    return { mode: "secure", explicit: false, updatedBy: null, updatedAt: null, reason: "not-solo" };
  } catch {
    return { mode: "secure", explicit: false, updatedBy: null, updatedAt: null, reason: "unreadable" };
  }
}

/** The one predicate every gate reads: `fast` or `secure`. Fail closed: unreadable is `secure`. */
export function ownerMode(store: Pick<Store, "handle">, now = new Date()): OwnerMode {
  return ownerModeSetting(store, now).mode;
}

/** Whether a project (or the installation it inherits from) has an explicitly configured planner row. */
export function hasExplicitPlanner(
  store: Pick<Store, "phaseConfig" | "phaseTierConfig">,
  repo: string | null = null,
): boolean {
  if (repo !== null && (store.phaseConfig(repo, "plan") !== null || store.phaseTierConfig(repo, "plan", "strong") !== null)) {
    return true;
  }
  return store.phaseConfig("installation", "plan") !== null || store.phaseTierConfig("installation", "plan", "strong") !== null;
}

/**
 * Default filing chain (plan-v2 §Slice B #7): in fast mode, a project with an explicitly configured planner defaults
 * new filings to `plan-first`; Solo's `just-code` default applies only when no planner is configured.
 */
export function defaultChainFor(
  store: Pick<Store, "handle" | "phaseConfig" | "phaseTierConfig">,
  repo: string | null = null,
  now = new Date(),
): "just-code" | "plan-first" {
  if (ownerMode(store, now) === "fast" && hasExplicitPlanner(store, repo)) return "plan-first";
  return defaultChainOf(installModeNow(store).mode);
}

/**
 * Save an explicit owner mode (`fast` or `secure`). The caller proves credential/passkey authority when switching to
 * `fast` inside the same transaction; switching to `secure` is one tap.
 */
export function setOwnerMode(
  store: Store,
  mode: OwnerMode,
  by: string,
  now: Date,
): { before: OwnerMode; after: OwnerMode; changed: boolean } {
  return store.transact(() => {
    const before = ownerModeSetting(store, now);
    const stamp = now.toISOString();
    store.handle.prepare(
      `INSERT INTO owner_mode (id, mode, updated_by, updated_at) VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET mode = excluded.mode, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    ).run(mode, by, stamp);
    const changed = !before.explicit || before.mode !== mode;
    store.recordAction({
      at: stamp,
      actor: by,
      repo: null,
      taskId: null,
      runId: null,
      action: OWNER_MODE_ACTION,
      outcome: mode,
      source: "policy",
      detail: mode === "fast"
        ? "Fast mode on: single-owner actions run without password prompts; builds get your sign-ins"
        : "Secure mode on: setup, widening and approvals require your password; builds are restricted",
    });
    store.bumpWake();
    return { before: before.mode, after: mode, changed };
  });
}

/**
 * Closed list of acts authorized by `fastOwnerMay` in fast mode (plan-v2 §Slice B #2).
 *
 * Explicitly excluded (still proof-gated):
 * - accounts, invites and tokens;
 * - turning remote access on;
 * - switching secure → fast (password or passkey, once);
 * - release approval (live, exact-action passkey on every surface).
 */
export const FAST_OWNER_ACTS = Object.freeze([
  "project-network",
  "check-access",
  "sandbox",
  "chat-approval",
  "phone-settings",
  "lead-config",
  "mode-sign",
  "models",
  "review-switch",
  "task-route",
  "check-agent",
  "accept",
  "land",
  "pr-merge",
  "direct-chat",
  "take-over",
  "local-plugin-install",
] as const);

export type FastOwnerAct = (typeof FAST_OWNER_ACTS)[number];

const FAST_OWNER_ACT_SET: ReadonlySet<string> = new Set(FAST_OWNER_ACTS);

export function isFastOwnerAct(value: unknown): value is FastOwnerAct {
  return typeof value === "string" && FAST_OWNER_ACT_SET.has(value);
}

export type FastOwnerStore = Pick<Store, "handle" | "accountOf" | "webSession" | "isInstanceOperator">;

export type FastOwnerPrincipal = {
  readonly store: FastOwnerStore;
  readonly name: string;
  readonly via: "cookie" | "bearer" | "cli" | "lead" | string;
  readonly authority?: Authority;
  readonly role?: "approver" | "viewer";
  readonly generation?: number;
  readonly localGeneration?: number | null;
  readonly sessionHash?: string | null;
  readonly createdAt?: number;
  readonly lastSeen?: number;
  readonly live?: boolean;
};

/** Build a `FastOwnerPrincipal` from an HTTP request's `Who` (and optional persisted session hash). */
export function fastPrincipalOf(
  store: FastOwnerStore,
  who: {
    readonly name: string;
    readonly via: string;
    readonly role?: "approver" | "viewer";
    readonly authority?: Authority;
    readonly generation?: number;
    readonly session?: {
      readonly authority: Authority;
      readonly generation: number;
      readonly localGeneration: number | null;
      readonly createdAt: number;
      readonly lastSeen: number;
    };
  } | null | undefined,
  sessionHash: string | null = null,
): FastOwnerPrincipal | null {
  if (who == null) return null;
  if (who.via !== "cookie" || who.session === undefined) {
    return {
      store,
      name: who.name,
      via: who.via,
      ...(who.role === undefined ? {} : { role: who.role }),
      ...(who.authority === undefined ? {} : { authority: who.authority }),
      ...(who.generation === undefined ? {} : { generation: who.generation }),
      live: false,
    };
  }
  return {
    store,
    name: who.name,
    via: "cookie",
    authority: who.session.authority,
    ...(who.role === undefined ? {} : { role: who.role }),
    generation: who.session.generation,
    localGeneration: who.session.localGeneration,
    sessionHash,
    createdAt: who.session.createdAt,
    lastSeen: who.session.lastSeen,
    live: true,
  };
}

/**
 * Action-specific authorization for fast mode (plan-v2 §Slice B #2).
 *
 * True ONLY when:
 * 1. `act` is in `FAST_OWNER_ACTS`;
 * 2. `ownerMode(store)` is `"fast"`;
 * 3. `principal` is the owner's live full browser session (loopback or Tailscale) or standing local-owner session
 *    (never a bearer token, API token, lead token, CLI command, or detached background work).
 *
 * Call inside the act's transaction so mode, account generation, and session standing are re-checked at the write.
 */
export function fastOwnerMay(act: unknown, principal: FastOwnerPrincipal | null | undefined, now = new Date()): boolean {
  if (!isFastOwnerAct(act)) return false;
  if (principal == null) return false;
  if (activeRemote() !== null || currentActor()?.lead === true) return false;
  if (principal.via !== "cookie" || principal.live === false) return false;
  if (principal.authority !== "full" && principal.authority !== "local-owner") return false;
  try {
    const { store } = principal;
    if (ownerMode(store, now) !== "fast") return false;
    const account = store.accountOf(principal.name);
    if (account === null || account.revokedAt !== null || account.role !== "approver") return false;
    if (!store.isInstanceOperator(principal.name)) return false;
    if (principal.generation !== undefined && account.generation !== principal.generation) return false;
    if (principal.createdAt !== undefined && principal.lastSeen !== undefined) {
      if (!withinSessionLifetime({ createdAt: principal.createdAt, lastSeen: principal.lastSeen }, now.getTime())) return false;
    }
    if (principal.sessionHash != null && store.webSession(principal.sessionHash) === null) return false;
    if (principal.authority === "local-owner") {
      const local = currentLocalOwner();
      if (local !== null) {
        if (local.account !== principal.name || !localOwnerInFlight(local) || !localOwnerStandsNow(store, local)) return false;
      } else {
        if (!localModeOn(store)) return false;
        const row = store.handle.prepare("SELECT owner, generation, enabled, initialized_at, changed_at FROM local_mode WHERE id = 1").get();
        if (row === undefined) return false;
        const localMode = {
          owner: String(row["owner"]),
          generation: Number(row["generation"]),
          enabled: Number(row["enabled"]) === 1,
          initializedAt: String(row["initialized_at"]),
          changedAt: String(row["changed_at"]),
        };
        if (!localBindingStands(localMode, { account: principal.name, localGeneration: principal.localGeneration ?? null })) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}
