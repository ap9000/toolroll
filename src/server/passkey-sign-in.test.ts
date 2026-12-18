/** Passkey sign-in over HTTP (passkey-sign-in.ts): adding a key in Settings, signing in with it, and every request that
 * must not get that far. The rules about keys themselves are tested in web-login-passkeys.test.ts. */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { serverRequest } from "../../test/server-request.js";
import { assertionPayload, registrationPayload, simulatedPasskey } from "../../test/webauthn-test-support.js";
import { addApprover, hashPassword } from "../scope.js";
import { createDecisionServer } from "../serve.js";
import { openStore, type Store } from "../store.js";
import { webLoginUserHandle } from "../web-login-passkeys.js";

const HOST = "console.example.com", ORIGIN = `https://${HOST}`, AT = { origin: ORIGIN, rpId: HOST }, PASSWORD = "owner-password-1";
/** As the same-host TLS proxy hands a visitor over. */
const PROXY = { host: HOST, origin: ORIGIN, "sec-fetch-site": "same-origin", "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.10", "content-type": "application/x-www-form-urlencoded" };

let dir: string, store: Store, server: Server;
type Reply = { status: number; body: string; location: string; cookies: string[] };

async function call(path: string, fields: Record<string, string> | null, headers: Record<string, string | undefined> = {}): Promise<Reply> {
  const sent = Object.fromEntries(Object.entries({ ...PROXY, ...headers }).filter((one): one is [string, string] => one[1] !== undefined));
  const answer = await serverRequest(server, path, sent, { method: fields === null ? "GET" : "POST", ...(fields === null ? {} : { body: new URLSearchParams(fields).toString() }), remoteAddress: "127.0.0.1" });
  return { status: answer.status, body: answer.body, location: decodeURIComponent(answer.headers.get("location") ?? ""), cookies: answer.headers.getSetCookie() };
}
const cookieNamed = (reply: Reply, name: string): string | undefined => reply.cookies.map(one => one.split(";")[0]!).find(one => one.startsWith(`${name}=`) && one.length > name.length + 1);
const SESSION = "standing-orders_session";

async function withPassword(name = "alex", password = PASSWORD): Promise<{ cookie: string; csrf: string }> {
  const cookie = cookieNamed(await call("/login", { name, token: password }), SESSION)!;
  const page = (await call("/settings/passkeys", null, { cookie })).body;
  return { cookie, csrf: /name="csrf" value="([^"]+)"/.exec(page)?.[1] ?? /"csrf":"([^"]+)"/.exec(page)?.[1] ?? "" };
}
async function addKey(who: { cookie: string; csrf: string }, key = simulatedPasskey(), password = PASSWORD) {
  const started = await call("/settings/passkeys/options", { csrf: who.csrf, password }, { cookie: who.cookie });
  if (started.status !== 200) return { started, added: null, key };
  const made = registrationPayload(key, (JSON.parse(started.body) as { challenge: string }).challenge, AT);
  return { started, added: await call("/settings/passkeys/add", { csrf: who.csrf, label: "My phone", ...made }, { cookie: who.cookie }), key };
}
async function askToSignIn(headers: Record<string, string | undefined> = {}) {
  const asked = await call("/login/passkey/options", {}, headers);
  return { asked, browser: cookieNamed(asked, "__Host-so-passkey") ?? "", challenge: asked.status === 200 ? (JSON.parse(asked.body) as { challenge: string }).challenge : "" };
}
const answered = (key: ReturnType<typeof simulatedPasskey>, challenge: string, account = "alex"): Record<string, string> =>
  ({ ...assertionPayload(key, challenge, webLoginUserHandle(store.workspaceIdentity().id, account, ORIGIN), true, AT) });
