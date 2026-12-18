/**
 * Passkeys that sign a person in to the web console: every decision about them, each in one transaction with the write
 * it allows. The pages and handlers (server/passkey-sign-in.ts) hold no rule of their own.
 *
 * - A key belongs to one account at one exact address, under the account and recovery generations it was added in. A new
 *   password, an access change, a revocation or a restore moves one of them, and the key stops working.
 * - Making or removing one takes the account's password typed for that act (the caller proves it inside the same
 *   transaction); using one opens a full session and proves nothing more: no approval, no remembered password.
 * - These are never the approval passkeys (`account_passkeys`): own tables, own user handle, own address.
 */
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import type { Store, WebSessionRow } from "./store.js";
import { passwordResetRefusal } from "./store.js";
import { cleanDeviceName } from "./companion/store.js";
import { sha256, verifyAssertionResponse, verifyRegistrationResponse, type WebAuthnAssertionPayload, type WebAuthnRegistrationPayload } from "./companion/webauthn.js";

export const WEB_LOGIN_CHALLENGE_MS = 2 * 60_000;
/** Live keys one account may hold. */
export const WEB_LOGIN_KEYS_MAX = 10;
/** Sign-ins waiting at once, across everyone: past it the oldest gives way, so the table stays small. */
const WAITING_SIGN_INS_MAX = 10_000;

/** The one address a key works at: the browser's exact origin, and its host name. */
export type LoginAddress = { origin: string; rpId: string };
export type WebLoginPasskey = { credentialId: string; account: string; label: string; origin: string; rpId: string; createdAt: string; lastUsedAt: string | null };

const hashOf = (text: string): string => sha256(text).toString("hex");

/**
 * The address passkeys are offered at, or null where they aren't: the console's own public https address reached over
 * https, or `localhost` on this computer. Never an IP address (a passkey needs a name), and never from what the request
 * says about itself: the caller passes the console's own origin for the host and the proved transport.
 */
export function loginAddressOf(input: { consoleOrigin: string | null; https: boolean; fromThisComputer: boolean }): LoginAddress | null {
  if (input.consoleOrigin === null) return null;
  const url = new URL(input.consoleOrigin);
  if (url.hostname.startsWith("[") || isIP(url.hostname) !== 0) return null;
  const trusted = url.protocol === "https:" ? input.https : url.hostname === "localhost" && input.fromThisComputer;
  return trusted ? { origin: url.origin, rpId: url.hostname } : null;
}

/** The account's id inside its sign-in passkeys. Its own derivation and per address: the same id as an approval passkey
 * (derivePasskeyUserHandle) would let a browser replace that key. */
export function webLoginUserHandle(workspaceId: string, account: string, origin: string): Buffer {
  return sha256(["toolroll-web-login-user-v1", workspaceId, origin, account].join("\0"));
}

/** Whether this account may sign in with something it made itself: the same accounts whose password may be reset, and
 * only while the identity provider's settings let them use one. */
export function mayUseLoginPasskey(store: Store, account: string, passwordAllowed: (name: string) => boolean): boolean {
  return passwordResetRefusal(store, account, false) === null && passwordAllowed(account);
}

/** The account's keys that work now. */
export function liveLoginPasskeys(store: Store, account: string): WebLoginPasskey[] {
  const standing = store.accountOf(account), identity = store.workspaceIdentity();
  if (standing === null || standing.revokedAt !== null) return [];
  return store.handle.prepare(`SELECT * FROM web_login_passkey WHERE account_name = ? AND workspace_id = ? AND account_generation = ? AND recovery_generation = ? AND revoked_at IS NULL
    ORDER BY created_at DESC, credential_id`).all(account, identity.id, standing.generation, identity.recoveryGeneration).map(row => ({
    credentialId: String(row["credential_id"]), account: String(row["account_name"]), label: String(row["label"]), origin: String(row["origin"]), rpId: String(row["rp_id"]),
    createdAt: String(row["created_at"]), lastUsedAt: row["last_used_at"] == null ? null : String(row["last_used_at"]),
  }));
}

