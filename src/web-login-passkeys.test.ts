/** Sign-in passkeys (web-login-passkeys.ts): each rule gets a try at getting around it, against a real database. */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { V232_SHAPE_SHA256, v232Schema } from "../test/schema-history.js";
import { assertionPayload, registrationPayload, simulatedPasskey, type SimulatedPasskey } from "../test/webauthn-test-support.js";
import { listActiveAccountPasskeys } from "./companion/store.js";
import { derivePasskeyUserHandle } from "./companion/webauthn.js";
import { retireRestoredAuthority } from "./restore-retirement.js";
import { addApprover, hashPassword } from "./scope.js";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { openStore, resetAccountPassword, type Database, type Store } from "./store.js";
import { finishEnrollment, finishSignIn, liveLoginPasskeys, loginAddressOf, removeLoginPasskey, renameLoginPasskey, startEnrollment, startSignIn, WEB_LOGIN_CHALLENGE_MS, WEB_LOGIN_KEYS_MAX,
  webLoginUserHandle, type EnrollingSession, type LoginAddress } from "./web-login-passkeys.js";

const NOW = new Date("2026-12-18T09:00:00.000Z");
const later = (ms: number) => new Date(NOW.getTime() + ms);
const HERE: LoginAddress = { rpId: "console.example.com", origin: "https://console.example.com:8443" };
const ELSEWHERE: LoginAddress = { rpId: "other.example.com", origin: "https://other.example.com" };
const yes = () => true, no = () => false;

let store: Store;
beforeEach(() => { store = openStore(":memory:"); expect(addApprover(store, "alex", NOW, undefined, undefined, {}, "alex-password").ok).toBe(true); });
afterEach(() => { vi.restoreAllMocks(); store.close(); });

const session = (account = "alex", over: Partial<EnrollingSession> = {}): EnrollingSession => ({ account, generation: store.accountOf(account)!.generation, sessionHash: "a".repeat(64), stands: yes, ...over });
function enroll(key: SimulatedPasskey = simulatedPasskey(), account = "alex", address = HERE): SimulatedPasskey {
  const started = startEnrollment(store, { session: session(account), address, passwordTypedNow: yes, passwordAllowed: yes, now: NOW });
  if (!started.ok) throw new Error(started.reason);
  expect(finishEnrollment(store, { session: session(account), address, payload: registrationPayload(key, started.challenge, address), label: "Laptop", passwordAllowed: yes, now: NOW })).toEqual({ ok: true, label: "Laptop" });
  return key;
}
const handle = (account = "alex", address = HERE) => webLoginUserHandle(store.workspaceIdentity().id, account, address.origin);
let opened = 0;
const opening = () => ({ idHash: (++opened).toString(16).padStart(64, "0"), csrf: "c", createdAt: NOW.getTime(), lastSeen: NOW.getTime(), project: null, projectRevision: 1, agent: null, address: null, keyEpoch: null, keyHash: null });
type Try = { browser?: string; address?: LoginAddress; now?: Date; passwordAllowed?: (name: string) => boolean; payload?: ReturnType<typeof assertionPayload> };
const signIn = (key: SimulatedPasskey, over: Try = {}) => {
  const challenge = startSignIn(store, { browser: "browser-1", address: HERE, now: NOW });
  return finishSignIn(store, { browser: "browser-1", address: HERE, payload: assertionPayload(key, challenge, handle(), true, HERE), session: opening(), passwordAllowed: yes, now: NOW, ...over });
};
const sessions = () => store.webSessions("alex").length;

describe("the address", () => {
  test("only the console's own https name over https, or localhost on this computer", () => {
    const at = (consoleOrigin: string | null, https: boolean, fromThisComputer: boolean) => loginAddressOf({ consoleOrigin, https, fromThisComputer });
    expect(at("https://console.example.com:8443", true, false)).toEqual(HERE);
    expect(at("http://localhost:4180", false, true)).toEqual({ origin: "http://localhost:4180", rpId: "localhost" });
    expect(at("https://console.example.com:8443", false, true)).toBeNull();
    expect(at("http://localhost:4180", true, false)).toBeNull();
    expect(at("http://127.0.0.1:4180", false, true)).toBeNull();
    expect(at("http://[::1]:4180", false, true)).toBeNull();
    expect(at("https://192.168.1.4", true, false)).toBeNull();
    expect(at(null, true, true)).toBeNull();
  });
  test("a toolroll.dev name stays exact, and the user handle is never the approval passkey's", () => {
    expect(loginAddressOf({ consoleOrigin: "https://app.toolroll.dev", https: true, fromThisComputer: false })!.rpId).toBe("app.toolroll.dev");
    expect(handle().equals(derivePasskeyUserHandle(store.workspaceIdentity().id, "alex"))).toBe(false);
    expect(handle().equals(handle("alex", ELSEWHERE))).toBe(false);
  });
});