const sessions = (): number => Number(store.handle.prepare("SELECT COUNT(*) AS n FROM web_session").get()!["n"]);

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-passkey-http-")));
  store = openStore(join(dir, "orders.db"));
  if (!store.bootstrapApproverIfNone("alex", hashPassword(PASSWORD), new Date()).ok) throw new Error("bootstrap failed");
  server = createDecisionServer({ store, evidenceRoot: join(dir, "evidence"), repos: [], configDir: dir, allowedHosts: ["127.0.0.1:4180", HOST], publicUrl: ORIGIN } as Parameters<typeof createDecisionServer>[0]);
});
afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("signing in with a passkey", () => {
  test("add one in Settings, then sign in with it: a full session, the cookie hardened, listed as Passkey", async () => {
    const { added, key } = await addKey(await withPassword());
    expect(added?.status, added?.body).toBe(200);
    expect(JSON.parse(added!.body).href).toContain("/settings/passkeys?said=");
    const { asked, browser, challenge } = await askToSignIn();
    expect(asked.cookies[0]).toMatch(/^__Host-so-passkey=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=120; Secure$/);
    expect(JSON.parse(asked.body)).toEqual({ challenge, rpId: HOST });
    const signedIn = await call("/login/passkey", { ...answered(key, challenge), return: "/settings/sessions" }, { cookie: browser });
    expect(signedIn.status).toBe(303);
    expect(signedIn.location).toBe("/settings/sessions");
    expect(signedIn.cookies.find(one => one.startsWith(`${SESSION}=`))).toMatch(/; HttpOnly; SameSite=Strict; Path=\/.*; Secure$/);
    const page = await call("/settings/sessions", null, { cookie: cookieNamed(signedIn, SESSION)! });
    expect(page.status).toBe(200);
    expect(page.body).toContain("Passkey ·");
    // The same answer again opens nothing.
    const replay = await call("/login/passkey", answered(key, challenge), { cookie: browser });
    expect(replay.location).toBe("/login?passkey=refused");
    expect(cookieNamed(replay, SESSION)).toBeUndefined();
  });

  test("every way of being wrong gets one answer, and no session", async () => {
    const { key } = await addKey(await withPassword());
    const before = sessions();
    const tries: [string, (got: Awaited<ReturnType<typeof askToSignIn>>) => [Record<string, string>, Record<string, string>]][] = [
      ["a key no one added", got => [answered(simulatedPasskey(), got.challenge), { cookie: got.browser }]],
      ["another account's id", got => [answered(key, got.challenge, "sam"), { cookie: got.browser }]],
      ["no browser cookie", got => [answered(key, got.challenge), {}]],
      ["another browser's cookie", got => [answered(key, got.challenge), { cookie: `__Host-so-passkey=${"A".repeat(43)}` }]],
      ["a field missing", got => [{ ...answered(key, got.challenge), signature: "" }, { cookie: got.browser }]],
    ];
    for (const [what, make] of tries) {
      const [fields, headers] = make(await askToSignIn({ "x-forwarded-for": `203.0.113.${20 + tries.findIndex(one => one[0] === what)}` }));
      const reply = await call("/login/passkey", fields, { ...headers, "x-forwarded-for": `203.0.113.${20 + tries.findIndex(one => one[0] === what)}` });
      expect([reply.status, reply.location, cookieNamed(reply, SESSION)], what).toEqual([303, "/login?passkey=refused", undefined]);
    }
    expect(sessions()).toBe(before);
    expect((await call("/login?passkey=refused", null)).body).toContain("That passkey didn&#39;t work here");
  });

  test("a post from anywhere but this page, or over a connection not proved to be https, is refused before a challenge", async () => {
    const refused: [string, Record<string, string | undefined>][] = [
      ["another site", { "sec-fetch-site": "cross-site", origin: "https://evil.example" }],
      ["a sibling site", { "sec-fetch-site": "same-site", origin: "https://other.example.com" }],
      ["another origin with no fetch metadata", { "sec-fetch-site": undefined, origin: "https://evil.example" }],
      ["neither header", { "sec-fetch-site": undefined, origin: undefined }],
      ["plain http", { "x-forwarded-proto": "http" }],
      ["no word on the scheme", { "x-forwarded-proto": undefined }],
    ];
    for (const [what, headers] of refused) {
      const { asked } = await askToSignIn(headers);
      expect([asked.status, asked.cookies], what).toEqual([403, []]);
    }
    // A caller that isn't the same-host proxy can't claim https for itself.
    const direct = await serverRequest(server, "/login/passkey/options", PROXY, { method: "POST", body: "", remoteAddress: "203.0.113.10" });
    expect(direct.status).toBe(403);
    expect(store.handle.prepare("SELECT COUNT(*) AS n FROM web_login_challenge").get()!["n"]).toBe(0);
  });

  test("the right key, sent from another site or without proved https, still opens nothing", async () => {
    const { key } = await addKey(await withPassword()), before = sessions();
    const elsewhere: [string, Record<string, string | undefined>][] = [
      ["another site", { "sec-fetch-site": "cross-site", origin: "https://evil.example" }],
      ["neither header", { "sec-fetch-site": undefined, origin: undefined }],
      ["plain http", { "x-forwarded-proto": "http" }],
    ];
    for (const [what, headers] of elsewhere) {
      const { browser, challenge } = await askToSignIn();
      const reply = await call("/login/passkey", answered(key, challenge), { cookie: browser, ...headers });
      expect([reply.location, cookieNamed(reply, SESSION)], what).toEqual(["/login?passkey=refused", undefined]);
    }
    expect(sessions()).toBe(before);
  });

  test("a second ask from the same browser (another tab) leaves the first answer good", async () => {
    const { key } = await addKey(await withPassword());
    const first = await askToSignIn(), second = await askToSignIn({ cookie: first.browser });
    expect(second.browser).toBe(first.browser);
    expect(second.challenge).not.toBe(first.challenge);
    expect((await call("/login/passkey", answered(key, first.challenge), { cookie: second.browser })).location).toBe("/");
  });

  test("a flood of answers stops being written to the audit trail", async () => {
    const from = { "x-forwarded-for": "203.0.113.99" };
    for (let i = 0; i < 80; i += 1) expect((await call("/login/passkey", {}, from)).location).toBe("/login?passkey=refused");
    const written = Number(store.handle.prepare("SELECT COUNT(*) AS n FROM action_ledger WHERE source = 'sign-in'").get()!["n"]);
    expect(written).toBeGreaterThan(0);
    expect(written).toBeLessThanOrEqual(30);
  });

  test("asking for challenges is limited per address", async () => {
    const from = { "x-forwarded-for": "203.0.113.88" }, seen: number[] = [];
    for (let i = 0; i < 40; i += 1) seen.push((await askToSignIn(from)).asked.status);
    expect(seen.slice(0, 20).every(one => one === 200)).toBe(true);
    expect(seen.at(-1)).toBe(429);
    expect((await askToSignIn()).asked.status).toBe(200);
  });

  test("failed passkeys count against the same wait as failed passwords, and a wait isn't made longer by asking", async () => {
    const { key } = await addKey(await withPassword());
    const from = { "x-forwarded-for": "203.0.113.77" };
    const held = await askToSignIn(from);
    let last = held;
    for (let i = 0; i < 60 && last.asked.status === 200; i += 1) {
      await call("/login/passkey", answered(simulatedPasskey(), last.challenge), { ...from, cookie: last.browser });
      last = await askToSignIn(from);
    }
    expect(last.asked.status).toBe(429);
    // Even the right key waits, from that address only.
    const right = await call("/login/passkey", answered(key, held.challenge), { ...from, cookie: held.browser });
    expect(right.location).toBe("/login?passkey=refused");
    const elsewhere = await askToSignIn();
    expect((await call("/login/passkey", answered(key, elsewhere.challenge), { cookie: elsewhere.browser })).location).toBe("/");
  });
});

