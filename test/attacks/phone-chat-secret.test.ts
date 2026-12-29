import { randomBytes } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanTempDirs, FakeCustody, makeGitRepo, mkTempDir } from "../../src/agent-thread/_test-kit.js";
import { DirectChatHost } from "../../src/agent-thread/direct-host.js";
import { parkSecret } from "../../src/agent-thread/secret-request.js";
import { createCompanionActions } from "../../src/companion/actions.js";
import { CompanionDaemonEngine } from "../../src/companion/daemon.js";
import { createCompanionDirectChat } from "../../src/companion/direct-chat.js";
import { phoneSecretDigest, clearPasskeyLeases, setPasskeyApprovalWindowMinutes } from "../../src/companion/passkey-gate.js";
import type { CompanionReadRuntime } from "../../src/companion/reads.js";
import { activatePendingDevice, loadOrCreateCompanionHostKeys, revokePairedDeviceRecord, savePendingDevice } from "../../src/companion/store.js";
import { derivePasskeyUserHandle } from "../../src/companion/webauthn.js";
import { addApprover } from "../../src/scope.js";
import { openStore, recordDirectChatTools } from "../../src/store.js";
import { makeTurnSpec } from "../claude-chat.js";
import { fakeOp, idOf, VAULT } from "../fake-op.mjs";
import { fakePid } from "../fake-pid.js";
import { EngineWire, PairingPhone, PhoneSession } from "../companion-phone.js";
import { assertionPayload, enrollAndUnlock, simulatedPasskey } from "../webauthn-test-support.js";

// Each look or answer signs its exact fields. Keep unsigned calls available to test refusal after unlock.
function secretSigner(actions: ReturnType<typeof createCompanionActions>, phone: Parameters<typeof actions.approvalChallenge>[0]) {
  const handle = derivePasskeyUserHandle(phone.workspaceId, phone.accountName);
  let key: ReturnType<typeof simulatedPasskey>;
  const sign = async (method: string, params: Record<string, unknown>) => {
    const salt = randomBytes(24).toString("hex"), digest = phoneSecretDigest(salt, method, params);
    const { challenge } = await actions.approvalChallenge(phone, { verb: "policy", action: "secret", digest }) as { challenge: string };
    return JSON.stringify({ salt, challenge, assertion: assertionPayload(key, challenge, handle) });
  };
  return { sign, unlock: () => {
    key = simulatedPasskey();
    return enrollAndUnlock(actions, phone, key, handle, { coverage: 1 });
  } };
}