describe("adding", () => {
  const start = (over: object = {}) => startEnrollment(store, { session: session(), address: HERE, passwordTypedNow: yes, passwordAllowed: yes, now: NOW, ...over });
  const finish = (challenge: string, over: object = {}) => finishEnrollment(store, { session: session(), address: HERE, payload: registrationPayload(simulatedPasskey(), challenge, HERE), label: "Laptop", passwordAllowed: yes, now: NOW, ...over });
  const challengeOf = () => { const started = start(); if (!started.ok) throw new Error(started.reason); return started.challenge; };

  test("needs the password typed for it, and leaves nothing behind without one", () => {
    expect(start({ passwordTypedNow: no })).toEqual({ ok: false, reason: "password" });
    expect(store.handle.prepare("SELECT count(*) AS n FROM web_login_challenge").get()!["n"]).toBe(0);
  });
  test("is refused for an identity-provider account, one with no password, and one the provider's settings keep from passwords", () => {
    expect(start({ passwordAllowed: no })).toEqual({ ok: false, reason: "not-allowed" });
    store.handle.prepare("UPDATE approver SET credential_hash = 'sso-only$x' WHERE name = 'alex'").run();
    expect(start()).toEqual({ ok: false, reason: "not-allowed" });
    store.handle.prepare("UPDATE approver SET credential_hash = ?, password_set = 0 WHERE name = 'alex'").run(hashPassword("x-password"));
    expect(start()).toEqual({ ok: false, reason: "not-allowed" });
  });
  test("a challenge works once, for this session, address and account, for two minutes", () => {
    const one = challengeOf();
    expect(finish(one, { session: session("alex", { sessionHash: "b".repeat(64) }) })).toEqual({ ok: false, reason: "invalid" });
    expect(finish(one, { address: ELSEWHERE, payload: registrationPayload(simulatedPasskey(), one, ELSEWHERE) })).toEqual({ ok: false, reason: "invalid" });
    expect(finish(one, { now: later(WEB_LOGIN_CHALLENGE_MS) })).toEqual({ ok: false, reason: "invalid" });
    expect(finish(one).ok).toBe(true);
    expect(finish(one)).toEqual({ ok: false, reason: "invalid" });
  });
  test("is refused when the session ended or the password changed between the two steps", () => {
    const one = challengeOf(), before = session();
    expect(finish(one, { session: session("alex", { stands: no }) })).toEqual({ ok: false, reason: "session" });
    expect(resetAccountPassword(store, "alex", hashPassword("another-password"), before.generation, false, NOW).ok).toBe(true);
    expect(finish(one, { session: before })).toEqual({ ok: false, reason: "session" });
    expect(finish(one)).toEqual({ ok: false, reason: "invalid" });
    expect(liveLoginPasskeys(store, "alex")).toEqual([]);
  });
  test("a sign-in's challenge can't add a key, nor an enrollment's sign in", () => {
    expect(finish(startSignIn(store, { browser: "browser-1", address: HERE, now: NOW }))).toEqual({ ok: false, reason: "invalid" });
    const key = enroll();
    expect(signIn(key, { payload: assertionPayload(key, challengeOf(), handle(), true, HERE) })).toBeNull();
  });
  test("holds ten live keys; ones from before a password change count for nothing", () => {
    for (let i = 0; i < WEB_LOGIN_KEYS_MAX; i += 1) enroll();
    expect(start()).toEqual({ ok: false, reason: "full" });
    expect(resetAccountPassword(store, "alex", hashPassword("another-password"), session().generation, false, NOW).ok).toBe(true);
    expect(start()).toMatchObject({ ok: true, exclude: [] });
  });
});

