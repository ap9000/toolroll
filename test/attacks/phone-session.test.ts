import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { openStore } from "../../src/store.js";
import { addApprover } from "../../src/scope.js";
import { createCompanionActions } from "../../src/companion/actions.js";
import { activePasskeyLease, PHONE_COVERAGE, provePhoneSecret, verifyPasskeyLease } from "../../src/companion/passkey-gate.js";
import type { CompanionReadRuntime } from "../../src/companion/reads.js";
import { activatePendingDevice, loadOrCreateCompanionHostKeys, revokeAccountPasskey, revokePairedDeviceRecord, savePendingDevice } from "../../src/companion/store.js";
import { derivePasskeyUserHandle } from "../../src/companion/webauthn.js";
import { assertionPayload, enrollAndUnlock, simulatedPasskey } from "../webauthn-test-support.js";

test("a paired phone proof cannot cross accounts or survive device revocation, and passkey leases still clear on lock/restart/passkey revoke", async () => {
  const dir = mkdtempSync(join(tmpdir(), "phone-session-")), path = join(dir, "state.db");
  let store = openStore(path);
  try {
    const now = new Date("2026-12-28T10:00:00Z"), accountName = "alex";
    expect(addApprover(store, accountName, now).ok).toBe(true);
    loadOrCreateCompanionHostKeys(store.handle, now);
    const { id: workspaceId, recoveryGeneration } = store.workspaceIdentity();
    const pair = (deviceId: string, byte: number) => {
      const p = { kind: "paired-device" as const, accountName, deviceId, workspaceId, recoveryGeneration, requestFromThisComputer: false as const };
      savePendingDevice(store.handle, { ...p, deviceName: deviceId, phoneStaticPub: Buffer.alloc(32, byte), deviceRelayPub: Buffer.alloc(32, byte + 1),
        devicePsk: Buffer.alloc(32, byte + 2), accountGeneration: store.accountOf(accountName)!.generation, createdAt: now.toISOString() });
      expect(activatePendingDevice(store, deviceId, now)).toBe("activated");
      return p;
    };
    const phone = pair("first", 1);
    const connection = () => createCompanionActions({ runtime: { store, clock: () => now } as CompanionReadRuntime, workspaceLabel: () => "Studio" });
    let actions = connection();
    const handle = derivePasskeyUserHandle(workspaceId, accountName), key = simulatedPasskey();
    await enrollAndUnlock(actions, phone, key, handle, { unlock: false });
    const unlock = async () => {
      const { challenge } = await actions.approvalChallenge(phone, { verb: "unlock", coverage: 1 }) as { challenge: string };
      await actions.passkeyUnlock(phone, { coverage: 1, challenge, assertion: assertionPayload(key, challenge, handle) });
      return challenge;
    };
    const sessionId = await unlock();
    const use = (verb: keyof typeof PHONE_COVERAGE, deviceId = phone.deviceId, account = accountName) =>
      verifyPasskeyLease(store, { accountName: account, repo: null, anyProject: true, now, verb, proof: { deviceId, sessionId, kind: "lease" } }).ok;
    expect(use("approve")).toBe(true);
    expect(use("approve", "unpaired")).toBe(false);
    expect(use("approve", phone.deviceId, "other")).toBe(false);
    for (const verb of ["release", "policy.secret", "policy.fast", "protected", "vote", "exception", "pair", "enroll", "policy", "unlock",
      "update", "update.start", "update.cancel", "update.rollback"] as const) {
      expect(PHONE_COVERAGE[verb]).toBe("live");
    }
    expect(provePhoneSecret(store, { ...phone, accountName: "other" }, null, "chat.direct.secret", { useFreshSession: true }, now)).toBeNull();
    const lease = () => activePasskeyLease(store, phone.deviceId, accountName, now);
    expect(lease()?.session).toBe(true);
    await actions.passkeyLock(phone);
    expect(lease()).toBeNull();
    await unlock();
    expect(lease()?.session).toBe(true);
    store.close();
    store = openStore(path);
    expect(lease()).toBeNull();
    actions = connection();
    await unlock();
    expect(lease()?.session).toBe(true);
    expect(revokeAccountPasskey(store.handle, key.credentialId, accountName, now)).toBe(true);
    expect(lease()).toBeNull();
    expect(revokePairedDeviceRecord(store.handle, phone.deviceId, now)).toBe(true);
    expect(use("approve")).toBe(false);
    expect(provePhoneSecret(store, phone, null, "chat.direct.secret", { useFreshSession: true }, now)).toBeNull();
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test.each(["background", "disconnected"] as const)("ending a %s phone session on the Mac prevents it from resuming", async event => {
  const { createDecisionServer, phoneActionsOf } = await import("../../src/serve.js");
  const { PersistentSessions, SESSION_COOKIE } = await import("../../src/server/session.js");
  const { serverRequest } = await import("../server-request.js");
  const { phoneActivity } = await import("../../src/companion/passkey-gate.js");
  const store = openStore(":memory:"), dir = mkdtempSync(join(tmpdir(), "phone-lock-"));
  const now = new Date("2026-12-28T12:00:00Z"), host = "127.0.0.1:49321";
  const operator = addApprover(store, "operator", now);
  if (!operator.ok || !["alex", "kim"].every(name => addApprover(store, name, now, { name: "operator", token: operator.token }).ok)) throw Error("approvers");
  if (!store.setAccountProjects("kim", [dir], "operator", now).ok) throw Error("limited");
  vi.useFakeTimers({ toFake: ["Date"], now });
  const server = createDecisionServer({ store, clock: () => now, allowedHosts: [host], repos: [dir], evidenceRoot: dir, configDir: dir });
  try {
    const { id: workspaceId, recoveryGeneration } = store.workspaceIdentity();
    const phone = { kind: "paired-device" as const, deviceId: "phone", accountName: "alex", workspaceId,
      recoveryGeneration, requestFromThisComputer: false as const };
    savePendingDevice(store.handle, { ...phone, deviceName: "My phone", phoneStaticPub: Buffer.alloc(32, 1),
      deviceRelayPub: Buffer.alloc(32, 2), devicePsk: Buffer.alloc(32, 3), createdAt: now.toISOString(),
      accountGeneration: store.approverGeneration("alex")! });
    expect(activatePendingDevice(store, phone.deviceId, now)).toBe("activated");
    const actions = phoneActionsOf(server)!, key = simulatedPasskey(), handle = derivePasskeyUserHandle(workspaceId, "alex");
    await enrollAndUnlock(actions, phone, key, handle, { coverage: 1 });
    const mac = (account: string) => {
      const id = account.charCodeAt(0).toString(16).repeat(32), csrf = "c".repeat(64);
      store.saveWebSession({ idHash: PersistentSessions.hash(id), account, csrf, role: "approver",
        generation: store.approverGeneration(account)!, createdAt: now.getTime(), lastSeen: now.getTime(), project: null, projectRevision: 0,
        ssoAt: null, agent: null, address: null, authority: "full", localGeneration: null, keyEpoch: null, keyHash: null });
      const headers = { host, origin: "http://" + host, cookie: SESSION_COOKIE + "=" + id, accept: "application/json" };
      return {
        list: async () => {
          const reply = await serverRequest(server, "/settings/phone?terminals=1", headers);
          expect(reply.status).toBe(200);
          return (JSON.parse(reply.body) as { unlocked: { device: string; session: string }[] }).unlocked;
        },
        end: async (session: string) => (await serverRequest(server, "/settings/phone/lock",
          { ...headers, "content-type": "application/x-www-form-urlencoded" },
          { method: "POST", body: new URLSearchParams({ csrf, device: phone.deviceId, session }).toString() })).status,
      };
    };
    const mine = mac("alex"), other = mac("kim"), owner = mac("operator");
    const [open] = await mine.list();
    expect(open?.device).toBe(phone.deviceId);
    phoneActivity(store, phone, now, event);
    const active = () => activePasskeyLease(store, phone.deviceId, phone.accountName, now);
    expect(active()).toBeNull();
    expect.soft(await mine.list()).toMatchObject([{ session: open!.session }]);
    expect.soft(await other.list()).toEqual([]);
    expect.soft(await other.end(open!.session)).toBe(409);
    expect.soft(await owner.list()).toMatchObject([{ session: open!.session }]);
    expect.soft(await mine.end(open!.session)).toBe(200);
    phoneActivity(store, phone, now, event === "background" ? "foreground" : "connected");
    expect(active()).toBeNull();
    expect(await mine.list()).toEqual([]);
    const { challenge } = await actions.approvalChallenge(phone, { verb: "unlock", coverage: 1 }) as { challenge: string };
    await actions.passkeyUnlock(phone, { coverage: 1, challenge, assertion: assertionPayload(key, challenge, handle) });
    expect(await mine.end(open!.session)).toBe(409);
    expect(active()?.id).toBe(challenge);
    expect(await owner.end(challenge)).toBe(200);
    expect(active()).toBeNull();
    const again = await actions.approvalChallenge(phone, { verb: "unlock", coverage: 1 }) as { challenge: string };
    await actions.passkeyUnlock(phone, { coverage: 1, challenge: again.challenge, assertion: assertionPayload(key, again.challenge, handle) });
    phoneActivity(store, phone, now, event);
    now.setTime(now.getTime() + 120_000);
    expect(await mine.list()).toEqual([]);
  } finally {
    vi.useRealTimers();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