function saveChallenge(store: Store, now: Date, address: LoginAddress,
  bound: { kind: "enroll"; account: string; generation: number; sessionHash: string } | { kind: "login"; browser: string }): string {
  const challenge = randomBytes(32).toString("base64url"), identity = store.workspaceIdentity();
  store.handle.prepare("DELETE FROM web_login_challenge WHERE expires_at <= ?").run(now.toISOString());
  if (bound.kind === "login") store.handle.prepare(`DELETE FROM web_login_challenge WHERE challenge_hash IN
    (SELECT challenge_hash FROM web_login_challenge WHERE kind = 'login' ORDER BY expires_at DESC LIMIT -1 OFFSET ?)`).run(WAITING_SIGN_INS_MAX - 1);
  // One enrollment at a time in a session: starting again ends the one before.
  else store.handle.prepare("DELETE FROM web_login_challenge WHERE kind = 'enroll' AND session_hash = ?").run(bound.sessionHash);
  store.handle.prepare(`INSERT INTO web_login_challenge (challenge_hash, kind, workspace_id, recovery_generation, rp_id, origin, account_name, account_generation, session_hash, browser_hash, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(hashOf(challenge), bound.kind, identity.id, identity.recoveryGeneration, address.rpId, address.origin,
    bound.kind === "enroll" ? bound.account : null, bound.kind === "enroll" ? bound.generation : null, bound.kind === "enroll" ? bound.sessionHash : null,
    bound.kind === "login" ? hashOf(bound.browser) : null, new Date(now.getTime() + WEB_LOGIN_CHALLENGE_MS).toISOString());
  return challenge;
}

/** Spends the challenge: true once, for exactly what it was made for, before it expires. Runs inside the caller's transaction. */
function spendChallenge(store: Store, now: Date, address: LoginAddress, challenge: string,
  bound: { kind: "enroll"; account: string; generation: number; sessionHash: string } | { kind: "login"; browser: string }): boolean {
  const identity = store.workspaceIdentity();
  const who = bound.kind === "enroll" ? [bound.account, bound.generation, bound.sessionHash] : [hashOf(bound.browser)];
  return Number(store.handle.prepare(`DELETE FROM web_login_challenge WHERE challenge_hash = ? AND kind = ? AND workspace_id = ? AND recovery_generation = ? AND rp_id = ? AND origin = ? AND expires_at > ?
    AND ${bound.kind === "enroll" ? "account_name = ? AND account_generation = ? AND session_hash = ?" : "browser_hash = ?"}`)
    .run(hashOf(challenge), bound.kind, identity.id, identity.recoveryGeneration, address.rpId, address.origin, now.toISOString(), ...who).changes) === 1;
}

/** The challenge a browser signed, read from its own client data (the verifiers then hold it to this exact value). */
function signedChallenge(clientDataJSON: string): string | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(clientDataJSON, "base64url").toString("utf8"));
    const challenge = (parsed as { challenge?: unknown } | null)?.challenge;
    return typeof challenge === "string" && /^[A-Za-z0-9_-]{43}$/.test(challenge) ? challenge : null;
  } catch { return null; }
}

export type EnrollRefusal = "password" | "session" | "not-allowed" | "full";
/** The session adding a key: its account, its saved id, and the two checks only the caller can make, each read again in
 * the transaction — the password typed for this act, and that this exact session still stands. */
export type EnrollingSession = { account: string; generation: number; sessionHash: string; stands: () => boolean };

export function startEnrollment(store: Store, input: { session: EnrollingSession; address: LoginAddress; passwordTypedNow: () => boolean; passwordAllowed: (name: string) => boolean; now: Date }):
  { ok: true; challenge: string; userHandle: string; exclude: string[] } | { ok: false; reason: EnrollRefusal } {
  const { session, address, now } = input;
  return store.transact(() => {
    if (!input.passwordTypedNow()) return { ok: false as const, reason: "password" as const };
    const refusal = enrollRefusal(store, input);
    if (refusal !== null) return { ok: false as const, reason: refusal };
    return {
      ok: true as const,
      challenge: saveChallenge(store, now, address, { kind: "enroll", account: session.account, generation: session.generation, sessionHash: session.sessionHash }),
      userHandle: webLoginUserHandle(store.workspaceIdentity().id, session.account, address.origin).toString("base64url"),
      exclude: liveLoginPasskeys(store, session.account).filter(one => one.origin === address.origin).map(one => one.credentialId),
    };
  });
}

function enrollRefusal(store: Store, input: { session: EnrollingSession; passwordAllowed: (name: string) => boolean }): Exclude<EnrollRefusal, "password"> | null {
  const { session } = input;
  if (!session.stands() || store.accountOf(session.account)?.generation !== session.generation) return "session";
  if (!mayUseLoginPasskey(store, session.account, input.passwordAllowed)) return "not-allowed";
  return liveLoginPasskeys(store, session.account).length >= WEB_LOGIN_KEYS_MAX ? "full" : null;
}

export function finishEnrollment(store: Store, input: { session: EnrollingSession; address: LoginAddress; payload: WebAuthnRegistrationPayload; label: string; passwordAllowed: (name: string) => boolean; now: Date }):
  { ok: true; label: string } | { ok: false; reason: Exclude<EnrollRefusal, "password"> | "invalid" } {
  const { session, address, now } = input;
  const challenge = signedChallenge(input.payload.clientDataJSON);
  if (challenge === null) return { ok: false, reason: "invalid" };
  const made = verifyRegistrationResponse({ payload: input.payload, expectedChallenge: challenge, rpId: address.rpId, expectedOrigin: address.origin });
  if (!made.ok) return { ok: false, reason: "invalid" };
  return store.transact(() => {
    const refusal = enrollRefusal(store, input);
    if (refusal !== null) return { ok: false as const, reason: refusal };
    if (!spendChallenge(store, now, address, challenge, { kind: "enroll", account: session.account, generation: session.generation, sessionHash: session.sessionHash })) return { ok: false as const, reason: "invalid" as const };
    const identity = store.workspaceIdentity(), label = cleanDeviceName(input.label) || "Passkey"; // the device already holds it: never refused for its name
    const added = store.handle.prepare(`INSERT OR IGNORE INTO web_login_passkey (credential_id, workspace_id, account_name, user_handle, rp_id, origin, public_key_spki, sign_count, label, created_at, account_generation, recovery_generation)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(made.credentialId, identity.id, session.account, webLoginUserHandle(identity.id, session.account, address.origin).toString("base64url"),
      address.rpId, address.origin, made.publicKeySpki, made.signCount, label, now.toISOString(), session.generation, identity.recoveryGeneration);
    if (Number(added.changes) !== 1) return { ok: false as const, reason: "invalid" as const };
    store.recordAction({ at: now.toISOString(), actor: session.account, repo: null, taskId: null, runId: null, action: "sign-in passkey added", outcome: "added", source: "access", detail: `${label} · ${address.rpId}` });
    return { ok: true as const, label };
  });
}

