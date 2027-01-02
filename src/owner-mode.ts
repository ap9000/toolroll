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
import { INSTALL_MODE_ACTION } from "./install-mode.js";
import { activeRemote } from "./remote-run.js";
import { PASSWORDLESS_ACTION } from "./passwordless.js";
import { currentLocalOwner, localBindingStands, localModeOn, localOwnerInFlight, localOwnerStandsNow, type Authority } from "./local-owner.js";
import { withdrawLeadPlanApprovals } from "./lead-plan-approval.js";
import { isTailnetAddress, type FastOwnerTransport } from "./public-access.js";
import type { Store } from "./store.js";
import { baseStoreOf, countsWritesOf, dataVersionThisTurn, writesSoFar } from "./sqlite-telemetry.js";

/** Same idle (12h) and absolute (7d) bounds as server/session.ts (kept local to avoid circular server imports). */
const SESSION_IDLE_MS = 12 * 60 * 60_000;
const SESSION_ABSOLUTE_MS = 7 * 24 * 60 * 60_000;
const withinSessionLifetime = (session: { lastSeen: number; createdAt: number }, now: number): boolean =>
  now - session.lastSeen <= SESSION_IDLE_MS && now - session.createdAt <= SESSION_ABSOLUTE_MS;

export type OwnerMode = "fast" | "secure";

const OWNER_MODE_ACTION = "owner mode changed";

const TAILSCALE_LOGIN_ACTION = "owner tailscale login changed";

export const OWNER_MODE_WARNING =
  "Agents run with your sign-ins. A task's checkout isn't a security sandbox. Choose Secure to restrict them.";

export const OWNER_MODE_OTHER_ACCESS_WORDS = "Fast mode is off: another person has access";

type OwnerModeReason = "explicit" | "passwordless-off" | "passwordless-on" | "solo-now" | "not-solo" | "other-access" | "unreadable";

export type OwnerModeRead = {
  readonly mode: OwnerMode;
  readonly explicit: boolean;
  readonly updatedBy: string | null;
  readonly updatedAt: string | null;
  readonly reason: OwnerModeReason;
  /** The single active unrestricted install owner when live single-owner standing holds, else null. */
  readonly owner: string | null;
  /** True when another account, pending invite, other/group chat identity or external token forces Secure mode. */
  readonly otherAccess: boolean;
};

const CHAT_IDENTITIES = "SELECT DISTINCT provider, installation, team, member FROM chat_binding WHERE revoked IS NULL";
const TAILSCALE_LOGIN = /^[a-z0-9._@+-]{1,254}$/i;

function safeCount(store: Pick<Store, "handle">, sql: string, ...args: (string | number)[]): number {
  const n = Number(store.handle.prepare(sql).get(...args)?.["n"]);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("owner mode: unreadable count");
  return n;
}

/** Tailscale Serve logins the install's owner registered (`Tailscale-User-Login`). Fail-closed empty array. */
function registeredTailscaleLogins(store: Pick<Store, "handle">): string[] {
  try {
    const row = store.handle.prepare(
      "SELECT detail FROM action_ledger INDEXED BY work_completion WHERE repo IS NULL AND task_id IS NULL AND action = ? ORDER BY id DESC LIMIT 1",
    ).get(TAILSCALE_LOGIN_ACTION);
    if (row === undefined || typeof row["detail"] !== "string") return [];
    const parsed = JSON.parse(row["detail"]) as unknown;
    const raw = Array.isArray(parsed)
      ? parsed
      : parsed !== null && typeof parsed === "object" && Array.isArray((parsed as { logins?: unknown }).logins)
        ? (parsed as { logins: unknown[] }).logins
        : null;
    if (raw === null) return [];
    return [...new Set(raw
      .filter((one): one is string => typeof one === "string")
      .map(one => one.trim().toLowerCase())
      .filter(one => TAILSCALE_LOGIN.test(one)))];
  } catch {
    return [];
  }
}