describe("signing in", () => {
  test("opens a full session that names its passkey, and proves no password", () => {
    const key = enroll();
    expect(signIn(key)).toEqual({ account: "alex" });
    expect(store.webSessions("alex")).toMatchObject([{ account: "alex", role: "approver", authority: "full", loginPasskey: key.credentialId, ssoAt: null }]);
    expect(liveLoginPasskeys(store, "alex")[0]!.lastUsedAt).toBe(NOW.toISOString());
  });
  test("the same answer can't be used twice", () => {
    const key = enroll(), challenge = startSignIn(store, { browser: "browser-1", address: HERE, now: NOW }), payload = assertionPayload(key, challenge, handle(), true, HERE);
    expect(signIn(key, { payload })).toEqual({ account: "alex" });
    expect(signIn(key, { payload })).toBeNull();
    expect(sessions()).toBe(1);
  });
  test("is refused from another browser, at another address, too late, without Face ID or a PIN, or by another key", () => {
    const key = enroll(), stranger = simulatedPasskey();
    const asked = () => startSignIn(store, { browser: "browser-1", address: HERE, now: NOW });
    expect(signIn(key, { browser: "browser-2" })).toBeNull();
    expect(signIn(key, { address: ELSEWHERE })).toBeNull();
    expect(signIn(key, { payload: assertionPayload(key, asked(), handle(), true, ELSEWHERE) })).toBeNull();
    expect(signIn(key, { payload: assertionPayload(key, asked(), handle(), true, { rpId: HERE.rpId, origin: ELSEWHERE.origin }) })).toBeNull();
    expect(signIn(key, { now: later(WEB_LOGIN_CHALLENGE_MS) })).toBeNull();
    expect(signIn(key, { payload: assertionPayload(key, asked(), handle(), false, HERE) })).toBeNull();
    expect(signIn(key, { payload: assertionPayload(key, asked(), handle("sam"), true, HERE) })).toBeNull();
    // A key added here, against a real challenge from another address this console might answer at.
    const there = startSignIn(store, { browser: "browser-1", address: ELSEWHERE, now: NOW });
    expect(signIn(key, { address: ELSEWHERE, payload: assertionPayload(key, there, handle(), true, ELSEWHERE) })).toBeNull();
    expect(signIn(stranger)).toBeNull();
    expect(signIn(key, { payload: assertionPayload({ ...stranger, credentialId: key.credentialId }, asked(), handle(), true, HERE) })).toBeNull();
    expect(sessions()).toBe(0);
  });
  test("a counter that goes back, or moved at the same moment, is refused and spends nothing", () => {
    const key = enroll(), asked = () => startSignIn(store, { browser: "browser-1", address: HERE, now: NOW });
    expect(signIn(key, { payload: assertionPayload(key, asked(), handle(), true, HERE, 5) })).toEqual({ account: "alex" });
    expect(signIn(key, { payload: assertionPayload(key, asked(), handle(), true, HERE, 5) })).toBeNull();
    const payload = assertionPayload(key, asked(), handle(), true, HERE, 6), transact = store.transact.bind(store);
    // Another sign-in lands between the signature check and this one's transaction.
    vi.spyOn(store, "transact").mockImplementationOnce((run: () => unknown) => { store.handle.prepare("UPDATE web_login_passkey SET sign_count = 9").run(); return transact(run as never); });
    const before = sessions();
    expect(finishSignIn(store, { browser: "browser-1", address: HERE, payload, session: opening(), passwordAllowed: yes, now: NOW })).toBeNull();
    expect(sessions()).toBe(before);
    store.handle.prepare("UPDATE web_login_passkey SET sign_count = 5").run();
    expect(signIn(key, { payload })).toEqual({ account: "alex" });
  });
  test("a session that can't be saved undoes the whole sign-in", () => {
    const key = enroll(), challenge = startSignIn(store, { browser: "browser-1", address: HERE, now: NOW }), payload = assertionPayload(key, challenge, handle(), true, HERE, 1);
    vi.spyOn(store, "saveWebSession").mockImplementationOnce(() => { throw new Error("disk full"); });
    expect(() => signIn(key, { payload })).toThrow("disk full");
    expect(liveLoginPasskeys(store, "alex")[0]!.lastUsedAt).toBeNull();
    expect(signIn(key, { payload })).toEqual({ account: "alex" });
  });
  test("stops when the account's password changes, it is revoked, or the provider's settings stop passwords", () => {
    const key = enroll();
    expect(signIn(key, { passwordAllowed: no })).toBeNull();
    // Each generation is held on its own, not only through the retirement below.
    store.handle.prepare("UPDATE approver SET generation = generation + 1 WHERE name = 'alex'").run();
    expect(signIn(key)).toBeNull();
    store.handle.prepare("UPDATE approver SET generation = generation - 1 WHERE name = 'alex'").run();
    store.handle.prepare("UPDATE approver SET revoked_at = ? WHERE name = 'alex'").run(NOW.toISOString());
    expect(signIn(key)).toBeNull();
    store.handle.prepare("UPDATE approver SET revoked_at = NULL WHERE name = 'alex'").run();
    expect(signIn(key)).toEqual({ account: "alex" });
    expect(resetAccountPassword(store, "alex", hashPassword("another-password"), session().generation, false, NOW).ok).toBe(true);
    expect(store.handle.prepare("SELECT revoked_at FROM web_login_passkey").get()!["revoked_at"]).toBe(NOW.toISOString());
    expect(signIn(key)).toBeNull();
    expect(sessions()).toBe(0);
  });
  test("waiting sign-ins stay bounded", () => {
    startSignIn(store, { browser: "first", address: HERE, now: NOW });
    const columns = "kind, workspace_id, recovery_generation, rp_id, origin, browser_hash, expires_at";
    store.handle.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10005)
      INSERT INTO web_login_challenge (challenge_hash, ${columns}) SELECT 'made-' || i, ${columns} FROM web_login_challenge, n`).run();
    startSignIn(store, { browser: "last", address: HERE, now: later(1) });
    expect(store.handle.prepare("SELECT count(*) AS n FROM web_login_challenge").get()!["n"]).toBe(10_000);
    startSignIn(store, { browser: "b", address: HERE, now: later(WEB_LOGIN_CHALLENGE_MS + 1) });
    expect(store.handle.prepare("SELECT count(*) AS n FROM web_login_challenge").get()!["n"]).toBe(1);
  });
});

describe("removing, renaming and what a key is not", () => {
  test("removing needs the password, ends every session the key opened, and leaves the others", () => {
    const key = enroll(), other = enroll();
    signIn(key); signIn(key); signIn(other);
    const remove = (over: object = {}) => removeLoginPasskey(store, { account: "alex", credentialId: key.credentialId, passwordTypedNow: yes, now: NOW, ...over });
    expect(remove({ passwordTypedNow: no })).toEqual({ ok: false, reason: "password" });
    expect(sessions()).toBe(3);
    const removed = remove();
    expect(removed.ok && removed.sessions.length).toBe(2);
    expect(store.webSessions("alex").map(one => one.loginPasskey)).toEqual([other.credentialId]);
    expect(signIn(key)).toBeNull();
    expect(remove()).toEqual({ ok: false, reason: "gone" });
  });
  test("nobody renames or removes someone else's", () => {
    const key = enroll();
    expect(renameLoginPasskey(store, "sam", key.credentialId, "Mine")).toBe("gone");
    expect(removeLoginPasskey(store, { account: "sam", credentialId: key.credentialId, passwordTypedNow: yes, now: NOW })).toEqual({ ok: false, reason: "gone" });
    expect(renameLoginPasskey(store, "alex", key.credentialId, "Desk")).toBe("renamed");
    expect(liveLoginPasskeys(store, "alex")[0]!.label).toBe("Desk");
  });
  test("it is never an approval passkey", () => {
    enroll();
    const identity = store.workspaceIdentity();
    expect(listActiveAccountPasskeys(store.handle, identity.id, "alex", identity.recoveryGeneration)).toEqual([]);
  });
  test("a restore leaves no key, challenge or session", () => {
    const key = enroll(); signIn(key); startSignIn(store, { browser: "b", address: HERE, now: NOW });
    store.transact(() => { retireRestoredAuthority(store, { actor: "restore", now: NOW }); });
    for (const table of ["web_login_passkey", "web_login_challenge", "web_session"]) expect(store.handle.prepare(`SELECT count(*) AS n FROM ${table}`).get()!["n"], table).toBe(0);
  });
});

test("v233 upgrades a v232 database in place and keeps its sessions", () => {
  const dir = mkdtempSync(join(tmpdir(), "web-login-v233-"));
  try {
    const file = join(dir, "orders.db"), db = new DatabaseSync(file);
    db.exec(v232Schema());
    expect(schemaShape(db as unknown as Database)).toBe(V232_SHAPE_SHA256);
    db.exec("INSERT INTO schema_version VALUES (232)");
    db.prepare("INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, ?, ?, ?)").run(randomUUID(), randomUUID().replaceAll("-", ""), NOW.toISOString());
    db.prepare("INSERT INTO web_session (id_hash, account, csrf, role, generation, created_at, last_seen, project_revision) VALUES ('h', 'alex', 'c', 'approver', 1, 1, 1, 1)").run();
    db.close();
    const upgraded = openStore(file);
    try {
      expect(schemaShape(upgraded.handle)).toBe(BASELINE_SHAPE_SHA256);
      expect(upgraded.webSession("h")).toMatchObject({ account: "alex", authority: "full", loginPasskey: null });
    } finally { upgraded.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