/** A challenge for a sign-in. It says nothing about who has an account: anyone may ask. */
export function startSignIn(store: Store, input: { browser: string; address: LoginAddress; now: Date }): string {
  return store.transact(() => saveChallenge(store, input.now, input.address, { kind: "login", browser: input.browser }));
}

/** The session a right passkey opens, as it is saved: the caller gives what it knows of the browser, never who it is. */
export type OpeningSession = Omit<WebSessionRow, "account" | "role" | "generation" | "ssoAt" | "authority" | "localGeneration" | "loginPasskey">;

/**
 * A passkey sign-in. The signature is checked first; then, in one transaction, the key and its account are read again,
 * the challenge is spent, the counter moves and the session is saved. Anything wrong changes nothing and answers the
 * same: null. The session is written to the database only (never the in-memory set), so one that rolled back was never
 * anywhere; the browser's next request loads it.
 */
export function finishSignIn(store: Store, input: { browser: string; address: LoginAddress; payload: WebAuthnAssertionPayload; session: OpeningSession; passwordAllowed: (name: string) => boolean; now: Date }): { account: string } | null {
  const { address, now, payload } = input;
  const challenge = signedChallenge(payload.clientDataJSON);
  if (challenge === null) return null;
  const read = () => store.handle.prepare("SELECT * FROM web_login_passkey WHERE credential_id = ? AND revoked_at IS NULL").get(payload.credentialId);
  const key = read();
  if (key === undefined || key["origin"] !== address.origin || key["rp_id"] !== address.rpId) return null;
  const proved = verifyAssertionResponse({
    payload, expectedChallenge: challenge, expectedUserHandle: Buffer.from(String(key["user_handle"]), "base64url"),
    storedPublicKeySpki: String(key["public_key_spki"]), storedSignCount: Number(key["sign_count"]), rpId: address.rpId, expectedOrigin: address.origin,
  });
  if (!proved.ok) return null;
  const open = () => store.transact(() => {
    const identity = store.workspaceIdentity(), held = read();
    if (held === undefined || held["public_key_spki"] !== key["public_key_spki"] || held["workspace_id"] !== identity.id || held["recovery_generation"] !== identity.recoveryGeneration) return null;
    const name = String(held["account_name"]), account = store.accountOf(name);
    if (account === null || account.revokedAt !== null || account.generation !== Number(held["account_generation"]) || !mayUseLoginPasskey(store, name, input.passwordAllowed)) return null;
    if (!spendChallenge(store, now, address, challenge, { kind: "login", browser: input.browser })) return null;
    const moved = store.handle.prepare("UPDATE web_login_passkey SET sign_count = ?, last_used_at = ? WHERE credential_id = ? AND sign_count = ? AND revoked_at IS NULL")
      .run(proved.newSignCount, now.toISOString(), payload.credentialId, Number(key["sign_count"]));
    // Nothing is undone by returning here, so a counter that moved meanwhile must throw the spent challenge back too.
    if (Number(moved.changes) !== 1) throw new CounterMoved();
    store.saveWebSession({ ...input.session, account: name, role: account.role, generation: account.generation, ssoAt: null, authority: "full", localGeneration: null, loginPasskey: payload.credentialId });
    return { account: name };
  });
  try { return open(); } catch (error) { if (error instanceof CounterMoved) return null; throw error; }
}
/** Two sign-ins raced on one key: the transaction rolls back. */
class CounterMoved extends Error { constructor() { super("this passkey was used at the same moment"); } }

