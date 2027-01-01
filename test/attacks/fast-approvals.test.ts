import { expect, test } from "vitest";
import { withActor } from "../../src/actor.js";
import { createCompanionActions } from "../../src/companion/actions.js";
import type { PairedDevicePrincipal } from "../../src/companion/daemon.js";
import { activePasskeyLease, verifyPasskeyLease } from "../../src/companion/passkey-gate.js";
import type { CompanionReadRuntime } from "../../src/companion/reads.js";
import { activatePendingDevice, loadOrCreateCompanionHostKeys, savePendingDevice } from "../../src/companion/store.js";
import { derivePasskeyUserHandle } from "../../src/companion/webauthn.js";
import { changeFastApprovals, fastApprovalView } from "../../src/fast-approvals.js";
import { setOwnerMode } from "../../src/owner-mode.js";
import { ciProblem, releaseAutoApproves } from "../../src/release-auto.js";
import { addApprover } from "../../src/scope.js";
import { openStore, releaseAuthorityOfTask, type Store } from "../../src/store.js";
import { authorize, basis, check, green, held, seal } from "../auto-approve-world.js";
import { releaseFixture, RELEASE_NOW as now } from "../release-fixture.js";
import { enrollAndUnlock, simulatedPasskey } from "../webauthn-test-support.js";

const repo = "/project";
function owner(store: Store, project = repo) {
  setOwnerMode(store, "fast", "alex", now);
  return { by: "alex", now, projects: () => [project], visible: (path: string) => path === project };
}

async function unlock(store: Store, context: ReturnType<typeof owner>) {
  const runtime = { store, clock: () => now, managedRepos: context.projects, visible: context.visible, options: {} } as unknown as CompanionReadRuntime;
  const actions = createCompanionActions({ runtime, workspaceLabel: () => "Shop" });
  loadOrCreateCompanionHostKeys(store.handle, now);
  const { id, recoveryGeneration } = store.workspaceIdentity();
  const phone: PairedDevicePrincipal = { kind: "paired-device", deviceId: "dev-fast", accountName: "alex", workspaceId: id, recoveryGeneration, requestFromThisComputer: false };
  savePendingDevice(store.handle, { deviceId: phone.deviceId, accountName: "alex", deviceName: "Phone",
    phoneStaticPub: Buffer.alloc(32, 1), deviceRelayPub: Buffer.alloc(32, 2), devicePsk: Buffer.alloc(32, 3),
    recoveryGeneration, accountGeneration: store.accountOf("alex")!.generation, createdAt: now.toISOString() });
  expect(activatePendingDevice(store, phone.deviceId, now)).toBe("activated");
  await enrollAndUnlock(actions, phone, simulatedPasskey(), derivePasskeyUserHandle(id, "alex"));
  expect(activePasskeyLease(store, phone.deviceId, "alex", now)).not.toBeNull();
  return { actions, phone };
}

test("a revoked or non-standing phone cannot enable Fast, and a stale digest is refused", async () => {
  const store = openStore(":memory:");
  try {
    expect(addApprover(store, "alex", now).ok).toBe(true);
    const context = owner(store);
    const { actions, phone } = await unlock(store, context);
    const { digest } = fastApprovalView(store, context)!;
    await expect(actions.passkeyPolicy(phone, { action: "fast", on: true, digest: "0".repeat(64), useFreshSession: true }))
      .rejects.toMatchObject({ code: "changed" });
    expect(releaseAutoApproves(store, repo)).toBe(false);
    const { revokePairedDeviceRecord } = await import("../../src/companion/store.js");
    expect(revokePairedDeviceRecord(store.handle, phone.deviceId, now)).toBe(true);
    await expect(actions.passkeyPolicy(phone, { action: "fast", on: true, digest, useFreshSession: true }))
      .rejects.toMatchObject({ code: "standing_revoked" });
    expect(verifyPasskeyLease(store, { accountName: "alex", repo, now, verb: "policy", proof: { kind: "lease", deviceId: phone.deviceId } })).toMatchObject({ ok: false, code: "device_revoked" });
    expect(releaseAutoApproves(store, repo)).toBe(false);
  } finally { store.close(); }
});

test("a lead acting for the owner cannot enable Fast", () => {
  const store = openStore(":memory:");
  try {
    expect(addApprover(store, "alex", now).ok).toBe(true);
    const context = owner(store);
    const { digest } = fastApprovalView(store, context)!;
    withActor({ account: "alex", lead: true }, () => {
      expect(changeFastApprovals(store, context, true, digest, () => "password-now")).not.toBeNull();
    });
    expect(fastApprovalView(store, context)?.on).toBe(false);
    expect(releaseAutoApproves(store, repo)).toBe(false);
  } finally { store.close(); }
});

test("Fast cannot grant computer View or Control", async () => {
  const store = openStore(":memory:");
  try {
    expect(addApprover(store, "alex", now).ok).toBe(true);
    const context = owner(store);
    const { digest } = fastApprovalView(store, context)!;
    const before = store.projectSandbox(repo);
    expect(changeFastApprovals(store, context, true, digest, () => "password-now")).toBeNull();
    expect(store.projectSandbox(repo)).toEqual(before);
    expect(store.activeMode(repo, now)).toBeNull();
    const { actions, phone } = await unlock(store, context);
    for (const verb of ["view", "control"]) {
      await expect(actions.approvalChallenge(phone, { verb, useFreshSession: true })).rejects.toMatchObject({ code: "invalid_params" });
    }
    expect(store.projectSandbox(repo)).toEqual(before);
    expect(store.activeMode(repo, now)).toBeNull();
  } finally { store.close(); }
});

test("Fast still requires passing checks for the exact release candidate", () => {
  const store = openStore(":memory:");
  try {
    expect(addApprover(store, "alex", now).ok).toBe(true);
    const context = owner(store);
    expect(changeFastApprovals(store, context, true, fastApprovalView(store, context)!.digest, () => "password-now")).toBeNull();
    expect(releaseAutoApproves(store, repo)).toBe(true);
    const head = "a".repeat(40);
    const ci = green(head, now);
    expect(ciProblem(ci, head, now)).toBeNull();
    expect(ciProblem(ci, "b".repeat(40), now)).not.toBeNull();
    ci.runs[0]!.conclusion = "failure";
    expect(ciProblem(ci, head, now)).not.toBeNull();
  } finally { store.close(); }
});

test("Fast never promotes a release with failed CI to auto-green", () => {
  const f = held.fixture = releaseFixture({ approve: false });
  const context = owner(f.store, f.repo);
  const { digest } = fastApprovalView(f.store, context)!;
  expect(changeFastApprovals(f.store, context, true, digest, () => "password-now")).toBeNull();
  expect(authorize(f).ok).toBe(true);
  const ci = green(f.approved);
  ci.runs[0]!.conclusion = "failure";
  expect(seal(f, check(f), ci).ok).toBe(false);
  expect(basis(f)).not.toBe("auto-green");
  expect(releaseAuthorityOfTask(f.store, f.taskId)).toBeNull();
});
