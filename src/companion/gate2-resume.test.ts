import { endedCheckout } from "../../test/ended-checkout.js";
import { planApprovalFor } from "../plan-approval.js";
/**
 * `task.resume` (ADR 0005 Gate 2, ADR 0006 Slice 3): lifting a stop from the iPhone app takes a live passkey bound to the
 * exact task, stopped attempt and stop as it stands, verified and consumed in the same transaction as the resume — or this
 * phone's approvals window (owner decision, 2026-11-29), re-proved in that transaction. Never a card's tap, never under the
 * lead's chain, never a stop that moved on.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withActor } from "../actor.js";
import { acquire, finalize } from "../claim.js";
import { verifyApproverStanding } from "../principal.js";
import { fileTaskProposal } from "../proposal.js";
import { register } from "../runner.js";
import { addApprover, approve, propose } from "../scope.js";
import { openStore, verifiedAuthor, type Store } from "../store.js";
import { PHONE_RESUME_PASSKEY, requestTaskStop, resumeTaskStop, RESUME_PROVED_ACTION } from "../task-control.js";
import { assertionPayload, registrationPayload, simulatedPasskey, type SimulatedPasskey } from "../../test/webauthn-test-support.js";
import { createCompanionActions, type CompanionActionHandlers } from "./actions.js";
import type { PairedDevicePrincipal } from "./daemon.js";
import { activePasskeyLease } from "./passkey-gate.js";
import type { CompanionReadRuntime } from "./reads.js";
import { activatePendingDevice, getPasskeyChallenge, pruneDeviceIdempotency, revokePairedDeviceRecord, savePendingDevice } from "./store.js";
import { derivePasskeyUserHandle } from "./webauthn.js";

const T0 = new Date("2026-11-29T10:00:00.000Z");
const DEVICE = "dev_0f1e2d3c4b5a6978";

describe("task.resume: lifting a stop from the iPhone app", () => {
  let root: string, repo: string, store: Store, actions: CompanionActionHandlers, principal: PairedDevicePrincipal, key: SimulatedPasskey, token: string;
  const now = T0;

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "gate2-resume-")));
    repo = join(root, "shop");
    mkdirSync(repo);
    store = openStore(join(root, "orders.db"));
    const account = addApprover(store, "alex", now);
    if (!account.ok) throw Error("account");
    token = account.token;
    for (const phase of ["plan", "build", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "fixture", now);
    if (!fileTaskProposal(store, { id: "t-1", title: "Tidy the footer", repo, filedVia: "cli" }, now).ok) throw Error("task");
    const runtime = {
      store, clock: () => now, evidenceRoot: root, visible: (r: string | null) => r !== null, familyOf: (id: string) => store.taskFamilyOf(id, null, true),
      runVisible: () => true, taskRepoOf: () => repo, workAccess: () => ({ ok: true }) as never, options: {} as never, liveCeiling: () => ({ repos: new Set([repo]), roots: new Set([repo]) }),
    } as unknown as CompanionReadRuntime;
    actions = createCompanionActions({ runtime, workspaceLabel: () => "Shop" });
    const identity = store.workspaceIdentity();
    savePendingDevice(store.handle, { deviceId: DEVICE, accountName: "alex", deviceName: "iPhone", phoneStaticPub: Buffer.alloc(32, 7), deviceRelayPub: Buffer.alloc(32, 8),
      devicePsk: Buffer.alloc(32, 9), recoveryGeneration: identity.recoveryGeneration, accountGeneration: store.accountOf("alex")!.generation, createdAt: now.toISOString() });
    expect(activatePendingDevice(store, DEVICE, now)).toBe("activated");
    principal = { kind: "paired-device", deviceId: DEVICE, accountName: "alex", workspaceId: identity.id, recoveryGeneration: identity.recoveryGeneration, requestFromThisComputer: false };
    key = simulatedPasskey();
    actions.openEnrollmentWindow("alex", DEVICE);
    const begin = await actions.passkeyRegisterBegin(principal, {}) as { challenge: string };
    expect(await actions.passkeyRegisterFinish(principal, { challenge: begin.challenge, ...registrationPayload(key, begin.challenge), label: "iPhone" })).toMatchObject({ ok: true });
  });
  afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

  function stopped(): number {
    propose(store, { taskId: "t-1", goal: "Tidy the footer.", now });
    expect(approve(store, "t-1", "alex", now, store.getScope("t-1")!.digest, token).ok).toBe(true);
    register(store, { name: "worker", host: "test", capacity: 1, repos: [repo], now, newToken: () => "worker-token" });
    const ref = store.lookupRef("t-1")!, claim = acquire(store, ref.id, "worker", { token: "worker-token", now, newLeaseId: () => "lease-1" });
    if (!claim.ok) throw Error(claim.reason);
    const route = store.routeAuthorityFor(ref.id, "builder");
    if (!route?.ok) throw Error("route");
    const run = store.startRun({ taskRef: ref.id, leaseId: claim.claim.leaseId, runner: "worker", branch: "fixture", worktree: repo, route: route.stamp, now });
    expect(requestTaskStop(store, { taskId: "t-1", runId: run, by: "alex", via: "web" }, now).ok).toBe(true);
    finalize(store, claim.claim.leaseId, { kind: "interrupted", runId: run, taskId: "t-1", stopRun: run, now });
    return run;
  }
  const userHandle = () => derivePasskeyUserHandle(store.workspaceIdentity().id, "alex");
  async function challenge(runId: number, verb = "resume"): Promise<{ challenge: string; wording: string; freshApproved: boolean }> {
    return await actions.approvalChallenge(principal, { verb, task: "t-1", runId, ...(verb === "approve" ? { digest: planApprovalFor(store, root, "t-1", now)!.digest } : {}) }) as never;
  }
  const resume = (runId: number, signed: string, idempotencyKey: string = crypto.randomUUID()) =>
    actions.taskResume(principal, { task: "t-1", runId, challenge: signed, assertion: assertionPayload(key, signed, userHandle()), idempotencyKey });
  const ledger = (action: string) => store.handle.prepare("SELECT outcome, detail FROM action_ledger WHERE action = ?").all(action);

  test("a live passkey for exactly this stop lifts it, as the phone's, with its proof; a replay is the same answer", async () => {
    const run = stopped();
    endedCheckout(store, run, root);
    const asked = await challenge(run);
    expect(asked.freshApproved).toBe(false);
    expect(asked.wording).toBe(`Resume task t-1 from attempt #${run}`);
    const idempotencyKey = crypto.randomUUID();
    const done = await resume(run, asked.challenge, idempotencyKey);
    expect(done).toMatchObject({ ok: true, resumed: true, task: "t-1", runId: run });
    expect(store.stopOf(run)).toMatchObject({ resumedVia: "phone", resumedBy: expect.stringContaining("alex") });
    expect(getPasskeyChallenge(store.handle, asked.challenge)?.consumedAt).not.toBeNull();
    const proof = ledger(RESUME_PROVED_ACTION);
    expect(proof).toHaveLength(1);
    expect(JSON.parse(String(proof[0]!["detail"]))).toMatchObject({ verb: "resume", digest: `${run}@${store.stopOf(run)!.requestedAt}`, dev: DEVICE });
    // A live resume opens this phone's approvals window (owner decision, 2026-11-29), as a routine approval does.
    expect(activePasskeyLease(store, DEVICE, "alex", now)).not.toBeNull();
    expect(await resume(run, asked.challenge, idempotencyKey)).toEqual(done);
    expect(ledger(RESUME_PROVED_ACTION)).toHaveLength(1);
  });

  test("inside this phone's approvals window a resume needs no new passkey; without the window useFreshSession is refused", async () => {
    const run = stopped();
    await expect(Promise.resolve(actions.taskResume(principal, { task: "t-1", runId: run, useFreshSession: true, challenge: "", idempotencyKey: crypto.randomUUID() })))
      .rejects.toMatchObject({ code: "passkey_step_up_required" });
    expect(store.stopOf(run)?.resumedAt ?? null).toBeNull();
    const unlock = await actions.approvalChallenge(principal, { verb: "unlock" }) as { challenge: string };
    await actions.passkeyUnlock(principal, { challenge: unlock.challenge, assertion: assertionPayload(key, unlock.challenge, userHandle()) });
    expect(await actions.taskResume(principal, { task: "t-1", runId: run, useFreshSession: true, challenge: "", idempotencyKey: crypto.randomUUID() }))
      .toMatchObject({ ok: true, resumed: true });
    expect(store.stopOf(run)).toMatchObject({ resumedVia: "phone" });
    expect(ledger(RESUME_PROVED_ACTION)).toMatchObject([{ outcome: "passkey-fresh" }]);
  });

  test("an assertion for another verb (an approval) can't resume", async () => {
    const run = stopped();
    // A fresh plan to approve, so an approve challenge can be minted beside the stop.
    propose(store, { taskId: "t-1", goal: "Tidy the footer, and the header.", now });
    const approval = await challenge(run, "approve");
    await expect(Promise.resolve(resume(run, approval.challenge))).rejects.toMatchObject({ code: "passkey_failed" });
    expect(store.stopOf(run)?.resumedAt ?? null).toBeNull();
    expect(getPasskeyChallenge(store.handle, approval.challenge)?.consumedAt ?? null).toBeNull();
  });

  test("a stop that moved on since the challenge refuses as changed: nothing resumed, nothing consumed", async () => {
    const run = stopped();
    const asked = await challenge(run);
    // Resumed on the Mac meanwhile, then stopped again on a new attempt is a different stop; resumed is enough here.
    expect(resumeTaskStop(store, { taskId: "t-1", runId: run, by: verifiedAuthor("alex"), via: "web" }, now).ok).toBe(true);
    await expect(Promise.resolve(resume(run, asked.challenge))).rejects.toMatchObject({ code: "changed" });
    expect(store.stopOf(run)?.resumedVia).toBe("web");
    expect(getPasskeyChallenge(store.handle, asked.challenge)?.consumedAt ?? null).toBeNull();
    expect(ledger(RESUME_PROVED_ACTION)).toHaveLength(0);
  });

  test("a removed iPhone can't resume, even with a challenge it minted before", async () => {
    const run = stopped();
    const asked = await challenge(run);
    revokePairedDeviceRecord(store.handle, DEVICE, now);
    await expect(Promise.resolve(resume(run, asked.challenge))).rejects.toMatchObject({ code: "standing_revoked" });
    expect(store.stopOf(run)?.resumedAt ?? null).toBeNull();
  });

  test("the domain door: a phone without a passkey, a passkey from any other road, or under the lead's chain never resumes", async () => {
    const run = stopped();
    const asked = await challenge(run);
    const proof = { kind: "assertion" as const, deviceId: DEVICE, challenge: asked.challenge, assertion: assertionPayload(key, asked.challenge, userHandle()) };
    expect(resumeTaskStop(store, { taskId: "t-1", runId: run, by: "alex", via: "phone" }, now)).toMatchObject({ ok: false, reason: "review", detail: PHONE_RESUME_PASSKEY });
    expect(resumeTaskStop(store, { taskId: "t-1", runId: run, by: "alex", via: "web", passkey: { accountName: "alex", proof } }, now)).toMatchObject({ ok: false, reason: "review" });
    expect(withActor({ account: "alex", lead: true }, () => resumeTaskStop(store, { taskId: "t-1", runId: run, by: "alex", via: "phone", passkey: { accountName: "alex", proof } }, now)))
      .toMatchObject({ ok: false, reason: "review" });
    expect(store.stopOf(run)?.resumedAt ?? null).toBeNull();
    expect(getPasskeyChallenge(store.handle, asked.challenge)?.consumedAt ?? null).toBeNull();
    // Another account's assertion over the same stop: the challenge names this phone's account, so it's refused.
    expect(resumeTaskStop(store, { taskId: "t-1", runId: run, by: "sam", via: "phone", passkey: { accountName: "sam", proof } }, now)).toMatchObject({ ok: false, reason: "passkey" });
    expect(store.stopOf(run)?.resumedAt ?? null).toBeNull();
    void verifyApproverStanding;
  });

  test("a resume's receipt lasts for the pairing (Codex final #6): a replay days later gets the same answer, not a second act", async () => {
    const run = stopped();
    const asked = await challenge(run);
    const key = crypto.randomUUID();
    const done = await resume(run, asked.challenge, key);
    pruneDeviceIdempotency(store.handle, new Date(T0.getTime() + 3 * 24 * 3_600_000));
    expect(await resume(run, asked.challenge, key)).toEqual(done);
    expect(store.handle.prepare("SELECT state FROM device_idempotency WHERE idempotency_key = ?").get(key)).toEqual({ state: "completed" });
  });
});