export function renameLoginPasskey(store: Store, account: string, credentialId: string, typed: string): "renamed" | "gone" | "unnamed" {
  const label = cleanDeviceName(typed);
  if (label === "") return "unnamed";
  return Number(store.handle.prepare("UPDATE web_login_passkey SET label = ? WHERE credential_id = ? AND account_name = ? AND revoked_at IS NULL").run(label, credentialId, account).changes) === 1 ? "renamed" : "gone";
}

/** Ends a key and every session it opened, this one included, together. The caller drops the returned sessions from memory. */
export function removeLoginPasskey(store: Store, input: { account: string; credentialId: string; passwordTypedNow: () => boolean; now: Date }):
  { ok: true; label: string; sessions: string[] } | { ok: false; reason: "password" | "gone" } {
  return store.transact(() => {
    if (!input.passwordTypedNow()) return { ok: false as const, reason: "password" as const };
    const key = store.handle.prepare("SELECT label FROM web_login_passkey WHERE credential_id = ? AND account_name = ? AND revoked_at IS NULL").get(input.credentialId, input.account);
    if (key === undefined) return { ok: false as const, reason: "gone" as const };
    const stamp = input.now.toISOString(), label = String(key["label"]);
    store.handle.prepare("UPDATE web_login_passkey SET revoked_at = ? WHERE credential_id = ? AND revoked_at IS NULL").run(stamp, input.credentialId);
    const sessions = store.handle.prepare("DELETE FROM web_session WHERE login_passkey = ? RETURNING id_hash").all(input.credentialId).map(row => String(row["id_hash"]));
    store.recordAction({ at: stamp, actor: input.account, repo: null, taskId: null, runId: null, action: "sign-in passkey removed", outcome: "removed", source: "access", detail: `${label}${sessions.length > 0 ? ` · ${sessions.length} session${sessions.length === 1 ? "" : "s"} ended` : ""}` });
    return { ok: true as const, label, sessions };
  });
}

/** ADR 0001: no key, waiting challenge or session one opened survives a restore. */
export function retireLoginPasskeysOnRestore(store: Store): number {
  const ended = Number(store.handle.prepare("DELETE FROM web_login_passkey").run().changes);
  store.handle.prepare("DELETE FROM web_login_challenge").run();
  store.handle.prepare("DELETE FROM web_session WHERE login_passkey IS NOT NULL").run();
  for (const table of ["web_login_passkey", "web_login_challenge"]) if (store.handle.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get() !== undefined) throw new Error(`ADR 0001 postcondition failed: ${table} still has rows after restore`);
  return ended;
}