test("only the paired owner with a live passkey answers once and a lost reply needs no value", async () => {
  const dirs: string[] = [], root = mkTempDir(dirs), repo = mkTempDir(dirs);
  const store = openStore(join(root, "test.db")), owner = "operator";
  const now = new Date(), clock = () => now;
  const host = new DirectChatHost(store, { stateRoot: root, now: clock });
  let visible = true, starts = 0;
  const runtime = { store, clock, managedRepos: () => [repo], visible: (path: string | null) => visible && path === repo };
  const directChat = createCompanionDirectChat({ runtime, host, onMutated: () => {} });
  const value = randomBytes(28).toString("hex") + "+/%";
  const replies: unknown[] = [];
  const engine = new CompanionDaemonEngine({ store, directChat, nowMs: () => now.getTime(), paths: () => [{ kind: "hosted", url: "wss://relay.invalid/v1/connect" }],
    handlers: { deviceHello: p => ({ deviceId: p.deviceId }), workRows: () => ({}), taskSteps: () => ({}),
      taskDiff: () => ({}), taskApprovalRead: () => ({}), runWindowRead: () => ({}) } });
  try {
    const bootstrap = addApprover(store, owner, now);
    if (!bootstrap.ok) throw Error("Expected an owner");
    store.upsertProject(repo, "Payments", now);
    const { threadId, turnId: turn } = makeTurnSpec({ store, stateRoot: root, repo, binary: "unused", prompt: "Check payments" });
    store.handle.prepare("UPDATE direct_chat_thread SET owner=?, account_generation=?").run(owner, store.accountOf(owner)!.generation);
    const scope = { threadId, turnId: turn, person: owner, repo, agent: "claude" };
    recordDirectChatTools(store, scope, '{"tools":[]}', now);
    parkSecret(store, scope, { name: "PAYMENTS_KEY", label: "Payments key" }, now);
    store.handle.prepare("UPDATE direct_chat_turn SET status='completed', finished_at=?").run(now.toISOString());
    store.handle.prepare("UPDATE direct_chat_custody SET settled_at=?").run(now.toISOString());
    const row = host.getThread(owner, threadId)!.turns[0]!;
    host.sendMessage = async (input: Parameters<DirectChatHost["sendMessage"]>[0]) => {
      if (!input.stillAllowed?.() || input.secretReply?.grant?.value !== value) throw Error();
      replies.push(input.prompt);
      store.transact(() => input.secretReply?.onAdmit?.());
      starts++;
      return { ok: true as const, created: true, turn: row };
    };
    const pair = async (account: string) => {
      const started = engine.startPairing(account, "session", store.accountOf(account)!.generation);
      if (!started.ok) throw Error(started.error);
      const qr = started.qr;
      const pairing = await PairingPhone.scan(qr, EngineWire.open(engine, "pair", qr.pairSessionId));
      await pairing.ready();
      await engine.confirmPairing(qr.pairSessionId, "session");
      const paired = await pairing.answer(1);
      if (!paired?.ok) throw Error("Pairing failed");
      const phone = pairing.paired(paired.result);
      await pairing.done(phone.deviceId);
      await pairing.answer(3);
      return phone;
    };
    const phone = await pair(owner);
    const connect = async (features: string[], device = phone) => {
      const session = await PhoneSession.connect(device, EngineWire.open(engine, "device", device.deviceId));
      const hello = await session.call("device.hello", { features });
      expect(hello).toMatchObject({ ok: true });
      for (const more of ["entry", "onepassword"]) expect(JSON.stringify(hello).includes(`chat.direct.secret.${more}.v1`)).toBe(features.length > 0);
      return session;
    };
    const legacy = await connect([]);
    const fallback = await legacy.call("chat.direct.read", { threadId });
    expect(fallback).toMatchObject({ result: { turns: [{ reply: expect.stringContaining("Open this chat") }] } });
    expect(JSON.stringify(fallback)).not.toContain(turn);
    expect(await legacy.call("chat.direct.secret", { threadId })).toMatchObject({ ok: false });
    const features = ["chat.direct.secret.v1"];
    const session = await connect(features);
    const read = await session.call("chat.direct.read", { threadId });
    expect(read).toMatchObject({ result: { turns: [{ reply: "", turnId: turn, secretCard: { name: "PAYMENTS_KEY", result: null } }] } });
    if (!read.ok) throw Error();
    const { turns, version } = read.result as { turns: { secretCard: { id: string } }[]; version: string };
    const method = "chat.direct.secret", secretCard = turns[0]!.secretCard.id;
    const params = { threadId, turn, secretCard, destination: "run", secretValue: value };
    const principal = { kind: "paired-device" as const, accountName: owner, deviceId: phone.deviceId,
      workspaceId: store.workspaceIdentity().id, recoveryGeneration: phone.recoveryGeneration, requestFromThisComputer: false as const };
    const answer = async (args: Record<string, unknown> = params) => {
      const response = await session.call(method, args);
      replies.push(response);
      return response;
    };
    expect(await answer()).toMatchObject({ ok: false, code: "update_required" });
    setPasskeyApprovalWindowMinutes(store, 15);
    const actions = createCompanionActions({ runtime: runtime as CompanionReadRuntime, workspaceLabel: () => "Shop" });
    const { sign, unlock } = secretSigner(actions, principal);
    await unlock();
    expect(await answer()).toMatchObject({ ok: false, code: "update_required" });
    const confirmed = async (args = params) => answer({ ...args, secretProof: await sign(method, args) });
    await expect(directChat.call({ ...principal, accountName: "another" }, method, params)).rejects.toMatchObject({ code: "standing_revoked" });
    visible = false;
    expect(await answer()).toMatchObject({ ok: false, code: "not_found" });
    visible = true;
    expect(await confirmed({ ...params, secretCard: "0".repeat(32) })).toMatchObject({ result: { ok: false } });
    // Cancel on the phone closes 1Password's question on the Mac.
    const op = onePassword(value);
    op.mode("hang");
    const card = { threadId, turn, secretCard };
    const stream = session.nextStream, listing = session.open(method + ".choices", { ...card, secretProof: await sign(method + ".choices", card) });
    await vi.waitFor(() => expect(op.pid()).toBeGreaterThan(0));
    process.kill(op.pid(), 0);
    await session.cancel(stream);
    await vi.waitFor(() => expect(() => process.kill(op.pid(), 0)).toThrow());
    await listing;
    store.handle.prepare("UPDATE direct_chat_tool_delivery SET tools_json=json_set(tools_json,'$.secret.at',?)").run(new Date(0).toISOString());
    expect(await confirmed()).toMatchObject({ result: { ok: false } });
    store.handle.prepare("UPDATE direct_chat_tool_delivery SET tools_json=json_set(tools_json,'$.secret.at',?)").run(now.toISOString());
    expect(await confirmed({ ...params, secretValue: value + "\n" })).toMatchObject({ result: { ok: false } });
    function checkCustody() {
      const tables = store.handle.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
      const rows = tables.map(t => store.handle.prepare('SELECT * FROM "' + String(t["name"]).replaceAll('"','""') + '"').all());
      const output = JSON.stringify([replies, rows], (_, v) => typeof v === "bigint" ? String(v) : v);
      for (const variant of [value, encodeURIComponent(value), Buffer.from(value).toString("base64")]) {
        expect(output.includes(variant)).toBe(false);
        for (const dir of dirs) for (const file of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
          const path = join(dir, file);
          if (lstatSync(path).isFile()) expect(readFileSync(path).includes(variant)).toBe(false);
        }
      }
    }
    expect(starts).toBe(0);
    checkCustody();
    const signed = { ...params, secretProof: await sign(method, params) };
    expect(await answer(signed)).toMatchObject({ result: { ok: true } });
    expect(await answer(signed)).toMatchObject({ ok: false, code: "update_required" });
    expect(await confirmed()).toMatchObject({ result: { ok: false } });
    const resumed = await connect(features);
    const receipt = await resumed.call("chat.direct.read", { threadId, version });
    replies.push(receipt);
    expect(receipt).toMatchObject({ result: { turns: [{ turnId: turn, secretCard: { id: secretCard, result: "This run only" } }] } });
    expect(store.handle.prepare("SELECT count(*) AS n FROM device_idempotency WHERE method=?").get(method)?.["n"]).toBe(0);
    checkCustody();
    revokePairedDeviceRecord(store.handle, phone.deviceId, now);
    await expect(directChat.call(principal, method, params)).rejects.toMatchObject({ code: "standing_revoked" });
    const denied = await resumed.call(method, params);
    replies.push(denied);
    expect(denied).toEqual({ ok: false, code: "standing_revoked" });
    const removed = await resumed.frame();
    expect(removed?.streamId).toBe(0);
    const refusal = JSON.parse(removed!.payload.toString()) as { code: string };
    replies.push(refusal);
    expect(refusal.code).toBe("device_revoked");
    expect(addApprover(store, "another", now, bootstrap).ok).toBe(true);
    const other = await connect(features, await pair("another"));
    expect(await other.call("chat.direct.read", { threadId })).toMatchObject({ ok: false });
    expect(await other.call(method, params)).toMatchObject({ ok: false });
    expect(starts).toBe(1);
    checkCustody();
  } finally {
    engine.handleRelayDisconnected();
    host.close();
    store.close();
    cleanTempDirs(dirs);
  }
});