/** Save the owner's registered Tailscale Serve logins (`Tailscale-User-Login`). */
export function setRegisteredTailscaleLogins(store: Store, logins: readonly string[], by: string, now: Date): string[] {
  const normalized = [...new Set(logins.map(one => one.trim().toLowerCase()).filter(one => TAILSCALE_LOGIN.test(one)))];
  store.transact(() => {
    store.recordAction({
      at: now.toISOString(),
      actor: by,
      repo: null,
      taskId: null,
      runId: null,
      action: TAILSCALE_LOGIN_ACTION,
      outcome: normalized.length === 0 ? "cleared" : "set",
      source: "policy",
      detail: JSON.stringify({ v: 1, logins: normalized }),
    });
    store.bumpWake();
  });
  return normalized;
}

/**
 * Live single-owner standing (plan-v2 §Slice B #1, Codex findings 2a & 7 — LIVE facts only, never historical Solo):
 * - exactly one unrevoked account, which is an unrestricted `approver` (the install's owner);
 * - zero pending (unconsumed, unrevoked, unexpired) invites;
 * - zero other live chat identities with approver rights (any chat binding for another approver, >1 live distinct chat
 *   identity, any unconsumed chat pairing for another approver, or any live group chat room);
 * - zero live external tokens (`kind <> 'lead'`, unrevoked and unexpired), and any live lead token belongs to and was
 *   created by the owner.
 */
export function liveInstallOwner(
  store: Pick<Store, "handle">,
  now = new Date(),
  purpose: "owner-mode" | "commands" = "owner-mode",
): { ok: true; owner: string } | { ok: false; reason: "other-access" | "unreadable" } {
  try {
    const stamp = now.toISOString();
    const active = store.handle.prepare("SELECT name, role, projects_json FROM approver WHERE revoked_at IS NULL").all();
    if (active.length !== 1 || active[0]?.["role"] !== "approver" || active[0]?.["projects_json"] != null) return { ok: false, reason: "other-access" };
    const owner = String(active[0]["name"]);
    if (safeCount(store, "SELECT count(*) AS n FROM invite WHERE consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?", stamp) > 0) return { ok: false, reason: "other-access" };
    if (safeCount(store, `SELECT count(*) AS n FROM (${CHAT_IDENTITIES})`) > 1) return { ok: false, reason: "other-access" };
    if (safeCount(store, "SELECT count(*) AS n FROM chat_binding WHERE revoked IS NULL AND approver <> ?", owner) > 0) return { ok: false, reason: "other-access" };
    if (safeCount(store, "SELECT count(*) AS n FROM chat_pair WHERE consumed IS NULL AND expires > ? AND approver <> ?", stamp, owner) > 0) return { ok: false, reason: "other-access" };
    if (safeCount(store, "SELECT count(*) AS n FROM chat_room WHERE revoked IS NULL AND kind = 'group'") > 0) return { ok: false, reason: "other-access" };
    // A token is another party's access unless it is the owner's own: on the owner's account and made by the owner
    // (their lead, their coordinator, their API tokens). Any token for or by someone else turns Fast mode off.
    if (safeCount(store, "SELECT count(*) AS n FROM credential WHERE revoked_at IS NULL AND (account IS NOT ? OR created_by IS NOT ?)", owner, owner) > 0) return { ok: false, reason: "other-access" };
    if (purpose === "commands" && store.handle.prepare(`SELECT 1 FROM credential WHERE account = ? AND kind = 'person' AND revoked_at IS NULL
      AND (expires_at IS NULL OR expires_at > ?) AND (overlap_until IS NULL OR overlap_until > ?) LIMIT 1`).get(owner, stamp, stamp)) {
      return { ok: false, reason: "other-access" };
    }
    return { ok: true, owner };
  } catch {
    return { ok: false, reason: "unreadable" };
  }
}

