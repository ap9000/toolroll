import { randomBytes } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { cleanTempDirs, mkTempDir } from "../../src/agent-thread/_test-kit.js";
import { DirectChatHost } from "../../src/agent-thread/direct-host.js";
import { parkSecret } from "../../src/agent-thread/secret-request.js";
import { createCompanionActions } from "../../src/companion/actions.js";
import { CompanionDaemonEngine } from "../../src/companion/daemon.js";
import { createCompanionDirectChat } from "../../src/companion/direct-chat.js";
import { setPasskeyApprovalWindowMinutes } from "../../src/companion/passkey-gate.js";
import type { CompanionReadRuntime } from "../../src/companion/reads.js";
import { revokePairedDeviceRecord } from "../../src/companion/store.js";
import { derivePasskeyUserHandle } from "../../src/companion/webauthn.js";
import { addApprover } from "../../src/scope.js";
import { openStore, recordDirectChatTools } from "../../src/store.js";
import { makeTurnSpec } from "../claude-chat.js";
import { EngineWire, PairingPhone, PhoneSession } from "../companion-phone.js";
import { enrollAndUnlock, simulatedPasskey } from "../webauthn-test-support.js";

test("only the unlocked paired owner answers once and a lost reply needs no value", async () => {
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
      expect(await session.call("device.hello", { features })).toMatchObject({ ok: true });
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
    const answer = async (args = params) => {
      const response = await session.call(method, args);
      replies.push(response);
      return response;
    };
    expect(await answer()).toMatchObject({ ok: false, code: "passkey_step_up_required" });
    setPasskeyApprovalWindowMinutes(store, 15);
    const actions = createCompanionActions({ runtime: runtime as CompanionReadRuntime, workspaceLabel: () => "Shop" });
    await enrollAndUnlock(actions, principal, simulatedPasskey(), derivePasskeyUserHandle(principal.workspaceId, owner));
    await expect(directChat.call({ ...principal, accountName: "another" }, method, params)).rejects.toMatchObject({ code: "standing_revoked" });
    visible = false;
    expect(await answer()).toMatchObject({ ok: false, code: "not_found" });
    visible = true;
    expect(await answer({ ...params, secretCard: "0".repeat(32) })).toMatchObject({ result: { ok: false } });
    store.handle.prepare("UPDATE direct_chat_tool_delivery SET tools_json=json_set(tools_json,'$.secret.at',?)").run(new Date(0).toISOString());
    expect(await answer()).toMatchObject({ result: { ok: false } });
    store.handle.prepare("UPDATE direct_chat_tool_delivery SET tools_json=json_set(tools_json,'$.secret.at',?)").run(now.toISOString());
    expect(await answer({ ...params, secretValue: value + "\n" })).toMatchObject({ result: { ok: false } });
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
    expect(await answer()).toMatchObject({ result: { ok: true } });
    expect(await answer()).toMatchObject({ result: { ok: false } });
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
