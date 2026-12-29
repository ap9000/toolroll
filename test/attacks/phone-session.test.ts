import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { openStore } from "../../src/store.js";
import { addApprover } from "../../src/scope.js";
import { createCompanionActions } from "../../src/companion/actions.js";
import { activePasskeyLease, PHONE_COVERAGE, provePhoneSecret, verifyPasskeyLease } from "../../src/companion/passkey-gate.js";
import type { CompanionReadRuntime } from "../../src/companion/reads.js";
import { activatePendingDevice, loadOrCreateCompanionHostKeys, revokeAccountPasskey, savePendingDevice } from "../../src/companion/store.js";
import { derivePasskeyUserHandle } from "../../src/companion/webauthn.js";
import { assertionPayload, enrollAndUnlock, simulatedPasskey } from "../webauthn-test-support.js";

test("a session cannot be moved, replayed after revocation or spent on a release, secret or other live act", async () => {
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
    const phone = pair("first", 1), other = pair("second", 4);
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
    expect(use("approve", other.deviceId)).toBe(false);
    expect(use("approve", phone.deviceId, "other")).toBe(false);
    for (const verb of ["release", "policy.secret", "policy.fast", "protected", "vote", "exception", "pair", "enroll", "policy", "unlock",
      "update", "update.start", "update.cancel", "update.rollback"] as const) {
      expect(PHONE_COVERAGE[verb]).toBe("live");
      expect(use(verb)).toBe(false);
    }
    await expect(actions.releaseApprove(phone, { task: "release", cardDigest: "a".repeat(64), useFreshSession: true }))
      .rejects.toMatchObject({ code: "passkey_step_up_required" });
    expect(provePhoneSecret(store, phone, null, "chat.direct.secret", { useFreshSession: true }, now)).toBeNull();
    await actions.passkeyLock(phone);
    expect(use("approve")).toBe(false);
    await unlock();
    expect(use("approve")).toBe(false);
    const lease = () => activePasskeyLease(store, phone.deviceId, accountName, now);
    expect(lease()?.session).toBe(true);
    store.close();
    store = openStore(path);
    expect(lease()).toBeNull();
    actions = connection();
    await unlock();
    expect(lease()?.session).toBe(true);
    expect(revokeAccountPasskey(store.handle, key.credentialId, accountName, now)).toBe(true);
    expect(lease()).toBeNull();
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