/**
 * Whether this install was initialized or explicitly declared as a single-owner install (`v: 2` Solo declaration from
 * `bootstrapApproverIfNone`, `initLocalMode`, `declareSoloOnUpgrade`, or `declareJustMe`). Reads ONLY the declaration's
 * existence/shape — NEVER historical `*-added` counts (live standing is proved separately by `liveInstallOwner`).
 * Existing pre-Solo server installs with no `owner_mode`, no `Passwordless: on`, and no Solo declaration stay `secure`.
 */
function hasSoloDeclaration(store: Pick<Store, "handle">): boolean {
  const row = store.handle.prepare(
    `SELECT outcome, detail FROM action_ledger INDEXED BY work_completion
     WHERE action = ? AND source = 'access' AND repo IS NULL AND task_id IS NULL AND run_id IS NULL
     ORDER BY id DESC LIMIT 1`,
  ).get(INSTALL_MODE_ACTION);
  if (row === undefined || row["outcome"] !== "solo") return false;
  try {
    const parsed = JSON.parse(String(row["detail"] ?? "null")) as Record<string, unknown> | null;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && parsed["v"] === 2;
  } catch {
    return false;
  }
}

/**
 * Read the full owner-mode state live from the store (re-evaluated live on every read, including restored backups).
 * Precedence (plan-v2 §Slice B #1, Codex findings 2a & 7):
 * 1. Fail closed on unreadable store -> `secure`.
 * 2. Explicit `owner_mode = 'secure'` -> `secure`.
 * 3. Live single-owner invariant: any second unrevoked account, pending invite, other/group chat identity or external
 *    token forces `secure` (`otherAccess: true`), EVEN WHEN `fast` or `Passwordless: on` was saved explicitly.
 * 4. Explicit `owner_mode = 'fast'` (while single-owner holds) -> `fast`.
 * 5. Backwards compatibility when no `owner_mode` row exists:
 *    - Newest `PASSWORDLESS_ACTION` `'off'` -> `secure`; `'on'` -> `fast`.
 *    - New / upgraded / declared Solo install (`hasSoloDeclaration`) + live single-owner facts -> `fast`
 *      (live facts only, never historical `person-added`/`invite-added`/`token-added`/`chat-person-added`).
 *    - Pre-Solo existing install with no declaration -> `secure` (never silently widens on upgrade).
 */
/**
 * The owner-mode reading is asked on many checks per request, and deriving it reads several tables. It is kept per
 * database connection and reused while nothing changed: any write (on a Store connection, this process's write count,
 * which costs no statement; otherwise this connection's total_changes) or a commit by another connection (data_version)
 * makes it read again, and so does a new minute (time-bound facts such as an invite or pairing expiring). Never a stale
 * answer after a write.
 */
const ownerModeCache = new WeakMap<object, { key: string; read: OwnerModeRead }>();

export function ownerModeSetting(store: Pick<Store, "handle">, now = new Date()): OwnerModeRead {
  // Keyed by the connection itself: a request's saving store wraps it anew each request.
  const handle = baseStoreOf(store).handle as unknown as object;
  // Inside a transaction a write can still roll back without moving the change counters back: never read or fill the
  // cache there (a rolled-back revocation must not leave Fast cached).
  if ((store.handle as unknown as { isTransaction?: boolean } | undefined)?.isTransaction !== false) return readOwnerModeSetting(store, now);
  const minute = Math.floor(now.getTime() / 60_000);
  let key: string | null = null;
  const base = handle;
  if (countsWritesOf(base)) {
    // A Store connection: this process's write count moves on every statement that may write, on this connection or
    // any other Store connection (no statement to read it), and the data version (once per turn) shows another
    // process's commit. The same proof work-reads.ts makes before every reuse.
    const version = dataVersionThisTurn(base as Parameters<typeof dataVersionThisTurn>[0]);
    key = version === null ? null : `w${writesSoFar()}|${version}|${minute}`;
  } else {
    try {
      const row = store.handle.prepare("SELECT total_changes() AS t, (SELECT data_version FROM pragma_data_version) AS d").get();
      key = `${String(row?.["t"])}|${String(row?.["d"])}|${minute}`;
    } catch { key = null; }
  }
  const cached = ownerModeCache.get(handle);
  if (cached !== undefined && key !== null && cached.key === key) return cached.read;
  const read = readOwnerModeSetting(store, now);
  if (key !== null) ownerModeCache.set(handle, { key, read });
  return read;
}