const id = () => randomBytes(16).toString("hex");
const uuid = () => { const h = id(); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20)}`; };
// Made while the test runs, so no key shape is ever committed.
const letters = (n: number) => "a1B2" + randomBytes(n).toString("base64").replace(/[^A-Za-z0-9]/g, "k").slice(0, n - 4);
const stripe = () => ["sk_", "live_", letters(28)].join("");

const dirs: string[] = [], title = "Payments provider", item = `${VAULT}/${idOf("payments")}`;
/** The stand-in for `op`. The real one is never called. */
function onePassword(value: string) {
  const bin = mkTempDir(dirs);
  vi.stubEnv("TOOLROLL_PATH_AS_GIVEN", "1");
  vi.stubEnv("PATH", bin + ":" + process.env["PATH"]);
  return fakeOp(bin, { value, items: [{ id: idOf("archive"), title: "Archive" }, { id: idOf("payments"), title }],
    fields: [{ id: "username", type: "STRING", purpose: "USERNAME", label: "username", value: "sam" }, { id: "credential", type: "CONCEALED", label: "API key", value: "never-listed" }] });
}
type Reply = Record<string, unknown> & { pastedSecret?: { start: number; length: number; name?: string; sendAnyway: string } };
let world: Awaited<ReturnType<typeof chatWorld>>;
async function chatWorld() {
  const root = mkTempDir(dirs), repo = makeGitRepo(root), store = openStore(join(root, "state.db")), now = new Date(), custody = new FakeCustody();
  const launches: { env: NodeJS.ProcessEnv; written: string }[] = [], replies: unknown[] = [];
  const owner = addApprover(store, "alex", now);
  if (!owner.ok) throw Error();
  loadOrCreateCompanionHostKeys(store.handle, now);
  const identity = store.workspaceIdentity(), generation = store.accountOf("alex")!.generation;
  const phone = { kind: "paired-device" as const, deviceId: "iphone", accountName: "alex", workspaceId: identity.id, recoveryGeneration: identity.recoveryGeneration, requestFromThisComputer: false as const };
  savePendingDevice(store.handle, { ...phone, deviceName: "Phone", phoneStaticPub: Buffer.alloc(32, 1), deviceRelayPub: Buffer.alloc(32, 2),
    devicePsk: Buffer.alloc(32, 3), accountGeneration: generation, createdAt: now.toISOString() });
  expect(activatePendingDevice(store, phone.deviceId, now)).toBe("activated");
  setPasskeyApprovalWindowMinutes(store, 15);
  let minutes = 0;
  const clock = () => new Date(now.getTime() + minutes * 60_000);
  const host = new DirectChatHost(store, { stateRoot: join(root, "chats"), custody, now: clock, bootId: () => "boot", locateBinary: () => "/fake/agent",
    cliFence: async () => ({ plan: {
      launch: { kind: "build", fence: ["/denied-for-test"], fenceGrants: { readOnly: [], readable: [], lookup: [] }, confinement: "required" },
      temp: mkTempDir(dirs, "so-net-"), policy: { version: 1, mode: "allowlist", hosts: [], loopback: "proxy-only" } as never, socketRoots: [],
    } }) as never,
    chatTurnCommand: path => ({ file: "/fake/node", args: ["chat-turn", "--spec", path] }),
    spawnTurn: input => {
      launches.push({ env: input.env, written: readFileSync(input.args.at(-1)!, "utf8") });
      const pid = fakePid(700 + launches.length);
      custody.add(pid, pid, "turn-" + pid);
      return { pid, pgid: pid, startIdentity: "turn-" + pid };
    } });
  const runtime = { store, clock, managedRepos: () => [repo], visible: (path: string | null) => path === repo };
  const direct = createCompanionDirectChat({ runtime, host, onMutated: () => {} });
  const actions = createCompanionActions({ runtime: runtime as CompanionReadRuntime, workspaceLabel: () => "Shop" });
  const unlock = () => enrollAndUnlock(actions, phone, simulatedPasskey(), derivePasskeyUserHandle(phone.workspaceId, phone.accountName));
  const { sign, unlock: openSession } = secretSigner(actions, phone);
  /** Every answer is kept, a refusal too: none may repeat a value. */
  const call = async (method: string, params: Record<string, unknown>, connected: (() => boolean) | null = () => true): Promise<Reply> => {
    try {
      const reply = await direct.call(phone, "chat.direct." + method, params, null, connected ?? undefined);
      replies.push(reply);
      return reply;
    } catch (error) {
      const { code, message } = error as { code: string; message: string };
      replies.push({ code, message });
      return { code, message };
    }
  };
  const confirmed = async (method: string, params: Record<string, unknown>, connected?: null) =>
    call(method, { ...params, secretProof: await sign("chat.direct." + method, params) }, connected);
  const settle = () => {
    const at = clock().toISOString();
    store.handle.prepare("UPDATE direct_chat_turn SET status='completed', finished_at=? WHERE status='running'").run(at);
    store.handle.prepare("UPDATE direct_chat_custody SET settled_at=? WHERE settled_at IS NULL").run(at);
  };
  const started = await host.createThread({ owner: "alex", localGeneration: null, accountGeneration: generation, requestId: id(), repo, provider: "claude", prompt: "List customers" });
  if (!started.ok) throw Error(started.error);
  const threadId = started.thread.id;
  const send = (message: string, more: Record<string, unknown> = {}, connected?: null) =>
    call("send", { threadId, message, idempotencyKey: uuid(), askSecrets: true, ...more }, connected);
  const last = async () => ((await call("read", { threadId }))["turns"] as { turnId?: string; prompt: string; secretCard?: Record<string, unknown> }[]).at(-1)!;
  /** Everything Toolroll wrote or answered: every row, every file under its folder, every reply. */
  const holds = (value: string) => {
    const found = store.handle.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(one => String(one["name"]))
      .filter(name => JSON.stringify(store.handle.prepare(`SELECT * FROM "${name}"`).all(), (_k, v) => typeof v === "bigint" ? String(v) : v).includes(value));
    for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      const path = join(root, file);
      if (lstatSync(path).isFile() && readFileSync(path).includes(value)) found.push(file);
    }
    return JSON.stringify(replies).includes(value) ? [...found, "a reply"] : found;
  };
  const receipts = () => Number(store.handle.prepare("SELECT count(*) AS n FROM device_idempotency WHERE method='chat.direct.send'").get()!["n"]);
  /** A phone may write only so many times a minute. */
  const nextMinute = () => { minutes++; };
  return { store, nextMinute, host, launches, threadId, call, confirmed, send, last, settle, holds, receipts, unlock, openSession };
}
beforeEach(async () => { world = await chatWorld(); });
afterEach(async () => {
  world.host.close();
  await world.host.drainPendingCleanups();
  world.store.close();
  vi.unstubAllEnvs();
  cleanTempDirs(dirs);
});

test("a phone chooses in 1Password for its own open card, sees names and never a value, and nothing keeps them", async () => {
  const { send, call, confirmed, last, settle, holds, launches, openSession: unlock, store, threadId, nextMinute } = world, value = letters(32), op = onePassword(value);
  await unlock();
  settle();
  await send("/secret PAYMENTS_KEY");
  const turn = await last(), card = { threadId, turn: turn.turnId, secretCard: turn.secretCard!["id"] }, ref = item + "/credential";
  expect(await call("secret.choices", card)).toMatchObject({ code: "passkey_step_up_required" });
  // Looking through the list never uses up the answer.
  for (let look = 0; look < 12; look++) expect(await confirmed("secret.choices", card)).toMatchObject({ ok: true });
  let looks = 12;
  while ((await confirmed("secret.choices", card))["ok"]) expect(++looks).toBeLessThan(100);
  expect(await confirmed("secret.choices", card)).toEqual({ code: "rate_limited", message: "Too many requests. Wait a minute." });
  expect(await confirmed("secret", { ...card, destination: "nowhere", secretValue: "x" })).toMatchObject({ ok: false });
  nextMinute();
  await unlock();
  const before = op.calls().length;
  expect(turn.secretCard).toMatchObject({ onePassword: "Approve in 1Password on this computer" });
  const list = (more = {}, connected?: null) => confirmed("secret.choices", { ...card, ...more }, connected);

  clearPasskeyLeases(store);
  expect(await call("secret.choices", card)).toMatchObject({ code: "passkey_step_up_required" });
  await unlock();
  expect(await list({}, null)).toMatchObject({ code: "not_found" });
  for (const more of [{ secretValue: value }, { destination: "run" }, { secretName: "OTHER" }]) expect(await list(more), JSON.stringify(more)).toMatchObject({ code: "invalid_params" });
  for (const more of [{ secretCard: "0".repeat(32) }, { turn: "0".repeat(32) }]) expect(await list(more)).toMatchObject({ ok: false });
  expect(op.calls()).toHaveLength(before);

  expect(await list()).toEqual({ ok: true, choices: [{ id: item, name: title, vault: "Shop" }, { id: `${VAULT}/${idOf("archive")}`, name: "Archive", vault: "Shop" }] });
  expect(await list({ secretRef: item })).toEqual({ ok: true, choices: [{ id: ref, name: "API key" }] });
  op.mode("signed-out");
  expect(await list()).toEqual({ ok: false, error: expect.stringMatching(/isn’t signed in/) });
  op.mode("ready");
  nextMinute();

  // The window can end while 1Password asks. Neither the names nor the value get out then.
  await unlock();
  for (const wait of [() => list(), () => confirmed("secret", { ...card, destination: "run", secretRef: ref })]) {
    op.mode("slow");
    const waiting = wait();
    await op.approve();
    clearPasskeyLeases(store);
    op.mode("ready");
    expect(JSON.stringify(await waiting)).not.toContain(title);
    await unlock();
  }
  expect([launches.length, (await last()).secretCard]).toMatchObject([1, { result: null }]);
  expect(await confirmed("secret", { ...card, destination: "run", secretRef: ref, secretValue: value })).toMatchObject({ ok: false });
  expect(await confirmed("secret", { ...card, destination: "run", secretRef: ref })).toMatchObject({ ok: true });
  expect(launches.at(-1)!.env["TOOLROLL_TURN_VALUE"]).toBe(value);
  expect([holds(value), holds("never-listed"), holds(title), holds("Archive")]).toEqual([[], [], ["a reply"], ["a reply"]]);
}, 30_000);

test("a 1Password list too long for the phone is refused in words", async () => {
  const { send, call, confirmed, last, settle, openSession: unlock, threadId } = world, op = onePassword(letters(32));
  await unlock();
  settle();
  await send("/secret PAYMENTS_KEY");
  op.stocks(Array.from({ length: 6000 }, (_, at) => ({ id: idOf("item" + String(at).padStart(5, "0").replace(/\d/g, d => "abcdefghij"[Number(d)]!)), title: "Item " + at })));
  const turn = await last();
  const card = { threadId, turn: turn.turnId, secretCard: turn.secretCard!["id"] };
  expect(await call("secret.choices", card)).toMatchObject({ code: "passkey_step_up_required" });
  expect(await confirmed("secret.choices", card)).toEqual({ ok: false, error: expect.stringMatching(/too many items/) });
}, 30_000);

test("a key pasted on the phone is asked about before anything of it is written, and only that yes sends it", async () => {
  const { send, confirmed, settle, holds, receipts, launches, openSession: unlock, threadId } = world, key = stripe();
  settle();
  // Locked, hidden or an app that can't show the choice: refused as before, and nothing is kept.
  expect(await send("Use " + key)).toMatchObject({ code: "passkey_step_up_required" });
  await unlock();
  expect(await send("Use " + key, { askSecrets: undefined })).toMatchObject({ code: "secret_in_message" });
  expect(await send("Use " + key, {}, null)).toMatchObject({ code: "secret_in_message" });
  // The place is in the message as it was sent, once its line endings are settled: spaces around it, two-unit letters and all.
  for (const [before, after] of [["Use ", " to list customers"], ["  \r\n\u{1F44B}\u{1F3FD} First\r\nUse ", "\r\nThen stop.  "]] as const) {
    const said = before.replaceAll("\r\n", "\n"), reply = await send(before + key + after);
    expect(reply).toEqual({ ok: false, error: "This looks like a key.",
      pastedSecret: { start: said.length, length: key.length, name: "STRIPE_KEY", sendAnyway: expect.stringMatching(/^[0-9a-f]{64}$/) } });
  }
  expect(await send("See https://deploy:" + letters(12) + "@builds.internal/x")).toMatchObject({ error: "This link has a password in it.", pastedSecret: { name: "SERVICE_URL" } });
  expect([receipts(), launches.length, holds(key)]).toEqual([0, 1, []]);

  const text = "Use " + key + " to list customers", idempotencyKey = uuid();
  const { sendAnyway } = (await send(text, { idempotencyKey })).pastedSecret!;
  expect(await send(text, { idempotencyKey, sendAnyway })).toMatchObject({ code: "passkey_step_up_required" });
  const confirmSend = (message: string, more: Record<string, unknown>) =>
    confirmed("send", { threadId, message, idempotencyKey: uuid(), askSecrets: true, sendAnyway, ...more });
  // The yes is for this text, this chat and this one message.
  for (const [message, more] of [[text, {}], [text + "!", { idempotencyKey }], [text, { idempotencyKey, sendAnyway: "0".repeat(64) }]] as const)
    expect((await confirmSend(message, more)).pastedSecret, JSON.stringify(Object.keys(more))).toBeDefined();
  expect([receipts(), launches.length, holds(key)]).toEqual([0, 1, []]);
  const sent = await confirmSend(text, { idempotencyKey });
  expect(sent).toMatchObject({ ok: true, threadId });
  expect(await send(text, { idempotencyKey, sendAnyway })).toMatchObject({ ok: true, threadId, replayed: true });
  expect([receipts(), launches.length]).toEqual([1, 2]);
}, 30_000);

test("/secret says when the chat waits for a choice of agent", async () => {
  const { host, send, settle, unlock, threadId } = world, pick = () => host.switchModel({ owner: "alex", threadId, provider: "claude", modelId: "opus" });
  await unlock();
  expect(pick()).toMatchObject({ ok: true, queued: true });
  settle();
  expect(await send("/secret PAYMENTS_KEY")).toEqual({ code: "refused", message: "Choose the agent for this chat first, then try again." });
  expect(pick()).toMatchObject({ ok: true, queued: false });
  expect(await send("/secret PAYMENTS_KEY")).toMatchObject({ ok: true });
}, 30_000);

test("a phone opens its own card with /secret, and what follows the name is dropped with nothing left of it", async () => {
  const { send, call, confirmed, last, settle, holds, launches, openSession: unlock, store, threadId, nextMinute } = world, value = letters(32);
  await unlock();
  // Still working: said in words the phone can show.
  expect(await send("/secret PAYMENTS_KEY " + value)).toEqual({ code: "refused", message: "Wait for the reply to finish, then try again." });
  settle();
  const long = "A_".repeat(30) + "B";
  for (const name of ["NODE_OPTIONS", long]) expect(await send("/secret " + name)).toMatchObject({ code: "refused", message: expect.stringMatching(/^Use a name like STRIPE_KEY/) });
  expect(holds(long)).toEqual([]);
  // An app that can't draw the card opens none.
  for (const reply of [await send("/secret PAYMENTS_KEY " + value, { askSecrets: undefined }), await send("/secret PAYMENTS_KEY " + value, {}, null)]) expect(reply).toMatchObject({ code: "refused" });
  expect((await last()).secretCard).toBeUndefined();

  const idempotencyKey = uuid(), opened = await send("/secret PAYMENTS_KEY " + value, { idempotencyKey });
  const turn = await last();
  expect(turn).toMatchObject({ prompt: "", secretCard: { name: "PAYMENTS_KEY", result: null } });
  expect(opened).toMatchObject({ ok: true, threadId, turnId: turn.turnId });
  // A lost reply finds the same card.
  expect(await send("/secret PAYMENTS_KEY " + value, { idempotencyKey })).toMatchObject({ turnId: turn.turnId, replayed: true });
  expect(await send("/secret PAYMENTS_KEY " + letters(32), { idempotencyKey })).toMatchObject({ turnId: turn.turnId });
  // Not a trace: the value on its own, or a digest that would confirm a guess.
  const { createHash } = await import("node:crypto");
  const digest = createHash("sha256").update(JSON.stringify(["chat.direct.send", threadId, "/secret PAYMENTS_KEY " + value, undefined, null])).digest("hex");
  expect([holds(value), holds(digest), launches.length]).toEqual([[], [], 1]);
  const card = { threadId, turn: turn.turnId, secretCard: turn.secretCard!["id"] };
  expect(await call("secret", { ...card, destination: "run", secretValue: value })).toMatchObject({ code: "passkey_step_up_required" });
  expect(await confirmed("secret", { ...card, destination: "run", secretValue: value })).toMatchObject({ ok: true });
  expect([launches.at(-1)!.env["TOOLROLL_TURN_VALUE"], launches.at(-1)!.written.includes(value), holds(value)]).toEqual([value, false, []]);
  settle();

  nextMinute();
  // Without a name the card takes one first, and never a value.
  await send("/secret " + value);
  const asking = await last(), ask = { threadId, turn: asking.turnId, secretCard: asking.secretCard!["id"] };
  expect(asking.secretCard).toMatchObject({ name: "", askName: true });
  for (const form of [{ destination: "run", secretValue: value }, { secretName: value }, { secretName: stripe() }, { secretName: "OTHER_KEY", secretValue: value }, { secretName: "OTHER_KEY", secretCard: "0".repeat(32) }])
    expect(await confirmed("secret", { ...ask, ...form }), JSON.stringify(Object.keys(form))).toMatchObject({ ok: false });
  clearPasskeyLeases(store);
  nextMinute();
  expect(await call("secret", { ...ask, secretName: "OTHER_KEY" })).toMatchObject({ code: "passkey_step_up_required" });
  await unlock();
  expect(await call("secret", { ...ask, secretName: "OTHER_KEY" })).toMatchObject({ code: "passkey_step_up_required" });
  expect(await confirmed("secret", { ...ask, secretName: "OTHER_KEY" })).toMatchObject({ ok: true, turnId: asking.turnId });
  expect((await last()).secretCard).toMatchObject({ id: ask.secretCard, name: "OTHER_KEY", result: null });
  expect([holds(value), launches.length]).toEqual([[], 2]);
}, 30_000);
