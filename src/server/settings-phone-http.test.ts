/**
 * Settings → Phone through the real console: the pairing's JSON (GET /settings/phone/pairings/:id) and Rename answer
 * exactly whom the page answers — an approver's own browser session, a project-limited one included; never a viewer,
 * an API token or a signed-out browser — and a rename needs the session's form token.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { phoneTerminal } from "../../test/phone-terminal.js";
import { activatePendingDevice, loadOrCreateCompanionHostKeys, savePendingDevice } from "../companion/store.js";
import { mintApiToken } from "../api-tokens.js";
import { setLimitOverride } from "../request-budget.js";
import { passwordGuardOf } from "../sign-in-guard.js";
import { addApprover } from "../scope.js";
import { createDecisionServer } from "../serve.js";
import { openStore, type Store } from "../store.js";

let store: Store, server: Server, base: string, dir: string, token = "";
const sessions: Record<"operator" | "limited" | "viewer", { cookie: string; csrf: string }> = {} as never;
const T0 = new Date();
const password = "test-terminal-password";
let terminals: ReturnType<typeof phoneTerminal>;

beforeAll(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-phone-http-")));
  mkdirSync(join(dir, "config"));
  const repo = join(dir, "main");
  mkdirSync(repo);
  store = openStore(join(dir, "toolroll.db"));
  const operator = addApprover(store, "operator", T0, undefined, undefined, {}, password); if (!operator.ok) throw new Error("bootstrap");
  const lim = addApprover(store, "lim", T0, { name: "operator", token: operator.token }); if (!lim.ok) throw new Error("limited");
  const viewer = addApprover(store, "viewer", T0, { name: "operator", token: operator.token }); if (!viewer.ok) throw new Error("viewer");
  store.raw().prepare("UPDATE approver SET role = 'viewer' WHERE name = 'viewer'").run();
  store.raw().prepare("UPDATE approver SET projects_json = ? WHERE name = 'lim'").run(JSON.stringify([repo]));
  const minted = mintApiToken();
  store.createApiToken({ id: minted.id, account: "operator", name: "act", secretHash: minted.hash, access: "act", expiresAt: new Date(T0.getTime() + 86_400_000).toISOString(), by: "operator" }, T0);
  token = minted.token;
  setLimitOverride(store, "*", { readPerMinute: 600, actPerMinute: 600, perDay: 10000 }, "operator", T0);
  loadOrCreateCompanionHostKeys(store.handle, T0);
  terminals = phoneTerminal(store);
  server = createDecisionServer({ store, terminalHost: terminals.host, evidenceRoot: join(dir, "evidence"), repos: [repo, terminals.repo], configDir: join(dir, "config"), telegramTokenFile: join(dir, "config", "telegram-token") });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  for (const [key, name, secret] of [["operator", "operator", operator.token], ["limited", "lim", lim.token], ["viewer", "viewer", viewer.token]] as const) {
    const login = await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name, token: secret }), redirect: "manual" });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    const page = await (await fetch(`${base}/settings/computers`, { headers: { cookie } })).text();
    sessions[key] = { cookie, csrf: /name="csrf" value="([^"]+)"/.exec(page)?.[1] ?? "" };
  }
});
afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  await terminals.stop();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const get = (path: string, headers: Record<string, string>) => fetch(base + path, { headers, redirect: "manual" });
const post = (path: string, headers: Record<string, string>, form: Record<string, string>) => fetch(base + path, { method: "POST", redirect: "manual",
  headers: { ...headers, origin: base, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form) });
const PAIRING = "/settings/phone/pairings/pair_0123456789abcdef";

describe("the pairing's JSON", () => {
  test("an approver's own session reads it (none open here: not found, as JSON, never cached)", async () => {
    for (const who of [sessions.operator, sessions.limited]) {
      const answer = await get(PAIRING, { cookie: who.cookie });
      expect(answer.status).toBe(404);
      expect(answer.headers.get("content-type")).toMatch(/^application\/json/);
      expect(answer.headers.get("cache-control")).toBe("no-store");
      expect(await answer.json()).toEqual({ error: "not_found" });
    }
  });
  test("a viewer, an API token and a signed-out browser are refused, as on the page", async () => {
    for (const path of ["/settings/phone", PAIRING]) {
      expect((await get(path, { cookie: sessions.viewer.cookie })).status, path).toBe(403);
      expect((await get(path, { authorization: `Bearer ${token}` })).status, path).toBe(403);
      const anonymous = await get(path, {});
      expect(anonymous.headers.get("content-type") ?? "", path).not.toMatch(/json/);
      expect([200, 404], path).not.toContain(anonymous.status);
    }
  });
  test("an address that isn't a pairing id is no route", async () => {
    expect((await get("/settings/phone/pairings/a%2Fb", { cookie: sessions.operator.cookie })).status).toBe(404);
    expect((await get("/settings/phone/pairings/" + "a".repeat(129), { cookie: sessions.operator.cookie })).headers.get("content-type") ?? "").not.toMatch(/json/);
  });
});

describe("rename", () => {
  test("needs the session's form token; an unknown phone is the page's own 404", async () => {
    expect((await post("/settings/phone/rename", { cookie: sessions.operator.cookie }, { device: "dev-1", name: "Mine" })).status).toBe(403);
    const unknown = await post("/settings/phone/rename", { cookie: sessions.operator.cookie }, { csrf: sessions.operator.csrf, device: "dev-1", name: "Mine" });
    expect(unknown.status).toBe(404);
    expect(await unknown.text()).toMatch(/That phone isn(?:'|&#x27;|&#39;)t paired\./);
    const limited = await post("/settings/phone/rename", { cookie: sessions.limited.cookie }, { csrf: sessions.limited.csrf, device: "dev-1", name: "Mine" });
    expect(limited.status).toBe(404);
  });
  test("a viewer and an API token are refused", async () => {
    expect((await post("/settings/phone/rename", { cookie: sessions.viewer.cookie }, { csrf: sessions.viewer.csrf, device: "dev-1", name: "Mine" })).status).toBe(403);
    expect((await post("/settings/phone/rename", { authorization: `Bearer ${token}` }, { device: "dev-1", name: "Mine" })).status).toBe(403);
  });
});

describe("a phone's approvals setting (v193)", () => {
  test("asking more often needs no password; asking less often does; only the person's own phone; recorded", async () => {
    const { activatePendingDevice, savePendingDevice } = await import("../companion/store.js");
    const { phoneApprovalPolicyOf } = await import("../companion/passkey-gate.js");
    const identity = store.workspaceIdentity();
    savePendingDevice(store.handle, { deviceId: "dev-ap", accountName: "operator", deviceName: "iPhone", phoneStaticPub: Buffer.alloc(32, 1), deviceRelayPub: Buffer.alloc(32, 2),
      devicePsk: Buffer.alloc(32, 3), recoveryGeneration: identity.recoveryGeneration, accountGeneration: store.accountOf("operator")!.generation, createdAt: new Date().toISOString() });
    expect(activatePendingDevice(store, "dev-ap", new Date())).toBe("activated");
    const s = sessions.operator;
    expect((await post("/settings/phone/approvals", { cookie: s.cookie }, { csrf: s.csrf, device: "dev-ap", minutes: "0" })).status).toBe(303);
    expect(phoneApprovalPolicyOf(store, "dev-ap")).toEqual({ minutes: 0, source: "phone" });
    expect((await post("/settings/phone/approvals", { cookie: s.cookie }, { csrf: s.csrf, device: "dev-ap", minutes: "480" })).status).toBe(403);
    expect(phoneApprovalPolicyOf(store, "dev-ap").minutes).toBe(0);
    expect((await post("/settings/phone/approvals", { cookie: sessions.limited.cookie }, { csrf: sessions.limited.csrf, device: "dev-ap", minutes: "0" })).status).toBe(404);
    expect((await post("/settings/phone/approvals", { cookie: s.cookie }, { csrf: s.csrf, device: "dev-ap", minutes: "45" })).status).toBe(400);
    expect(store.raw().prepare("SELECT outcome, detail FROM action_ledger WHERE action = 'phone approvals changed'").all()).toEqual([{ outcome: "fixed 60 min → every time", detail: "device dev-ap · mac" }]);
    const page = await (await get("/settings/phone", { cookie: s.cookie })).text();
    expect(page).not.toContain("Approvals: ask every time");
  });
});

describe("a pairing from before v193 on the Mac (Codex final #3)", () => {
  test("making its fixed window renewable, even at the same minutes, needs the password", async () => {
    const { activatePendingDevice, savePendingDevice } = await import("../companion/store.js");
    const { phoneApprovalPolicyOf } = await import("../companion/passkey-gate.js");
    const identity = store.workspaceIdentity();
    savePendingDevice(store.handle, { deviceId: "dev-old", accountName: "operator", deviceName: "iPhone", phoneStaticPub: Buffer.alloc(32, 1), deviceRelayPub: Buffer.alloc(32, 2),
      devicePsk: Buffer.alloc(32, 3), recoveryGeneration: identity.recoveryGeneration, accountGeneration: store.accountOf("operator")!.generation, createdAt: new Date().toISOString() });
    expect(activatePendingDevice(store, "dev-old", new Date())).toBe("activated");
    const s = sessions.operator;
    expect((await post("/settings/phone/approvals", { cookie: s.cookie }, { csrf: s.csrf, device: "dev-old", minutes: "60" })).status).toBe(403);
    expect(phoneApprovalPolicyOf(store, "dev-old").source).toBe("workspace");
  });
});

test("only a current local operator review can widen terminal access, while reducing it needs no password", async () => {
  const device = "dev-terminal", account = "operator";
  savePendingDevice(store.handle, { deviceId: device, accountName: account, deviceName: "Test phone",
    phoneStaticPub: Buffer.alloc(32, 4), deviceRelayPub: Buffer.alloc(32, 5), devicePsk: Buffer.alloc(32, 6),
    recoveryGeneration: store.workspaceIdentity().recoveryGeneration, accountGeneration: store.accountOf(account)!.generation,
    createdAt: new Date().toISOString() });
  expect(activatePendingDevice(store, device, new Date())).toBe("activated");
  terminals.enable();
  const url = "/settings/phone/terminals", { cookie, csrf } = sessions.operator;
  const read = async () => {
    const reply = await get("/settings/phone?terminals=1", { cookie, accept: "application/json" });
    const { rows } = await reply.json() as { rows: { device: string; project: string; principal: string; revision: number; before: string }[] };
    return rows.find(row => row.device === device && row.project === terminals.project());
  };
  const row = await read();
  expect(row).toMatchObject({ before: "watch", revision: 0 });
  const form = { csrf, device, account, deviceName: "Test phone", project: terminals.project(), principal: row!.principal,
    before: "watch", revision: "0", level: "control", previousRelay: "", relay: "" };
  const save = (values: Record<string, string>) => post(url, { cookie, accept: "application/json" }, { ...form, ...values });
  expect((await save({})).status).toBe(403);
  expect((await save({ password, revision: "" })).status).toBe(409);
  expect((await save({ password, relay: "wss://unapproved.example" })).status).toBe(409);
  expect((await save({ password, deviceName: "Another phone" })).status).toBe(409);
  expect((await save({ password, csrf: "other" })).status).toBe(403);
  expect((await post(url, { authorization: "Bearer " + token }, form)).status).toBe(403);
  expect((await save({ password })).status).toBe(200);
  expect(await read()).toMatchObject({ before: "control", revision: 2 });
  expect((await save({ password })).status).toBe(409);
  expect((await save({ before: "control", level: "off", revision: "2" })).status).toBe(200);
  expect(await read()).toMatchObject({ before: "off", revision: 3 });
});

test("one local Save binds the default and exceptions, including password-protected removal", async () => {
  const device = "dev-batch", account = "operator", deviceName = "Studio phone";
  savePendingDevice(store.handle, { deviceId: device, accountName: account, deviceName,
    phoneStaticPub: Buffer.alloc(32, 7), deviceRelayPub: Buffer.alloc(32, 8), devicePsk: Buffer.alloc(32, 9),
    recoveryGeneration: store.workspaceIdentity().recoveryGeneration, accountGeneration: store.accountOf(account)!.generation,
    createdAt: new Date().toISOString() });
  expect(activatePendingDevice(store, device, new Date())).toBe("activated");
  terminals.enable();
  const { cookie, csrf } = sessions.operator;
  const headers = { cookie, accept: "application/json" };
  const read = async () => {
    const response = await get("/settings/phone?terminals=1", headers);
    const { rows } = await response.json() as { rows: import("../browser/views/settings-types.js").PhoneTerminalGrant[] };
    return rows.filter(row => row.device === device);
  };
  const project = terminals.project();
  const save = (rows: Awaited<ReturnType<typeof read>>, level: string, exceptions: Record<string, string>, secret = "") => {
    const all = rows.find(r => r.project === "all projects")!;
    return post("/settings/phone/terminals", headers, { csrf, device, account, deviceName, project: all.project,
      revision: String(all.revision), principal: all.principal, before: all.before, previousRelay: all.previousRelay ?? "",
      level, relay: "", exceptions: JSON.stringify(exceptions), password: secret });
  };
  const initial = await read();
  const remote = { ...headers, "x-forwarded-for": "192.0.2.1" };
  expect(await (await get("/settings/phone?terminals=1", remote)).json()).toMatchObject({ enabled: false, rows: [] });
  expect((await post("/settings/phone/terminals", remote, { csrf, device, account, deviceName, password,
    project: "all projects", revision: "0", principal: initial[0]!.principal, before: "watch", previousRelay: "", level: "control", relay: "" })).status).toBe(403);
  const failures = passwordGuardOf(store).size;
  expect((await save(initial, "control", { [project]: "off" }, "wrong")).status).toBe(403);
  expect(passwordGuardOf(store).size).toBe(failures + 1);
  expect(await read()).toEqual(initial);
  expect((await save(initial, "control", { hidden: "control" }, password)).status).toBe(409);
  expect((await save(initial, "control", { [project]: "off" }, password)).status).toBe(200);
  const protectedRows = await read();
  expect(protectedRows.find(r => r.project === project)).toMatchObject({ before: "off", inherited: false });
  expect((await save(protectedRows, "watch", { [project]: "inherit" })).status).toBe(403);
  expect(await read()).toEqual(protectedRows);
  expect((await save(protectedRows, "control", { [project]: "inherit" }, password)).status).toBe(200);
  expect((await save(protectedRows, "off", {})).status).toBe(409);
  const inherited = await read();
  expect(inherited.find(r => r.project === project)).toMatchObject({ before: "control", inherited: true });
  expect((await save(inherited, "off", {})).status).toBe(200);
});