function readOwnerModeSetting(store: Pick<Store, "handle">, now: Date): OwnerModeRead {
  try {
    const live = liveInstallOwner(store, now);
    if (!live.ok && live.reason === "unreadable") {
      return { mode: "secure", explicit: false, updatedBy: null, updatedAt: null, reason: "unreadable", owner: null, otherAccess: false };
    }
    const saved = store.handle.prepare("SELECT mode, updated_by, updated_at FROM owner_mode WHERE id = 1").get();
    if (saved !== undefined) {
      const mode = saved["mode"];
      const updatedBy = typeof saved["updated_by"] === "string" ? saved["updated_by"] : null;
      const updatedAt = typeof saved["updated_at"] === "string" ? saved["updated_at"] : null;
      if (mode !== "fast" && mode !== "secure") {
        return { mode: "secure", explicit: false, updatedBy: null, updatedAt: null, reason: "unreadable", owner: null, otherAccess: false };
      }
      if (mode === "secure") {
        return { mode: "secure", explicit: true, updatedBy, updatedAt, reason: "explicit", owner: live.ok ? live.owner : null, otherAccess: !live.ok };
      }
      if (!live.ok) {
        return { mode: "secure", explicit: true, updatedBy, updatedAt, reason: "other-access", owner: null, otherAccess: true };
      }
      return { mode: "fast", explicit: true, updatedBy, updatedAt, reason: "explicit", owner: live.owner, otherAccess: false };
    }
    if (!live.ok) {
      return { mode: "secure", explicit: false, updatedBy: null, updatedAt: null, reason: "other-access", owner: null, otherAccess: true };
    }
    const pw = store.handle.prepare(
      "SELECT outcome FROM action_ledger INDEXED BY work_completion WHERE repo IS NULL AND task_id IS NULL AND action = ? ORDER BY id DESC LIMIT 1",
    ).get(PASSWORDLESS_ACTION);
    if (pw !== undefined) {
      if (pw["outcome"] !== "on") {
        return { mode: "secure", explicit: false, updatedBy: null, updatedAt: null, reason: "passwordless-off", owner: live.owner, otherAccess: false };
      }
      return { mode: "fast", explicit: false, updatedBy: null, updatedAt: null, reason: "passwordless-on", owner: live.owner, otherAccess: false };
    }
    if (!hasSoloDeclaration(store)) {
      return { mode: "secure", explicit: false, updatedBy: null, updatedAt: null, reason: "not-solo", owner: live.owner, otherAccess: false };
    }
    return { mode: "fast", explicit: false, updatedBy: null, updatedAt: null, reason: "solo-now", owner: live.owner, otherAccess: false };
  } catch {
    return { mode: "secure", explicit: false, updatedBy: null, updatedAt: null, reason: "unreadable", owner: null, otherAccess: false };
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
  // Only a planner chosen for THIS project counts: installation rows come from setup presets every install has, and
  // would turn every starter and sample task into a planned one.
  return repo !== null && (store.phaseConfig(repo, "plan") !== null || store.phaseTierConfig(repo, "plan", "strong") !== null);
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
  if (ownerMode(store, now) === "fast") return hasExplicitPlanner(store, repo) ? "plan-first" : "just-code";
  return "plan-first";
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
    if (mode === "secure") {
      withdrawLeadPlanApprovals(store, {
        repo: null,
        reason: "Switched to Secure mode, so this plan waits for your approval before it builds.",
        by,
        now,
      });
    }
    store.bumpWake();
    return { before: before.mode, after: mode, changed };
  });
}