describe("the sign-in page", () => {
  test("offers a passkey where one can work, with its one script under the page's nonce; nowhere else", async () => {
    const page = await serverRequest(server, "/login", PROXY, { method: "GET", remoteAddress: "127.0.0.1" });
    const nonce = /script-src[^;]*'nonce-([^']+)'/.exec(page.headers.get("content-security-policy") ?? "")?.[1];
    expect(nonce).toBeTruthy();
    expect(page.body).toContain(`nonce="${nonce}"`);
    expect(page.body).toContain('autocomplete="username webauthn"');
    expect(page.body).toMatch(/<div data-passkey-login hidden>/);
    const wrong = await call("/login", { name: "alex", token: "not-the-password" });
    expect([wrong.status, wrong.body.includes("wrong username or password"), wrong.body.includes("data-passkey-login")]).toEqual([403, true, true]);
    const byAddress = await serverRequest(server, "/login", { host: "127.0.0.1:4180" }, { method: "GET", remoteAddress: "127.0.0.1" });
    expect(byAddress.status).toBe(200);
    expect(byAddress.body).not.toContain("data-passkey-login");
    expect(byAddress.headers.get("content-security-policy") ?? "").not.toContain("nonce-");
  });
});

describe("Settings → Passkeys", () => {
  test("adding takes the password typed now; a wrong or missing one starts nothing", async () => {
    const who = await withPassword();
    for (const password of ["", "not-the-password"]) expect((await addKey(who, simulatedPasskey(), password)).started.status, password).toBe(403);
    const noToken = await call("/settings/passkeys/options", { password: PASSWORD }, { cookie: who.cookie });
    expect(noToken.status).toBe(403);
    expect(store.handle.prepare("SELECT COUNT(*) AS n FROM web_login_challenge").get()!["n"]).toBe(0);
  });

  test("a viewer manages their own keys, and no one else's", async () => {
    expect(addApprover(store, "vera", new Date(), { name: "alex", token: PASSWORD }, undefined, {}, "viewer-password-1").ok).toBe(true);
    store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = 'vera'").run();
    const alex = await withPassword(), mine = await addKey(alex);
    const vera = await withPassword("vera", "viewer-password-1");
    const page = await call("/settings/passkeys", null, { cookie: vera.cookie });
    expect(page.status).toBe(200);
    expect(page.body).not.toContain(mine.key.credentialId);
    await call("/settings/passkeys/rename", { csrf: vera.csrf, credential: mine.key.credentialId, label: "Taken" }, { cookie: vera.cookie });
    await call("/settings/passkeys/remove", { csrf: vera.csrf, credential: mine.key.credentialId, password: "viewer-password-1" }, { cookie: vera.cookie });
    expect(store.handle.prepare("SELECT label, revoked_at FROM web_login_passkey WHERE account_name = 'alex'").get()).toEqual({ label: "My phone", revoked_at: null });
    expect((await addKey(vera, simulatedPasskey(), "viewer-password-1")).added?.status).toBe(200);
  });

  test("rename, then remove with the password: the browsers signed in with it are signed out at once, others stay", async () => {
    const who = await withPassword(), { key } = await addKey(who);
    const { browser, challenge } = await askToSignIn();
    const other = cookieNamed(await call("/login/passkey", answered(key, challenge), { cookie: browser }), SESSION)!;
    expect((await call("/settings/passkeys", null, { cookie: other })).status).toBe(200);
    expect((await call("/settings/passkeys/rename", { csrf: who.csrf, credential: key.credentialId, label: "Desk" }, { cookie: who.cookie })).location).toContain("said=Renamed");
    expect((await call("/settings/passkeys/rename", { csrf: who.csrf, credential: key.credentialId, label: "  " }, { cookie: who.cookie })).location).toContain("problem=Give the passkey a name.");
    const without = await call("/settings/passkeys/remove", { csrf: who.csrf, credential: key.credentialId, password: "" }, { cookie: who.cookie });
    expect(without.location).toContain("problem=Enter your Toolroll password");
    const removed = await call("/settings/passkeys/remove", { csrf: who.csrf, credential: key.credentialId, password: PASSWORD }, { cookie: who.cookie });
    expect(removed.location).toContain("said=Removed Desk");
    expect((await call("/settings/passkeys", null, { cookie: other })).location).toContain("/login");
    expect((await call("/settings/passkeys", null, { cookie: who.cookie })).status).toBe(200);
    const again = await askToSignIn();
    expect((await call("/login/passkey", answered(key, again.challenge), { cookie: again.browser })).location).toBe("/login?passkey=refused");
  });
});