/**
 * Closed list of acts authorized by `fastOwnerMay` in fast mode (plan-v2 §Slice B #2).
 *
 * Explicitly excluded (still proof-gated):
 * - accounts, invites, credentials, devices, project access and chat approvals;
 * - turning remote access on;
 * - switching secure → fast (password or passkey, once);
 * - release approval (live, exact-action passkey on every surface);
 * - turning paid fallback on (`project-fallback` covers a project's fallback agents, clearing them and turning paid
 *   fallback off; letting paid agents spend still takes a password, decided from the stored grant inside the write).
 */
export const FAST_OWNER_ACTS = Object.freeze([
  "mode-sign",
  "models",
  "project-fallback",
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

function isFastOwnerAct(value: unknown): value is FastOwnerAct {
  return typeof value === "string" && FAST_OWNER_ACT_SET.has(value);
}

export type FastOwnerStore = Pick<Store, "handle" | "accountOf" | "webSession" | "isInstanceOperator">;

export type FastOwnerPrincipal = {
  readonly store: FastOwnerStore;
  readonly name: string;
  readonly via: string;
  readonly authority?: Authority;
  readonly role?: "approver" | "viewer";
  readonly generation?: number;
  readonly localGeneration?: number | null;
  readonly sessionHash?: string | null;
  readonly createdAt?: number;
  readonly lastSeen?: number;
  readonly live?: boolean;
  /** Verified request transport (`fastTransportOf`): loopback, Tailscale Serve, direct Tailscale, or other. */
  readonly transport?: FastOwnerTransport;
};

/** Whether a classified transport is permitted for fast-owner authority right now (read live against registered logins). */
export function fastOwnerTransportAllowed(
  store: Pick<Store, "handle">,
  transport: FastOwnerTransport | null | undefined,
  authority: Authority | undefined = "full",
): boolean {
  if (transport == null) return false;
  if (transport.kind === "loopback") return true;
  if (authority === "local-owner") return false;
  if (transport.kind === "tailscale-serve") {
    return registeredTailscaleLogins(store).includes(transport.userLogin.trim().toLowerCase());
  }
  if (transport.kind === "tailscale-direct") {
    return isTailnetAddress(transport.peerAddress) && isTailnetAddress(transport.localAddress);
  }
  return false;
}

/** Build a `FastOwnerPrincipal` from an HTTP request's `Who`, persisted session hash, and verified request transport. */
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
  transport: FastOwnerTransport = { kind: "other" },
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
      transport,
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
    transport,
    live: true,
  };
}

/**
 * Action-specific authorization for fast mode (plan-v2 §Slice B #2, Codex findings 2a & 2b).
 *
 * True ONLY when:
 * 1. `act` is in `FAST_OWNER_ACTS`;
 * 2. `ownerModeSetting(store)` is `"fast"` (single live unrestricted owner, no second accounts/invites/other chat
 *    identities/external tokens);
 * 3. `principal` is THAT install owner's live full browser session over verified loopback or Tailscale (Serve with
 *    registered `Tailscale-User-Login`, or direct Tailscale peer received on a Tailscale interface) OR their standing
 *    local-owner session over loopback (never public HTTPS, LAN, a second account, a bearer token, API token, lead
 *    token, CLI command, or detached background work).
 *
 * Call inside the act's transaction so mode, owner identity, transport, account generation, and session standing are
 * re-checked at the write.
 */
export function fastOwnerMay(act: unknown, principal: FastOwnerPrincipal | null | undefined, now = new Date()): boolean {
  if (!isFastOwnerAct(act)) return false;
  if (principal == null) return false;
  if (activeRemote() !== null || currentActor()?.lead === true || currentActor()?.grok === true) return false;
  if (principal.via !== "cookie" || principal.live === false) return false;
  if (principal.authority !== "full" && principal.authority !== "local-owner") return false;
  try {
    const { store } = principal;
    if (!fastOwnerTransportAllowed(store, principal.transport, principal.authority)) return false;
    const setting = ownerModeSetting(store, now);
    if (setting.mode !== "fast" || setting.owner === null || setting.owner !== principal.name) return false;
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
