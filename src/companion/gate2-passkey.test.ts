/**
 * Gate 2 Passkey Phone Approvals Security & Transactional Verification Suite
 * (`docs/adr/0005-passkey-phone-approvals.md`, `docs/plans/companion-app/threat-model-and-routes.md` §5 items 6–7).
 *
 * Covers:
 * - Pure-Node WebAuthn ES256/P-256 registration & assertion verification (UP/UV/AT, rpIdHash, origin, userHandle,
 *   signature, signCount 0->0 and monotonic, duplicate credentialId, off-curve/non-P-256 rejection, unique user.id
 *   per workspaceId).
 * - Enrollment consent window enforcement, single-use challenges, expiry, cross-device/cross-account/cross-verb replay.
 * - `passkey_required_approvals` policy refusing `chat` (chat-code) approvals while permitting Passkey approvals.
 * - Real transactional per-verb gates (`task.approve`, `task.accept`, `task.land`, `task.ship`) writing honest ADR 0005
 *   audit proofs inside the domain transaction and refusing stale targets.
 * - `device_idempotency` state machine: completed replay, 409 payload/method conflict, in_flight -> in_progress,
 *   startup reconciliation (`in_flight -> unknown -> outcome_unknown`), and 24h / 1,000-row retention pruning.
 */

import { endedCheckout } from "../../test/ended-checkout.js";
import { planApprovalFor } from "../plan-approval.js";
import { describe, expect, test, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { ACCEPT_PROVED_ACTION, acceptAndCompleteAsOperator, assignmentOf } from "../assignment.js";
import { verifyApproverByPassword } from "../principal.js";
import { LAND_PROVED_ACTION } from "../local-landing.js";
import { MERGE_PROVED_ACTION } from "../pull-request-flow.js";
import { APPROVAL_PROOF, addApprover, approvalOf, approve, personApprovalOf, proofDetailOf } from "../scope.js";
import { createCompanionActions, CompanionActionError, PASSKEY_ENROLLMENT_WINDOW_MS } from "./actions.js";
import { closePasskeySetup, openPasskeySetupForPairedPhone, type PhoneService } from "../server/phone-engine-api.js";
import { createCompanionReads } from "./reads.js";
import type { PairedDevicePrincipal } from "./daemon.js";
import { setPasskeyApprovalWindowMinutes, setPasskeyRequiredForApprovals, activePasskeyLease, startPasskeyLease } from "./passkey-gate.js";
import { claimDeviceIdempotency, listActiveAccountPasskeys, pruneDeviceIdempotency, reconcileIdempotencyOnStartup, revokeAccountPasskey, settleDeviceIdempotency, revokePairedDeviceRecord, getPasskeyChallenge } from "./store.js";
import { derivePasskeyUserHandle, PASSKEY_RP_ID, verifyAssertionResponse, verifyRegistrationResponse, passkeyProofDetail } from "./webauthn.js";
import { storeEvidence } from "../evidence.js";
import { scopeApprovedForDispatch } from "../dispatch.js";
import { run as execRun } from "../exec.js";
import type { PublishExec } from "../publish.js";
import { T0, DEVICE_1, DEVICE_2, REPO, type SimulatedPasskey, createSimulatedPasskey, buildRegistrationPayload, buildAssertionPayload, evidenceRoot, store, now, principal, actions, runtime, alexToken, pairDevice, enrollKey, createTaskWithScope, seedReviewableResult, seedPullRequest, setNow } from "../../test/gate2-world.js";

describe("Gate 2: WebAuthn verifier, Passkey enrollment, per-verb transactions, and idempotency", () => {
  describe("WebAuthn registration and verifier invariants", () => {
    test("rejects registration when Mac enrollment window is closed, succeeds when open, and blocks duplicate credentialId", async () => {
      await expect(actions.passkeyRegisterBegin(principal, {})).rejects.toMatchObject({ code: "enrollment_closed" });

      const key = createSimulatedPasskey();
      await enrollKey(key);

      const status = (await actions.passkeyStatus(principal)) as { registered: boolean; count: number; enrollmentOpen: boolean; rpId: string; windowMinutes: number; freshUntil: string | null };
      expect(status).toEqual({ fast: expect.objectContaining({ on: false, digest: expect.any(String) }), registered: true, count: 1, enrollmentOpen: false, rpId: PASSKEY_RP_ID, windowMinutes: 60, freshUntil: null,
        // A pairing from before v193 keeps the workspace's window.
        policy: { minutes: 60, source: "workspace", words: "Ask once an hour", choices: [0, 15, 60, 480] } });

      // Duplicate credentialId must be rejected even with a brand-new enrollment window.
      actions.openEnrollmentWindow("alex", principal.deviceId);
      const begin2 = (await actions.passkeyRegisterBegin(principal, {})) as { challenge: string };
      const dupPayload = buildRegistrationPayload(key, begin2.challenge);
      await expect(actions.passkeyRegisterFinish(principal, { challenge: begin2.challenge, ...dupPayload }))
        .rejects.toMatchObject({ code: "passkey_failed" });
    });

    test("rejects replayed, expired, and cross-device registration challenges", async () => {
      const key1 = createSimulatedPasskey("cred-1");
      const key2 = createSimulatedPasskey("cred-2");
      const otherDev = pairDevice(DEVICE_2, "alex");

      actions.openEnrollmentWindow("alex", null);
      const begin = (await actions.passkeyRegisterBegin(principal, {})) as { challenge: string };

      // Cross-device attempt with principal's challenge is refused.
      await expect(actions.passkeyRegisterFinish(otherDev, {
        challenge: begin.challenge,
        ...buildRegistrationPayload(key2, begin.challenge),
      })).rejects.toMatchObject({ code: "passkey_failed" });

      // Expired challenge is refused.
      setNow(new Date(T0.getTime() + 125_000));
      await expect(actions.passkeyRegisterFinish(principal, {
        challenge: begin.challenge,
        ...buildRegistrationPayload(key1, begin.challenge),
      })).rejects.toMatchObject({ code: "passkey_failed" });

      // Fresh challenge succeeds once; replay fails.
      setNow(new Date(T0.getTime() + 130_000));
      actions.openEnrollmentWindow("alex", principal.deviceId);
      const fresh = (await actions.passkeyRegisterBegin(principal, {})) as { challenge: string };
      const reg = buildRegistrationPayload(key1, fresh.challenge);
      await actions.passkeyRegisterFinish(principal, { challenge: fresh.challenge, ...reg });
      actions.openEnrollmentWindow("alex", principal.deviceId);
      await expect(actions.passkeyRegisterFinish(principal, { challenge: fresh.challenge, ...reg }))
        .rejects.toMatchObject({ code: "passkey_failed" });
    });

    test("verifier rejects bad origin, bad rpIdHash, UP=0, UV=0, AT=0, non-P-256 algorithm, and off-curve point", () => {
      const key = createSimulatedPasskey();
      const ch = "challenge_abc_123";

      expect(verifyRegistrationResponse({ payload: buildRegistrationPayload(key, ch), expectedChallenge: ch }).ok).toBe(true);
      expect(verifyRegistrationResponse({ payload: buildRegistrationPayload(key, ch, { origin: "https://evil.example" }), expectedChallenge: ch }))
        .toMatchObject({ ok: false, code: "origin_mismatch" });
      expect(verifyRegistrationResponse({ payload: buildRegistrationPayload(key, ch, { rpId: "evil.example" }), expectedChallenge: ch }))
        .toMatchObject({ ok: false, code: "rp_id_mismatch" });
      expect(verifyRegistrationResponse({ payload: buildRegistrationPayload(key, ch, { flags: 0x04 | 0x40 }), expectedChallenge: ch }))
        .toMatchObject({ ok: false, code: "user_presence_required" });
      expect(verifyRegistrationResponse({ payload: buildRegistrationPayload(key, ch, { flags: 0x01 | 0x40 }), expectedChallenge: ch }))
        .toMatchObject({ ok: false, code: "user_verification_required" });
      expect(verifyRegistrationResponse({ payload: buildRegistrationPayload(key, ch, { flags: 0x01 | 0x04 }), expectedChallenge: ch }))
        .toMatchObject({ ok: false, code: "attested_credential_missing" });
      expect(verifyRegistrationResponse({
        payload: buildRegistrationPayload(key, ch, { coseOverrides: new Map([[3, -257]]) }),
        expectedChallenge: ch,
      })).toMatchObject({ ok: false, code: "unsupported_algorithm" });
      expect(verifyRegistrationResponse({
        payload: buildRegistrationPayload(key, ch, { coseOverrides: new Map([[-2, Buffer.alloc(32, 1)], [-3, Buffer.alloc(32, 1)]]) }),
        expectedChallenge: ch,
      })).toMatchObject({ ok: false, code: "invalid_public_key" });
    });

    test("derives distinct 32-byte user.id across two workspaces for the same accountName", () => {
      const h1 = derivePasskeyUserHandle("ws-first", "alex");
      const h2 = derivePasskeyUserHandle("ws-second", "alex");
      expect(h1.length).toBe(32);
      expect(h2.length).toBe(32);
      expect(h1.equals(h2)).toBe(false);
    });

    test("assertion verifier checks userHandle, origin, rpIdHash, UP, UV, signature, and signCount (0->0 ok, non-monotonic rejected)", () => {
      const key = createSimulatedPasskey();
      const ch = "assert_ch_1";
      const reg = verifyRegistrationResponse({ payload: buildRegistrationPayload(key, ch), expectedChallenge: ch });
      if (!reg.ok) throw new Error("reg failed");
      const userHandle = derivePasskeyUserHandle("ws-1", "alex");
      const otherHandle = derivePasskeyUserHandle("ws-2", "alex");

      // 0 -> 0 accepted (Apple iCloud synced passkeys).
      expect(verifyAssertionResponse({
        payload: buildAssertionPayload(key, ch, userHandle, { signCount: 0 }),
        expectedChallenge: ch,
        expectedUserHandle: userHandle,
        storedPublicKeySpki: reg.publicKeySpki,
        storedSignCount: 0,
      }).ok).toBe(true);

      // Strictly increasing non-zero signCount accepted; non-monotonic rejected.
      expect(verifyAssertionResponse({
        payload: buildAssertionPayload(key, ch, userHandle, { signCount: 5 }),
        expectedChallenge: ch,
        expectedUserHandle: userHandle,
        storedPublicKeySpki: reg.publicKeySpki,
        storedSignCount: 4,
      }).ok).toBe(true);
      expect(verifyAssertionResponse({
        payload: buildAssertionPayload(key, ch, userHandle, { signCount: 4 }),
        expectedChallenge: ch,
        expectedUserHandle: userHandle,
        storedPublicKeySpki: reg.publicKeySpki,
        storedSignCount: 4,
      })).toMatchObject({ ok: false, code: "sign_count_regression" });

      // Wrong userHandle, origin, rpIdHash, UP=0, UV=0, bad signature all rejected.
      expect(verifyAssertionResponse({
        payload: buildAssertionPayload(key, ch, otherHandle),
        expectedChallenge: ch,
        expectedUserHandle: userHandle,
        storedPublicKeySpki: reg.publicKeySpki,
        storedSignCount: 0,
      })).toMatchObject({ ok: false, code: "user_handle_mismatch" });
      expect(verifyAssertionResponse({
        payload: buildAssertionPayload(key, ch, userHandle, { origin: "https://phish.example" }),
        expectedChallenge: ch,
        expectedUserHandle: userHandle,
        storedPublicKeySpki: reg.publicKeySpki,
        storedSignCount: 0,
      })).toMatchObject({ ok: false, code: "origin_mismatch" });
      expect(verifyAssertionResponse({
        payload: buildAssertionPayload(key, ch, userHandle, { rpId: "phish.example" }),
        expectedChallenge: ch,
        expectedUserHandle: userHandle,
        storedPublicKeySpki: reg.publicKeySpki,
        storedSignCount: 0,
      })).toMatchObject({ ok: false, code: "rp_id_mismatch" });
      expect(verifyAssertionResponse({
        payload: buildAssertionPayload(key, ch, userHandle, { flags: 0x04 }),
        expectedChallenge: ch,
        expectedUserHandle: userHandle,
        storedPublicKeySpki: reg.publicKeySpki,
        storedSignCount: 0,
      })).toMatchObject({ ok: false, code: "user_presence_required" });
      expect(verifyAssertionResponse({
        payload: buildAssertionPayload(key, ch, userHandle, { flags: 0x01 }),
        expectedChallenge: ch,
        expectedUserHandle: userHandle,
        storedPublicKeySpki: reg.publicKeySpki,
        storedSignCount: 0,
      })).toMatchObject({ ok: false, code: "user_verification_required" });
      expect(verifyAssertionResponse({
        payload: buildAssertionPayload(key, ch, userHandle, { corruptSignature: true }),
        expectedChallenge: ch,
        expectedUserHandle: userHandle,
        storedPublicKeySpki: reg.publicKeySpki,
        storedSignCount: 0,
      })).toMatchObject({ ok: false, code: "signature_invalid" });
    });
  });

  describe("Per-verb transactional gates, cross-verb replay, revocation, and chat-code policy", () => {
    test("a plan approved from the phone's plan screen: the terms it showed are the plan it seals, and changed terms are refused", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const { scopeDigest: digest, taskRef } = createTaskWithScope("t-approve-terms");
      const route = store.routeAuthorityFor(taskRef, "planner");
      if (!route?.ok) throw new Error("planner route unavailable");
      const planner = store.startRun({ taskRef, role: "planner", runner: "fixture", leaseId: "plan", branch: "work", worktree: REPO, now,
        route: route.stamp });
      storeEvidence(store, evidenceRoot, planner, "plan", "plan.md", Buffer.from("First plan"), "planner", now);
      store.finishRun(planner, { outcome: "built", now });
      const fingerprint = () => planApprovalFor(store, evidenceRoot, "t-approve-terms", now)!.digest;
      for (const key of ["stale", "rule-off"]) {
        store.holdOwned({ taskRef, ownerKind: "backoff", ownerId: `${key}:${taskRef}`, reason: "Approve the changed plan.", until: null }, now);
      }
      const userHandle = derivePasskeyUserHandle(store.workspaceIdentity().id, "alex");
      const shown = fingerprint();
      expect(shown).not.toBe(digest);

      await expect(actions.approvalChallenge(principal, { verb: "approve", task: "t-approve-terms", digest: "0".repeat(32) })).rejects.toMatchObject({ code: "refused" });
      const asked = (await actions.approvalChallenge(principal, { verb: "approve", task: "t-approve-terms", digest: shown })) as { challenge: string };
      const assertion = buildAssertionPayload(key, asked.challenge, userHandle);
      const send = (seen: string) => actions.taskApprove(principal, {
        task: "t-approve-terms", digest: seen, challenge: asked.challenge, idempotencyKey: randomUUID(), assertion,
      });
      storeEvidence(store, evidenceRoot, planner, "plan", "plan-edit.md", Buffer.from("Changed plan"), "operator", now);
      await expect(actions.approvalChallenge(principal, { verb: "approve", task: "t-approve-terms", digest: shown }))
        .rejects.toMatchObject({ code: "refused", message: expect.stringContaining("plan changed") });
      await expect(send(shown)).rejects.toMatchObject({ code: "refused", message: expect.stringContaining("plan changed") });
      expect(approvalOf(store.getScope("t-approve-terms")).approved).toBe(false);
      await expect(send("0".repeat(32))).rejects.toBeTruthy();
      expect(approvalOf(store.getScope("t-approve-terms")).approved).toBe(false);
      expect(store.activeHolds(taskRef, now)).toHaveLength(2);
      const edited = fingerprint();
      expect(edited).not.toBe(shown);
      await expect(send(edited)).rejects.toMatchObject({ code: "refused" });
      await expect(send(digest)).rejects.toMatchObject({ code: "refused" });
      expect(store.handle.prepare("SELECT 1 FROM action_ledger WHERE task_id = ? AND action = ?").all("t-approve-terms", APPROVAL_PROOF)).toHaveLength(0);
      const fresh = await actions.approvalChallenge(principal, { verb: "approve", task: "t-approve-terms", digest: edited }) as { challenge: string };
      expect(await actions.taskApprove(principal, { task: "t-approve-terms", digest: edited, challenge: fresh.challenge,
        idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, fresh.challenge, userHandle) })).toMatchObject({ ok: true, approved: true, digest });
      expect(store.activeHolds(taskRef, now)).toEqual([]);
      expect(personApprovalOf(store, "t-approve-terms")).toMatchObject({ ok: true, by: "alex", method: "passkey" });
    });

    test("task.approve verifies passkey inside transaction, writes honest ADR 0005 APPROVAL_PROOF, blocks replay & revoked cred", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const { digest, scopeDigest } = createTaskWithScope("t-approve-1");
      const userHandle = derivePasskeyUserHandle(store.workspaceIdentity().id, "alex");

      const ch = (await actions.approvalChallenge(principal, { verb: "approve", task: "t-approve-1", digest })) as {
        challenge: string;
        verb: string;
      };
      expect(ch.verb).toBe("approve");
      const other = await actions.approvalChallenge(principal, { verb: "approve", task: "t-approve-1", digest, forceFresh: true }) as { challenge: string };
      const assertion = buildAssertionPayload(key, ch.challenge, userHandle);

      const res = (await actions.taskApprove(principal, {
        task: "t-approve-1",
        digest,
        challenge: ch.challenge,
        idempotencyKey: randomUUID(),
        assertion,
      })) as { ok: boolean; approved: boolean };
      expect(res).toMatchObject({ ok: true, approved: true });

      // Approved in store under person basis and honest ADR 0005 audit wording.
      const approval = approvalOf(store.getScope("t-approve-1"));
      expect(approval.approved).toBe(true);
      if (approval.approved) expect(approval.by).toBe("alex");
      expect(personApprovalOf(store, "t-approve-1")).toMatchObject({ ok: true, by: "alex", method: "passkey" });
      const proofRow = store.handle
        .prepare("SELECT outcome, detail FROM action_ledger WHERE task_id = ? AND action = ? ORDER BY id DESC LIMIT 1")
        .get("t-approve-1", APPROVAL_PROOF) as { outcome: string; detail: string } | undefined;
      expect(proofRow?.outcome).toBe("passkey");
      const detail = JSON.parse(proofRow!.detail) as { dev: string; verb: string; digest: string };
      expect(detail).toMatchObject({ dev: principal.deviceId, verb: "approve", digest: scopeDigest });
      expect(proofRow!.detail.toLowerCase()).not.toContain("face id");
      expect(proofDetailOf(proofRow!.detail)).toEqual({ at: now.toISOString(), digest: scopeDigest });

      // A second, independently issued challenge can't repeat the first approval or attach another note.
      await expect(actions.taskApprove(principal, {
        task: "t-approve-1", digest, note: "Also change the chart", challenge: other.challenge,
        idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, other.challenge, userHandle),
      })).rejects.toMatchObject({ code: "refused", message: expect.stringMatching(/already approved/i) });
      expect(store.listSteerNotes(store.lookupRef("t-approve-1")!.id)).toHaveLength(0);

      // Replaying the same consumed challenge with a new idempotencyKey is refused.
      const { digest: digest2 } = createTaskWithScope("t-approve-2");
      await expect(actions.taskApprove(principal, {
        task: "t-approve-2",
        digest: digest2,
        challenge: ch.challenge,
        idempotencyKey: randomUUID(),
        assertion,
      })).rejects.toMatchObject({ code: "refused" });

      // Cross-verb replay: an `approve` challenge cannot be submitted to `task.accept`.
      const { runId, receiptDigest } = seedReviewableResult("t-cross-verb");
      const approveCh = (await actions.approvalChallenge(principal, { verb: "approve", task: "t-approve-2", digest: digest2, forceFresh: true })) as { challenge: string };
      await expect(actions.taskAccept(principal, {
        task: "t-cross-verb",
        runId,
        receiptDigest,
        challenge: approveCh.challenge,
        idempotencyKey: randomUUID(),
        assertion: buildAssertionPayload(key, approveCh.challenge, userHandle),
      })).rejects.toMatchObject({ code: "refused" });

      // Independent passkey revocation immediately invalidates the passkey without unpairing the device.
      expect(revokeAccountPasskey(store.handle, key.credentialId, "alex", now)).toBe(true);
      expect(listActiveAccountPasskeys(store.handle, store.workspaceIdentity().id, "alex", store.workspaceIdentity().recoveryGeneration)).toHaveLength(0);
      await expect(actions.taskApprove(principal, {
        task: "t-approve-2",
        digest: digest2,
        challenge: approveCh.challenge,
        idempotencyKey: randomUUID(),
        assertion: buildAssertionPayload(key, approveCh.challenge, userHandle),
      })).rejects.toMatchObject({ code: "refused" });
    });

    test("task.approve saves an optional note atomically and rolls back approval if the note fails", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const userHandle = derivePasskeyUserHandle(store.workspaceIdentity().id, "alex");

      // Secret in note is refused before approving anything.
      const { digest: dSecret } = createTaskWithScope("t-approve-note-secret");
      const chSecret = (await actions.approvalChallenge(principal, { verb: "approve", task: "t-approve-note-secret", digest: dSecret })) as { challenge: string };
      await expect(actions.taskApprove(principal, {
        task: "t-approve-note-secret",
        digest: dSecret,
        note: "Use token ghp_1234567890abcdef1234567890abcdef1234",
        challenge: chSecret.challenge,
        idempotencyKey: randomUUID(),
        assertion: buildAssertionPayload(key, chSecret.challenge, userHandle),
      })).rejects.toMatchObject({ code: "secret_in_message" });
      expect(approvalOf(store.getScope("t-approve-note-secret")).approved).toBe(false);

      // Failed steer storage rolls back the approval cleanly (nothing approved, nothing filed).
      const { digest: dFail } = createTaskWithScope("t-approve-note-fail");
      const chFail = (await actions.approvalChallenge(principal, { verb: "approve", task: "t-approve-note-fail", digest: dFail })) as { challenge: string };
      const spy = vi.spyOn(store, "fileSteerNote").mockReturnValueOnce({ ok: false, reason: "invalid-note", problem: "cannot store" });
      await expect(actions.taskApprove(principal, {
        task: "t-approve-note-fail",
        digest: dFail,
        note: "Keep the old endpoint",
        challenge: chFail.challenge,
        idempotencyKey: randomUUID(),
        assertion: buildAssertionPayload(key, chFail.challenge, userHandle),
      })).rejects.toMatchObject({ code: "refused" });
      spy.mockRestore();
      expect(approvalOf(store.getScope("t-approve-note-fail")).approved).toBe(false);

      // Clean note is saved atomically with the approval and returns noteSaved: true.
      const chOk = (await actions.approvalChallenge(principal, { verb: "approve", task: "t-approve-note-fail", digest: dFail })) as { challenge: string };
      const approved = (await actions.taskApprove(principal, {
        task: "t-approve-note-fail",
        digest: dFail,
        note: "  Keep the old endpoint  ",
        challenge: chOk.challenge,
        idempotencyKey: randomUUID(),
        assertion: buildAssertionPayload(key, chOk.challenge, userHandle),
      })) as { ok: boolean; approved: boolean; noteSaved?: boolean };
      expect(approved).toMatchObject({ ok: true, approved: true, noteSaved: true });
      const ref = store.lookupRef("t-approve-note-fail")!;
      expect(store.listSteerNotes(ref.id).map(one => one.note)).toEqual(["Keep the old endpoint"]);
    });

    test("passkey_required_approvals policy refuses chat-code approval while allowing passkey approval", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      setPasskeyRequiredForApprovals(store, true);
      const { digest } = createTaskWithScope("t-policy-1");

      // Chat-code approval is refused under policy.
      const chatRes = approve(store, "t-policy-1", "alex", now, digest, "", {}, undefined, { modeDigest: "mode-1", shown: null });
      expect(chatRes).toMatchObject({ ok: false, reason: "policy" });

      // Passkey approval succeeds cleanly.
      const userHandle = derivePasskeyUserHandle(store.workspaceIdentity().id, "alex");
      const ch = (await actions.approvalChallenge(principal, { verb: "approve", task: "t-policy-1", digest })) as { challenge: string };
      const pkRes = (await actions.taskApprove(principal, {
        task: "t-policy-1",
        digest,
        challenge: ch.challenge,
        idempotencyKey: randomUUID(),
        assertion: buildAssertionPayload(key, ch.challenge, userHandle),
      })) as { ok: boolean; approved: boolean };
      expect(pkRes.approved).toBe(true);
    });

    test("task.accept writes accept proved + completion atomically and refuses stale receipt", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const { runId, receiptDigest } = seedReviewableResult("t-accept-1");
      const userHandle = derivePasskeyUserHandle(store.workspaceIdentity().id, "alex");

      const ch = (await actions.approvalChallenge(principal, {
        verb: "accept",
        task: "t-accept-1",
        runId,
        receiptDigest,
      })) as { challenge: string };

      // Stale receipt is refused.
      await expect(actions.taskAccept(principal, {
        task: "t-accept-1",
        runId,
        receiptDigest: "stale_digest",
        challenge: ch.challenge,
        idempotencyKey: randomUUID(),
        assertion: buildAssertionPayload(key, ch.challenge, userHandle),
      })).rejects.toMatchObject({ code: "refused" });

      const accept = {
        task: "t-accept-1",
        runId,
        receiptDigest,
        challenge: ch.challenge,
        idempotencyKey: randomUUID(),
        assertion: buildAssertionPayload(key, ch.challenge, userHandle),
      };
      const db = store.handle, exec = db.exec.bind(db);
      endedCheckout(store, runId, evidenceRoot);
      let changes = 0;
      const spy = vi.spyOn(db, "exec").mockImplementation(sql => {
        if (sql.startsWith("BEGIN IMMEDIATE")) endedCheckout(store, runId, evidenceRoot, ++changes);
        exec(sql);
      });
      try { await expect(actions.taskAccept(principal, accept)).rejects.toThrow(/try again/i); }
      finally { spy.mockRestore(); }
      // No receipt or challenge was spent by a rolled-back attempt.
      const res = await actions.taskAccept(principal, accept);
      expect(res).toMatchObject({ ok: true, accepted: true });

      const proof = store.handle
        .prepare("SELECT outcome, detail FROM action_ledger WHERE task_id = ? AND action = ? ORDER BY id DESC LIMIT 1")
        .get("t-accept-1", ACCEPT_PROVED_ACTION) as { outcome: string; detail: string } | undefined;
      expect(proof?.outcome).toBe("passkey");
      expect(JSON.parse(proof!.detail)).toMatchObject({ verb: "accept", dev: principal.deviceId });
    });

    test("Accept refuses the displayed evidence after another artifact changes the same run's receipt", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const task = "t-accept-changed";
      const { runId, receiptDigest, headSha } = seedReviewableResult(task);
      const reads = createCompanionReads({
        runtime: { ...runtime, workAccess: () => ({ principal: "operator", repos: [REPO], viewer: "alex", includeUnplaced: false }) },
        readWorkRows: async () => null, workspaceLabel: () => "Fixture", toolrollVersion: "test",
      });
      const { evidence } = await reads.taskResult!(principal, { task }) as { evidence: { run: number; receipt: string } };
      expect(evidence).toMatchObject({ run: runId, receipt: receiptDigest, commit: headSha });
      const target = { task, runId: evidence.run, receiptDigest: evidence.receipt };
      const ch = await actions.approvalChallenge(principal, { verb: "accept", ...target }) as { challenge: string };
      storeEvidence(store, evidenceRoot, runId, "status", "updated.txt", Buffer.from("Updated"), "status", now);
      await expect(actions.taskAccept(principal, { ...target, challenge: ch.challenge, idempotencyKey: randomUUID(),
        assertion: buildAssertionPayload(key, ch.challenge, derivePasskeyUserHandle(store.workspaceIdentity().id, "alex")),
      })).rejects.toMatchObject({ code: "refused", message: expect.stringMatching(/result changed/i) });
      const current = assignmentOf(store, task, now, { principal: "operator", repos: [REPO] }, evidenceRoot);
      expect(current?.receipt?.digest).not.toBe(evidence.receipt);
      expect(current?.completion).toBeNull();
    });

    test("task.land writes land proved inside landing transaction and refuses stale plan key", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const { runId, receiptDigest } = seedReviewableResult("t-land-1");
      const userHandle = derivePasskeyUserHandle(store.workspaceIdentity().id, "alex");

      // First accept the task so it is ready to land.
      const acceptCh = (await actions.approvalChallenge(principal, {
        verb: "accept",
        task: "t-land-1",
        runId,
        receiptDigest,
      })) as { challenge: string };
      await actions.taskAccept(principal, {
        task: "t-land-1",
        runId,
        receiptDigest,
        challenge: acceptCh.challenge,
        idempotencyKey: randomUUID(),
        assertion: buildAssertionPayload(key, acceptCh.challenge, userHandle),
      });

      // Use real local git against our temporary repository to verify full end-to-end landing + atomic proof.
      const landActions = createCompanionActions({ runtime, workspaceLabel: () => "Studio Mac" });

      const landCh = (await landActions.approvalChallenge(principal, {
        verb: "land",
        task: "t-land-1",
      })) as { challenge: string; binding: { planKey: string } };
      const planKey = landCh.binding.planKey;

      // Stale plan key refused (as a change: the phone looks again).
      await expect(landActions.taskLand(principal, {
        task: "t-land-1",
        key: "stale_plan_key",
        challenge: landCh.challenge,
        idempotencyKey: randomUUID(),
        assertion: buildAssertionPayload(key, landCh.challenge, userHandle),
      })).rejects.toMatchObject({ code: "changed" });

      // Matching plan key lands and writes `land proved`.
      const landed = (await landActions.taskLand(principal, {
        task: "t-land-1",
        key: planKey,
        challenge: landCh.challenge,
        idempotencyKey: randomUUID(),
        assertion: buildAssertionPayload(key, landCh.challenge, userHandle),
      })) as { ok: boolean; landed: boolean };
      expect(landed).toMatchObject({ ok: true, landed: true });

      const landProof = store.handle
        .prepare("SELECT outcome, detail FROM action_ledger WHERE task_id = ? AND action = ? ORDER BY id DESC LIMIT 1")
        .get("t-land-1", LAND_PROVED_ACTION) as { outcome: string; detail: string } | undefined;
      expect(landProof?.outcome).toBe("passkey");
      expect(JSON.parse(landProof!.detail)).toMatchObject({ verb: "land", digest: planKey, dev: principal.deviceId });
    });

    test("task.ship writes merge proved inside reservation transaction before gh pr merge", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const { runId, headSha: HEAD_SHA } = seedReviewableResult("t-ship-1");
      const userHandle = derivePasskeyUserHandle(store.workspaceIdentity().id, "alex");

      const MERGE_SHA = "b".repeat(40);
      seedPullRequest("t-ship-1", runId, HEAD_SHA);

      let mergedOnRemote = false;
      let proofExistedWhenGhMergeRan = false;
      const publishExec: PublishExec = async (_cmd, args) => {
        const joined = args.join(" ");
        if (joined.includes("pr view")) {
          return {
            timedOut: false,
            notFound: false,
            code: 0,
            stdout: JSON.stringify({
              state: mergedOnRemote ? "MERGED" : "OPEN",
              isDraft: false,
              headRefOid: HEAD_SHA,
              baseRefName: "main",
              url: "https://github.com/ap9000/toolroll/pull/42",
              mergeCommit: mergedOnRemote ? { oid: MERGE_SHA } : null,
              statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
            }),
            stderr: "",
          };
        }
        if (joined.includes("pr merge")) {
          const row = store.handle
            .prepare("SELECT outcome FROM action_ledger WHERE task_id = ? AND action = ?")
            .get("t-ship-1", MERGE_PROVED_ACTION) as { outcome: string } | undefined;
          proofExistedWhenGhMergeRan = row?.outcome === "passkey";
          mergedOnRemote = true;
          return { timedOut: false, notFound: false, code: 0, stdout: "", stderr: "" };
        }
        return { timedOut: false, notFound: false, code: 0, stdout: "", stderr: "" };
      };
      const shipActions = createCompanionActions({ runtime, workspaceLabel: () => "Studio Mac", phoneMerge: true, publishExec });

      const shipCh = (await shipActions.approvalChallenge(principal, {
        verb: "ship",
        runId,
      })) as { challenge: string };

      const shipped = (await shipActions.taskShip(principal, {
        runId,
        challenge: shipCh.challenge,
        idempotencyKey: randomUUID(),
        assertion: buildAssertionPayload(key, shipCh.challenge, userHandle),
      })) as { ok: boolean; shipped: boolean };
      expect(shipped).toMatchObject({ ok: true, shipped: true });
      expect(proofExistedWhenGhMergeRan).toBe(true);
    });
  });

  describe("device_idempotency state machine and retention", () => {
    test("replays completed outcome without re-executing, returns conflict on mismatched payload/method, handles in_flight and startup reconciliation", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const { digest } = createTaskWithScope("t-idem-1");
      const userHandle = derivePasskeyUserHandle(store.workspaceIdentity().id, "alex");

      const ch = (await actions.approvalChallenge(principal, { verb: "approve", task: "t-idem-1", digest })) as { challenge: string };
      const assertion = buildAssertionPayload(key, ch.challenge, userHandle);
      const idemKey = randomUUID();

      const first = (await actions.taskApprove(principal, {
        task: "t-idem-1",
        digest,
        challenge: ch.challenge,
        idempotencyKey: idemKey,
        assertion,
      })) as { ok: boolean; approved: boolean; task: string };
      expect(first).toMatchObject({ ok: true, approved: true, task: "t-idem-1" });

      // Same device + same idempotencyKey + same payload replays stored outcome (even though challenge is already consumed!).
      const replay = (await actions.taskApprove(principal, {
        task: "t-idem-1",
        digest,
        challenge: ch.challenge,
        idempotencyKey: idemKey,
        assertion,
      })) as { ok: boolean; approved: boolean; task: string };
      expect(replay).toEqual(first);

      // Same key with different payload -> idempotency_key_conflict.
      await expect(actions.taskApprove(principal, {
        task: "t-idem-other",
        digest,
        challenge: ch.challenge,
        idempotencyKey: idemKey,
        assertion,
      })).rejects.toMatchObject({ code: "idempotency_key_conflict" });

      // Same key with different method -> idempotency_key_conflict.
      await expect(actions.taskAccept(principal, {
        task: "t-idem-1",
        receiptDigest: "r1",
        challenge: ch.challenge,
        idempotencyKey: idemKey,
        assertion,
      })).rejects.toMatchObject({ code: "idempotency_key_conflict" });

      // In-flight collision -> in_progress; after startup reconciliation -> unknown -> outcome_unknown.
      const stuckKey = randomUUID();
      const targetHash = createHash("sha256")
        .update(JSON.stringify({ method: "task.approve", target: { sawDigest: digest, taskId: "t-idem-1" } }))
        .digest("hex");
      expect(claimDeviceIdempotency(store.handle, {
        deviceId: principal.deviceId,
        idempotencyKey: stuckKey,
        method: "task.approve",
        requestHash: targetHash,
        now,
      })).toEqual({ status: "claimed" });

      await expect(actions.taskApprove(principal, {
        task: "t-idem-1",
        digest,
        challenge: ch.challenge,
        idempotencyKey: stuckKey,
        assertion,
      })).rejects.toBeInstanceOf(CompanionActionError);
      await expect(actions.taskApprove(principal, {
        task: "t-idem-1",
        digest,
        challenge: ch.challenge,
        idempotencyKey: stuckKey,
        assertion,
      })).rejects.toMatchObject({ code: "in_progress" });

      expect(reconcileIdempotencyOnStartup(store.handle, now)).toBe(1);
      await expect(actions.taskApprove(principal, {
        task: "t-idem-1",
        digest,
        challenge: ch.challenge,
        idempotencyKey: stuckKey,
        assertion,
      })).rejects.toMatchObject({ code: "outcome_unknown" });
    });

    test("prunes idempotency rows older than 24h and enforces 1,000-row per-device cap", () => {
      const oldTime = new Date(T0.getTime() - 25 * 60 * 60 * 1000);
      const oldKey = randomUUID();
      claimDeviceIdempotency(store.handle, {
        deviceId: principal.deviceId,
        idempotencyKey: oldKey,
        method: "task.approve",
        requestHash: "old-row",
        now: oldTime,
      });
      settleDeviceIdempotency(store.handle, principal.deviceId, oldKey, "completed", "{}", oldTime);

      // Insert 1,010 settled recent rows for the device.
      for (let i = 0; i < 1_010; i++) {
        const ts = new Date(T0.getTime() - (1_010 - i) * 1000);
        const key = randomUUID();
        claimDeviceIdempotency(store.handle, {
          deviceId: principal.deviceId,
          idempotencyKey: key,
          method: "task.approve",
          requestHash: `row-${i}`,
          now: ts,
        });
        settleDeviceIdempotency(store.handle, principal.deviceId, key, "completed", "{}", ts);
      }

      pruneDeviceIdempotency(store.handle, T0);
      const count = Number(
        store.handle.prepare("SELECT count(*) AS n FROM device_idempotency WHERE device_id = ?").get(principal.deviceId)?.["n"],
      );
      expect(count).toBe(1_000);
    });
  });

  describe("Tiered Passkey approval freshness window (Every time / 15 min / 1 hour)", () => {
    test("caches routine approve and clean accept inside the fixed window, records honest passkey-fresh proof, and enforces step-up for high-impact acts & revocation", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const userHandle = derivePasskeyUserHandle(store.workspaceIdentity().id, "alex");

      setPasskeyApprovalWindowMinutes(store, 15);
      // 1. First approval requires a live Passkey assertion and starts the 15-min window.
      const { digest: d1 } = createTaskWithScope("t-win-1");
      const ch1 = (await actions.approvalChallenge(principal, { verb: "approve", task: "t-win-1", digest: d1 })) as {
        challenge: string;
        freshApproved: boolean;
      };
      expect(ch1.freshApproved).toBe(false);
      const r1 = (await actions.taskApprove(principal, {
        task: "t-win-1",
        digest: d1,
        challenge: ch1.challenge,
        idempotencyKey: randomUUID(),
        assertion: buildAssertionPayload(key, ch1.challenge, userHandle),
      })) as { ok: boolean; approved: boolean; freshUntil: string | null };
      expect(r1.approved).toBe(true);
      expect(r1.freshUntil).toBe(new Date(T0.getTime() + 15 * 60_000).toISOString());

      // 2. Routine second approve 5 minutes later uses fresh session without WebAuthn prompt.
      setNow(new Date(T0.getTime() + 5 * 60_000));
      const { digest: d2 } = createTaskWithScope("t-win-2");
      const ch2 = (await actions.approvalChallenge(principal, { verb: "approve", task: "t-win-2", digest: d2 })) as {
        freshApproved: boolean;
        freshUntil: string | null;
      };
      expect(ch2.freshApproved).toBe(true);
      const r2 = (await actions.taskApprove(principal, {
        task: "t-win-2",
        digest: d2,
        idempotencyKey: randomUUID(),
        useFreshSession: true,
      })) as { ok: boolean; approved: boolean };
      expect(r2.approved).toBe(true);
      expect(personApprovalOf(store, "t-win-2")).toMatchObject({ ok: true, by: "alex", method: "passkey-fresh" });
      const freshProof = store.handle
        .prepare("SELECT outcome, detail FROM action_ledger WHERE task_id = ? AND action = ? ORDER BY id DESC LIMIT 1")
        .get("t-win-2", APPROVAL_PROOF) as { outcome: string; detail: string };
      expect(freshProof.outcome).toBe("passkey-fresh");
      const freshDetail = JSON.parse(freshProof.detail) as { provedAt: string; dev: string };
      expect(freshDetail.provedAt).toBe(T0.toISOString());
      expect(freshDetail.dev).toBe(principal.deviceId);
      expect(proofDetailOf(freshProof.detail)).toEqual({ at: now.toISOString(), digest: store.getScope("t-win-2")!.digest });

      // 3. Clean accept (publish: false) works under fresh session; publish: true refuses fresh session!
      const { runId: accRunId, receiptDigest: accDigest } = seedReviewableResult("t-win-accept");
      const pubCh = (await actions.approvalChallenge(principal, {
        verb: "accept",
        task: "t-win-accept",
        runId: accRunId,
        receiptDigest: accDigest,
        publish: true,
      })) as { freshApproved: boolean };
      expect(pubCh.freshApproved).toBe(false);
      await expect(actions.taskAccept(principal, {
        task: "t-win-accept",
        runId: accRunId,
        receiptDigest: accDigest,
        publish: true,
        idempotencyKey: randomUUID(),
        useFreshSession: true,
      })).rejects.toMatchObject({ code: "passkey_step_up_required" });

      const cleanCh = (await actions.approvalChallenge(principal, {
        verb: "accept",
        task: "t-win-accept",
        runId: accRunId,
        receiptDigest: accDigest,
        publish: false,
      })) as { freshApproved: boolean };
      expect(cleanCh.freshApproved).toBe(true);
      const accRes = (await actions.taskAccept(principal, {
        task: "t-win-accept",
        runId: accRunId,
        receiptDigest: accDigest,
        publish: false,
        idempotencyKey: randomUUID(),
        useFreshSession: true,
      })) as { ok: boolean; accepted: boolean };
      expect(accRes.accepted).toBe(true);
      const accProof = store.handle
        .prepare("SELECT outcome FROM action_ledger WHERE task_id = ? AND action = ? ORDER BY id DESC LIMIT 1")
        .get("t-win-accept", ACCEPT_PROVED_ACTION) as { outcome: string };
      expect(accProof.outcome).toBe("passkey-fresh");

      // 4. Land NEVER uses the fresh session window even while unlocked.
      const landCh = (await actions.approvalChallenge(principal, { verb: "land", task: "t-win-accept" })) as { freshApproved: boolean };
      expect(landCh.freshApproved).toBe(false);

      // 5. Window is FIXED (never extended by use): advancing past T0 + 15 min expires it.
      setNow(new Date(T0.getTime() + 16 * 60_000));
      const { digest: d3 } = createTaskWithScope("t-win-3");
      const ch3 = (await actions.approvalChallenge(principal, { verb: "approve", task: "t-win-3", digest: d3 })) as { freshApproved: boolean };
      expect(ch3.freshApproved).toBe(false);
      await expect(actions.taskApprove(principal, {
        task: "t-win-3",
        digest: d3,
        idempotencyKey: randomUUID(),
        useFreshSession: true,
      })).rejects.toMatchObject({ code: "passkey_step_up_required" });

      // 6. 1-hour window works, and `passkey.lock` or switching to `0` (Every time) immediately locks it.
      setPasskeyApprovalWindowMinutes(store, 60);
      const ch3Live = (await actions.approvalChallenge(principal, { verb: "approve", task: "t-win-3", digest: d3 })) as { challenge: string };
      await actions.taskApprove(principal, {
        task: "t-win-3",
        digest: d3,
        challenge: ch3Live.challenge,
        idempotencyKey: randomUUID(),
        assertion: buildAssertionPayload(key, ch3Live.challenge, userHandle),
      });
      setNow(new Date(now.getTime() + 45 * 60_000)); // 45 min into 60-min window -> still unlocked!
      const status60 = (await actions.passkeyStatus(principal)) as { windowMinutes: number; freshUntil: string | null };
      expect(status60.windowMinutes).toBe(60);
      expect(status60.freshUntil).not.toBeNull();

      // Explicit lock from iPhone immediately invalidates the active window.
      await actions.passkeyLock(principal);
      const { digest: d4 } = createTaskWithScope("t-win-4");
      await expect(actions.taskApprove(principal, {
        task: "t-win-4",
        digest: d4,
        idempotencyKey: randomUUID(),
        useFreshSession: true,
      })).rejects.toMatchObject({ code: "passkey_step_up_required" });

      // Switching Mac setting to 0 ("Every time") prevents any fresh session from being created.
      setPasskeyApprovalWindowMinutes(store, 0);
      const ch4 = (await actions.approvalChallenge(principal, { verb: "approve", task: "t-win-4", digest: d4 })) as { challenge: string };
      const r4 = (await actions.taskApprove(principal, {
        task: "t-win-4",
        digest: d4,
        challenge: ch4.challenge,
        idempotencyKey: randomUUID(),
        assertion: buildAssertionPayload(key, ch4.challenge, userHandle),
      })) as { freshUntil: string | null };
      expect(r4.freshUntil).toBeNull();
    });
  });
  describe("Fix round: windows only from verified routine acts, outcomes replayed exactly, one Accept binding", () => {
    const userHandle = () => derivePasskeyUserHandle(store.workspaceIdentity().id, "alex");
    const refOf = (taskId: string) => store.refFor("built-in", taskId).id;

    async function liveApprove(taskId: string, digest: string, key: SimulatedPasskey, dev = principal): Promise<{ ok: boolean; approved: boolean; freshUntil: string | null; secondApprover?: boolean }> {
      const ch = (await actions.approvalChallenge(dev, { verb: "approve", task: taskId, digest, forceFresh: true })) as { challenge: string };
      return (await actions.taskApprove(dev, { task: taskId, digest, challenge: ch.challenge, idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, ch.challenge, userHandle()) })) as never;
    }

    async function unlock(key: SimulatedPasskey, minutes?: number): Promise<{ ok: boolean; unlocked: boolean; freshUntil: string | null; minutes: number }> {
      const params = minutes === undefined ? {} : { minutes };
      const ch = (await actions.approvalChallenge(principal, { verb: "unlock", ...params })) as { challenge: string; wording: string };
      return (await actions.passkeyUnlock(principal, { ...params, challenge: ch.challenge, assertion: buildAssertionPayload(key, ch.challenge, userHandle()) })) as never;
    }

    function protectSrc(): void {
      store.setApprovalRules(REPO, { notRequester: false, protectProject: false, protectedPaths: ["src/**"] }, "alex", now);
    }

    test("C1: a land replay (forged assertion) and a ship confer no approvals window", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const { runId, receiptDigest } = seedReviewableResult("t-c1");
      const acceptCh = (await actions.approvalChallenge(principal, { verb: "accept", task: "t-c1", runId, receiptDigest, forceFresh: true })) as { challenge: string };
      await actions.taskAccept(principal, { task: "t-c1", runId, receiptDigest, challenge: acceptCh.challenge, idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, acceptCh.challenge, userHandle()) });
      const landCh = (await actions.approvalChallenge(principal, { verb: "land", task: "t-c1" })) as { challenge: string; binding: { planKey: string } };
      await actions.taskLand(principal, { task: "t-c1", key: landCh.binding.planKey, challenge: landCh.challenge, idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, landCh.challenge, userHandle()) });
      await actions.passkeyLock(principal);

      // The same landing key again, with a made-up assertion: answered as a replay, and it opens nothing.
      const forged = { ...buildAssertionPayload(key, "not-a-challenge", userHandle()), signature: Buffer.from("forged").toString("base64url") };
      const replay = (await actions.taskLand(principal, { task: "t-c1", key: landCh.binding.planKey, challenge: "not-a-challenge", idempotencyKey: randomUUID(), assertion: forged })) as { replayed: boolean; freshUntil: string | null };
      expect(replay.replayed).toBe(true);
      expect(replay.freshUntil).toBeNull();
      expect(((await actions.passkeyStatus(principal)) as { freshUntil: string | null }).freshUntil).toBeNull();
      const { digest } = createTaskWithScope("t-c1-next");
      await expect(actions.taskApprove(principal, { task: "t-c1-next", digest, idempotencyKey: randomUUID(), useFreshSession: true })).rejects.toMatchObject({ code: "passkey_step_up_required" });
    });

    test("F3: the domain gate refuses a fabricated window proof (the gate owns the registry)", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const { digest } = createTaskWithScope("t-f3");
      const fabricated = { kind: "fresh", deviceId: principal.deviceId, credentialId: key.credentialId, verifiedAtMs: now.getTime(), expiresAtMs: now.getTime() + 60_000, be: true, bs: true };
      expect(approve(store, "t-f3", "alex", now, digest, "", {}, undefined, undefined, fabricated as never)).toMatchObject({ ok: false });
      expect(approve(store, "t-f3", "alex", now, digest, "", {}, undefined, undefined, { kind: "lease", deviceId: principal.deviceId } as never)).toMatchObject({ ok: false });
      expect(approvalOf(store.getScope("t-f3")).approved).toBe(false);
    });

    test("C2: a protected result needs a live assertion even when separation of duties is already met; a vote opens no window", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      expect(addApprover(store, "sam", now, { name: "alex", token: alexToken }).ok).toBe(true);
      // Open a window with a routine approval (before the project protects anything).
      const { digest } = createTaskWithScope("t-c2-routine");
      expect((await liveApprove("t-c2-routine", digest, key)).freshUntil).not.toBeNull();
      const { runId, receiptDigest } = seedReviewableResult("t-c2");
      // Two people already approved the exact plan: separation of duties is satisfied for the completer.
      const approvedDigest = store.getScope("t-c2")!.approvedDigest!;
      for (const who of ["alex", "sam"]) store.handle.prepare("INSERT INTO scope_approval_vote (task_id, digest, approver, at, proof) VALUES (?, ?, ?, ?, 'password-now')").run("t-c2", approvedDigest, who, now.toISOString());
      protectSrc();
      const hint = (await actions.approvalChallenge(principal, { verb: "accept", task: "t-c2", runId, receiptDigest })) as { freshApproved: boolean };
      expect(hint.freshApproved).toBe(false);
      await expect(actions.taskAccept(principal, { task: "t-c2", runId, receiptDigest, idempotencyKey: randomUUID(), useFreshSession: true }))
        .rejects.toMatchObject({ code: "passkey_step_up_required" });

      // A second approver's vote on protected work, by live assertion, opens no window.
      await actions.passkeyLock(principal);
      const { digest: pd } = createTaskWithScope("t-c2-vote");
      const vote = await liveApprove("t-c2-vote", pd, key);
      expect(vote.secondApprover).toBe(true);
      expect(((await actions.passkeyStatus(principal)) as { freshUntil: string | null }).freshUntil).toBeNull();
    });

    test("C4/C6: approvals by live passkey and by window dispatch, and their proofs fit the ledger at production lengths", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const { digest } = createTaskWithScope("t-c4-live");
      expect((await liveApprove("t-c4-live", digest, key)).approved).toBe(true);
      expect(scopeApprovedForDispatch(store, refOf("t-c4-live"), now)).toBe(true);
      setNow(new Date(T0.getTime() + 60_000));
      const { digest: d2 } = createTaskWithScope("t-c4-window");
      expect(await actions.taskApprove(principal, { task: "t-c4-window", digest: d2, idempotencyKey: randomUUID(), useFreshSession: true })).toMatchObject({ approved: true });
      expect(personApprovalOf(store, "t-c4-window")).toMatchObject({ ok: true, method: "passkey-fresh" });
      expect(scopeApprovedForDispatch(store, refOf("t-c4-window"), now)).toBe(true);
      for (const [task, d] of [["t-c4-live", digest], ["t-c4-window", d2]] as const) {
        const row = store.handle.prepare("SELECT detail FROM action_ledger WHERE task_id = ? AND action = ? ORDER BY id DESC LIMIT 1").get(task, APPROVAL_PROOF) as { detail: string };
        expect(row.detail.length).toBeLessThan(300);
        expect(proofDetailOf(row.detail)?.digest).toBe(store.getScope(task)!.digest);
        expect(d).not.toBe(store.getScope(task)!.digest);
      }
      // The longest detail this build writes (window proof, 64-hex digest, long credential id), through recordAction.
      const detail = passkeyProofDetail({ at: now, provedAtMs: T0.getTime(), generation: 123456, digest: "f".repeat(64), verb: "approve", credentialId: "c".repeat(1024), pairedDeviceId: DEVICE_1, be: true, bs: true });
      store.recordAction({ at: now.toISOString(), actor: "alex", repo: REPO, taskId: "t-c6", runId: null, action: APPROVAL_PROOF, outcome: "passkey-fresh", source: "work", detail });
      const kept = store.handle.prepare("SELECT detail FROM action_ledger WHERE task_id = 't-c6'").get() as { detail: string };
      expect(kept.detail).toBe(detail);
      expect(proofDetailOf(kept.detail)).toEqual({ at: now.toISOString(), digest: "f".repeat(64) });
    });

    test("C7: an Accept refused for its missing reason consumes nothing", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const { runId, receiptDigest } = seedReviewableResult("t-c7", { refuted: true });
      const ch = (await actions.approvalChallenge(principal, { verb: "accept", task: "t-c7", runId, receiptDigest })) as { challenge: string };
      await expect(actions.taskAccept(principal, { task: "t-c7", runId, receiptDigest, challenge: ch.challenge, idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, ch.challenge, userHandle()) }))
        .rejects.toMatchObject({ code: "refused", message: expect.stringContaining("Accepting needs a reason") });
      expect(getPasskeyChallenge(store.handle, ch.challenge)?.consumedAt).toBeNull();
    });

    test("C8: Land reads the clock right before consuming: a challenge that expired during the git work is refused", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const { runId, receiptDigest } = seedReviewableResult("t-c8");
      const acceptCh = (await actions.approvalChallenge(principal, { verb: "accept", task: "t-c8", runId, receiptDigest })) as { challenge: string };
      await actions.taskAccept(principal, { task: "t-c8", runId, receiptDigest, challenge: acceptCh.challenge, idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, acceptCh.challenge, userHandle()) });
      // Writing the landing commit takes longer than the challenge lives.
      const slowGit: typeof execRun = async (file, args, options) => {
        if (args.includes("hash-object")) setNow(new Date(now.getTime() + 125_000));
        return execRun(file, args, options);
      };
      const slow = createCompanionActions({ runtime, workspaceLabel: () => "Studio Mac", git: slowGit });
      const landCh = (await slow.approvalChallenge(principal, { verb: "land", task: "t-c8" })) as { challenge: string; binding: { planKey: string } };
      await expect(slow.taskLand(principal, { task: "t-c8", key: landCh.binding.planKey, challenge: landCh.challenge, idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, landCh.challenge, userHandle()) }))
        .rejects.toMatchObject({ code: "refused", message: expect.stringContaining("expired") });
      expect(store.handle.prepare("SELECT count(*) AS n FROM action_ledger WHERE task_id = ? AND action = ?").get("t-c8", LAND_PROVED_ACTION)).toEqual({ n: 0 });
    });

    test("C9/C10: a refused request replays as the same error; only an unconfirmed external effect is unknown", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      // A definite refusal (stale plan) replays as that refusal, never as a success result.
      const { digest } = createTaskWithScope("t-c9");
      const ch = (await actions.approvalChallenge(principal, { verb: "approve", task: "t-c9", digest })) as { challenge: string };
      const stale = { task: "t-c9", digest: "0".repeat(64), challenge: ch.challenge, idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, ch.challenge, userHandle()) };
      await expect(actions.taskApprove(principal, stale)).rejects.toMatchObject({ code: "refused" });
      await expect(actions.taskApprove(principal, stale)).rejects.toMatchObject({ code: "refused" });

      // A landing refused before anything ran (stale plan key) is a definite failure too (a change), not an unknown outcome.
      const { runId, receiptDigest } = seedReviewableResult("t-c10");
      const acceptCh = (await actions.approvalChallenge(principal, { verb: "accept", task: "t-c10", runId, receiptDigest })) as { challenge: string };
      await actions.taskAccept(principal, { task: "t-c10", runId, receiptDigest, challenge: acceptCh.challenge, idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, acceptCh.challenge, userHandle()) });
      const landCh = (await actions.approvalChallenge(principal, { verb: "land", task: "t-c10" })) as { challenge: string };
      const staleLand = { task: "t-c10", key: "0123456789abcdef", challenge: landCh.challenge, idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, landCh.challenge, userHandle()) };
      await expect(actions.taskLand(principal, staleLand)).rejects.toMatchObject({ code: "changed" });
      await expect(actions.taskLand(principal, staleLand)).rejects.toMatchObject({ code: "changed" });

      // A merge that ran but couldn't be read back may have happened: unknown, and it stays unknown on replay.
      const { runId: shipRun, headSha } = seedReviewableResult("t-c10-ship");
      seedPullRequest("t-c10-ship", shipRun, headSha);
      let merged = false;
      const publishExec: PublishExec = async (_cmd, args) => {
        const joined = args.join(" ");
        if (joined.includes("pr merge")) { merged = true; return { timedOut: false, notFound: false, code: 0, stdout: "", stderr: "" }; }
        if (joined.includes("pr view") && merged) return { timedOut: false, notFound: false, code: 1, stdout: "", stderr: "network down" };
        if (joined.includes("pr view")) {
          return { timedOut: false, notFound: false, code: 0, stdout: JSON.stringify({ state: "OPEN", isDraft: false, headRefOid: headSha, baseRefName: "main", url: "https://github.com/ap9000/toolroll/pull/42",
            mergeCommit: null, statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }] }), stderr: "" };
        }
        return { timedOut: false, notFound: false, code: 0, stdout: "", stderr: "" };
      };
      const shipActions = createCompanionActions({ runtime, workspaceLabel: () => "Studio Mac", phoneMerge: true, publishExec });
      const shipCh = (await shipActions.approvalChallenge(principal, { verb: "ship", runId: shipRun })) as { challenge: string };
      const ship = { runId: shipRun, challenge: shipCh.challenge, idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, shipCh.challenge, userHandle()) };
      await expect(shipActions.taskShip(principal, ship)).rejects.toMatchObject({ code: "outcome_unknown" });
      await expect(shipActions.taskShip(principal, ship)).rejects.toMatchObject({ code: "outcome_unknown" });
    });

    test("C11: Accept without a run id and with a padded note binds the same bytes on both sides", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const { receiptDigest } = seedReviewableResult("t-c11");
      const ch = (await actions.approvalChallenge(principal, { verb: "accept", task: "t-c11", receiptDigest, note: "  looks right  " })) as { challenge: string };
      expect(await actions.taskAccept(principal, { task: "t-c11", receiptDigest, note: "  looks right  ", challenge: ch.challenge, idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, ch.challenge, userHandle()) }))
        .toMatchObject({ ok: true, accepted: true });
    });

    test("windows end on device removal and on a password change (account generation)", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const { digest } = createTaskWithScope("t-end-1");
      expect((await liveApprove("t-end-1", digest, key)).freshUntil).not.toBeNull();
      store.handle.prepare("UPDATE approver SET generation = generation + 1 WHERE name = 'alex'").run();
      expect(activePasskeyLease(store, principal.deviceId, "alex", now)).toBeNull();

      const dev2 = pairDevice(DEVICE_2, "alex");
      const { digest: d2 } = createTaskWithScope("t-end-2");
      expect((await liveApprove("t-end-2", d2, key, dev2)).freshUntil).not.toBeNull();
      expect(activePasskeyLease(store, DEVICE_2, "alex", now)).not.toBeNull();
      expect(revokePairedDeviceRecord(store.handle, DEVICE_2, now)).toBe(true);
      expect(activePasskeyLease(store, DEVICE_2, "alex", now)).toBeNull();
    });

    test("R1: an Accept named by the root reads protection from its current revision and the whole ancestry", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const { digest } = createTaskWithScope("t-r1-routine");
      expect((await liveApprove("t-r1-routine", digest, key)).freshUntil).not.toBeNull();
      // The root declared only src/auth.ts; its revision also declares a file the project protects.
      const rootRun = seedReviewableResult("t-r1").runId;
      seedReviewableResult("t-r1-v2", { touches: ["src/auth.ts", "config/keys.json"] });
      const brief = Number(store.handle.prepare("INSERT INTO artifact (run, kind, key, bytes_original, bytes_stored, sha256, capture, created_at) VALUES (?, 'revision-brief', 'brief-r1', 0, 0, ?, 'fixture', ?)")
        .run(rootRun, "0".repeat(64), now.toISOString()).lastInsertRowid);
      store.handle.prepare("UPDATE task_ref SET revision_of = 't-r1', revision_brief_artifact = ? WHERE backend = 'built-in' AND external_id = 't-r1-v2'").run(brief);
      store.setApprovalRules(REPO, { notRequester: false, protectProject: false, protectedPaths: ["config/**"] }, "alex", now);
      const before = assignmentOf(store, "t-r1", now, { principal: "operator", repos: [REPO] }, evidenceRoot)!;
      expect(before.receipt?.taskId).toBe("t-r1-v2");
      const { runId, digest: receiptDigest } = before.receipt!;
      const hint = (await actions.approvalChallenge(principal, { verb: "accept", task: "t-r1", runId, receiptDigest })) as { freshApproved: boolean };
      expect(hint.freshApproved).toBe(false);
      await expect(actions.taskAccept(principal, { task: "t-r1", runId, receiptDigest, idempotencyKey: randomUUID(), useFreshSession: true }))
        .rejects.toMatchObject({ code: "passkey_step_up_required" });
      expect(store.handle.prepare("SELECT count(*) AS n FROM action_ledger WHERE action = ?").get(ACCEPT_PROVED_ACTION)).toEqual({ n: 0 });
    });

    test("R2: a window grant from a rolled-back Accept never opens after the same challenge is consumed for protected work", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      expect(addApprover(store, "sam", now, { name: "alex", token: alexToken }).ok).toBe(true);
      const { runId, receiptDigest } = seedReviewableResult("t-r2");
      const ch = (await actions.approvalChallenge(principal, { verb: "accept", task: "t-r2", runId, receiptDigest })) as { challenge: string };
      const proof = { deviceId: principal.deviceId, challenge: ch.challenge, assertion: buildAssertionPayload(key, ch.challenge, userHandle()) };
      const who = verifyApproverByPassword(store, "alex", alexToken, [REPO]);
      if (!who.ok) throw new Error("alex sign-in failed");
      // Routine at first: the consumption parks a window grant, then the completion is refused and all of it rolls back.
      expect(acceptAndCompleteAsOperator(store, "t-r2", { runId, receiptDigest, note: null, passkey: proof }, who.who, now, evidenceRoot,
        () => ({ ok: false, reason: "refused", message: "Not now." }))).toMatchObject({ ok: false, message: "Not now." });
      expect(getPasskeyChallenge(store.handle, ch.challenge)?.consumedAt).toBeNull();
      // Now the work is protected (separation of duties already met): the same challenge is consumed for it and commits.
      const approvedDigest = store.getScope("t-r2")!.approvedDigest!;
      for (const name of ["alex", "sam"]) store.handle.prepare("INSERT INTO scope_approval_vote (task_id, digest, approver, at, proof) VALUES (?, ?, ?, ?, 'password-now')").run("t-r2", approvedDigest, name, now.toISOString());
      protectSrc();
      expect(acceptAndCompleteAsOperator(store, "t-r2", { runId, receiptDigest, note: null, passkey: proof }, who.who, now, evidenceRoot)).toMatchObject({ ok: true });
      expect(getPasskeyChallenge(store.handle, ch.challenge)?.consumedAt).not.toBeNull();
      // The stale routine grant is gone: nothing opens.
      expect(startPasskeyLease(store, { deviceId: principal.deviceId, accountName: "alex", challenge: ch.challenge })).toBeNull();
      expect(activePasskeyLease(store, principal.deviceId, "alex", now)).toBeNull();
    });

    describe("passkey.unlock", () => {
      test("refused when the Mac asks every time; the phone can tell", async () => {
        const key = createSimulatedPasskey();
        await enrollKey(key);
        setPasskeyApprovalWindowMinutes(store, 0);
        await expect(actions.approvalChallenge(principal, { verb: "unlock" })).rejects.toMatchObject({ code: "approvals_window_off" });
        await expect(actions.passkeyUnlock(principal, { challenge: "x", assertion: buildAssertionPayload(key, "x", userHandle()) })).rejects.toMatchObject({ code: "approvals_window_off" });
      });

      test("an unlock lets a routine approval through without an assertion, and it dispatches; wording names the phone", async () => {
        const key = createSimulatedPasskey();
        await enrollKey(key);
        const ch = (await actions.approvalChallenge(principal, { verb: "unlock" })) as { wording: string; binding: unknown };
        expect(ch.wording).toBe("Unlock approvals on Alex iPhone 16 Pro for 1 hour");
        expect(ch.binding).toEqual({ verb: "unlock", minutes: 60 });
        const res = await unlock(key);
        expect(res).toMatchObject({ ok: true, unlocked: true, minutes: 60, freshUntil: new Date(T0.getTime() + 60 * 60_000).toISOString() });
        expect(store.handle.prepare("SELECT outcome FROM action_ledger WHERE action = 'approvals unlocked'").get()).toEqual({ outcome: "passkey" });
        const { digest } = createTaskWithScope("t-unlock");
        const hint = (await actions.approvalChallenge(principal, { verb: "approve", task: "t-unlock", digest })) as { freshApproved: boolean };
        expect(hint.freshApproved).toBe(true);
        expect(await actions.taskApprove(principal, { task: "t-unlock", digest, idempotencyKey: randomUUID(), useFreshSession: true })).toMatchObject({ approved: true });
        expect(scopeApprovedForDispatch(store, refOf("t-unlock"), now)).toBe(true);
        // Locking (the phone going to the background) ends it.
        await actions.passkeyLock(principal);
        expect(((await actions.passkeyStatus(principal)) as { freshUntil: string | null }).freshUntil).toBeNull();
      });

      test("an unlock never covers a protected accept, land or publish", async () => {
        const key = createSimulatedPasskey();
        await enrollKey(key);
        const { runId, receiptDigest } = seedReviewableResult("t-unlock-protected");
        protectSrc();
        expect((await unlock(key)).unlocked).toBe(true);
        await expect(actions.taskAccept(principal, { task: "t-unlock-protected", runId, receiptDigest, idempotencyKey: randomUUID(), useFreshSession: true }))
          .rejects.toMatchObject({ code: "passkey_step_up_required" });
        await expect(actions.taskAccept(principal, { task: "t-unlock-protected", runId, receiptDigest, publish: true, idempotencyKey: randomUUID(), useFreshSession: true }))
          .rejects.toMatchObject({ code: "passkey_step_up_required" });
        const landCh = (await Promise.resolve(actions.approvalChallenge(principal, { verb: "land", task: "t-unlock-protected" })).catch(() => ({ freshApproved: false }))) as { freshApproved: boolean };
        expect(landCh.freshApproved).toBe(false);
      });

      test("a replayed or forged unlock opens nothing", async () => {
        const key = createSimulatedPasskey();
        await enrollKey(key);
        const ch = (await actions.approvalChallenge(principal, { verb: "unlock" })) as { challenge: string };
        const forged = buildAssertionPayload(key, ch.challenge, userHandle(), { corruptSignature: true });
        await expect(actions.passkeyUnlock(principal, { challenge: ch.challenge, assertion: forged })).rejects.toMatchObject({ code: "passkey_failed" });
        expect(((await actions.passkeyStatus(principal)) as { freshUntil: string | null }).freshUntil).toBeNull();
        const good = buildAssertionPayload(key, ch.challenge, userHandle());
        expect(await actions.passkeyUnlock(principal, { challenge: ch.challenge, assertion: good })).toMatchObject({ unlocked: true });
        await actions.passkeyLock(principal);
        await expect(actions.passkeyUnlock(principal, { challenge: ch.challenge, assertion: good })).rejects.toMatchObject({ code: "passkey_failed" });
        expect(((await actions.passkeyStatus(principal)) as { freshUntil: string | null }).freshUntil).toBeNull();
        // An approve challenge can't unlock either (verb-bound).
        const { digest } = createTaskWithScope("t-unlock-cross");
        const approveCh = (await actions.approvalChallenge(principal, { verb: "approve", task: "t-unlock-cross", digest })) as { challenge: string };
        await expect(actions.passkeyUnlock(principal, { challenge: approveCh.challenge, assertion: buildAssertionPayload(key, approveCh.challenge, userHandle()) }))
          .rejects.toMatchObject({ code: "passkey_failed" });
      });

      test("the phone may ask for less than the Mac's window, never more", async () => {
        const key = createSimulatedPasskey();
        await enrollKey(key);
        setPasskeyApprovalWindowMinutes(store, 15);
        expect((await unlock(key, 5)).freshUntil).toBe(new Date(T0.getTime() + 5 * 60_000).toISOString());
        await actions.passkeyLock(principal);
        const longer = await unlock(key, 60);
        expect(longer).toMatchObject({ minutes: 15, freshUntil: new Date(T0.getTime() + 15 * 60_000).toISOString() });
        await expect(actions.approvalChallenge(principal, { verb: "unlock", minutes: 0 })).rejects.toMatchObject({ code: "invalid_params" });
      });
    });
  });


  // Pairing and passkey setup in one motion: the approver's "Codes match" on the Mac opens setup for the phone just paired
  // (settings-phone.ts confirm → phone-engine-api.ts openPasskeySetupForPairedPhone), under the same ADR 0005 rules.
  describe("pairing confirmation opens passkey setup", () => {
    const service = () => ({ engine: { actions } }) as unknown as PhoneService;
    const generation = (name: string) => store.accountOf(name)!.generation;
    const status = async (dev: PairedDevicePrincipal) => (await actions.passkeyStatus(dev)) as { registered: boolean; enrollmentOpen: boolean };
    async function register(key: SimulatedPasskey, dev: PairedDevicePrincipal): Promise<void> {
      const begin = (await actions.passkeyRegisterBegin(dev, {})) as { challenge: string };
      await actions.passkeyRegisterFinish(dev, { challenge: begin.challenge, ...buildRegistrationPayload(key, begin.challenge) });
    }

    test("a paired phone alone can't open setup; the confirm opens it for that phone only, and registration still runs every check", async () => {
      const other = pairDevice(DEVICE_2, "alex");
      // Paired, no Mac act: the phone sees setup closed and can't begin.
      expect(await status(principal)).toMatchObject({ registered: false, enrollmentOpen: false });
      await expect(actions.passkeyRegisterBegin(principal, {})).rejects.toMatchObject({ code: "enrollment_closed" });

      expect(openPasskeySetupForPairedPhone(service(), store, "alex", generation("alex"), DEVICE_1)).toEqual({ expiresAtMs: T0.getTime() + PASSKEY_ENROLLMENT_WINDOW_MS, windowId: expect.any(String) });
      expect(await status(principal)).toMatchObject({ registered: false, enrollmentOpen: true });
      // Bound to the phone just paired: another phone of the same account can't register through it.
      expect(await status(other)).toMatchObject({ enrollmentOpen: false });
      await expect(actions.passkeyRegisterBegin(other, {})).rejects.toMatchObject({ code: "enrollment_closed" });

      // The challenge keeps its 120 s TTL and single use under this window.
      const key = createSimulatedPasskey("cred-pair");
      const stale = (await actions.passkeyRegisterBegin(principal, {})) as { challenge: string };
      setNow(new Date(T0.getTime() + 125_000));
      await expect(actions.passkeyRegisterFinish(principal, { challenge: stale.challenge, ...buildRegistrationPayload(key, stale.challenge) }))
        .rejects.toMatchObject({ code: "passkey_failed" });
      // A forged origin is still refused.
      const forged = (await actions.passkeyRegisterBegin(principal, {})) as { challenge: string };
      await expect(actions.passkeyRegisterFinish(principal, { challenge: forged.challenge, ...buildRegistrationPayload(key, forged.challenge, { origin: "https://evil.example" }) }))
        .rejects.toMatchObject({ code: "passkey_failed" });

      await register(key, principal);
      expect(await status(principal)).toMatchObject({ registered: true, enrollmentOpen: false });
      // One passkey active now: confirming another pairing opens nothing.
      expect(openPasskeySetupForPairedPhone(service(), store, "alex", generation("alex"), DEVICE_2)).toBeNull();
      expect(await status(other)).toMatchObject({ registered: true, enrollmentOpen: false });
    });

    test("nothing opens for an account that can't have passkeys, a stale session, or a phone that isn't this account's", () => {
      expect(addApprover(store, "sam", now, { name: "alex", token: alexToken }).ok).toBe(true);
      const sam = pairDevice(DEVICE_2, "sam");
      const opens = (account: string, dev: string, gen = generation(account)) => openPasskeySetupForPairedPhone(service(), store, account, gen, dev);
      // Another account's phone, and a stale session generation.
      expect(opens("alex", sam.deviceId)).toBeNull();
      expect(opens("alex", DEVICE_1, generation("alex") + 1)).toBeNull();
      // No password: the Passkey approvals section offers no Set up either.
      store.raw().prepare("UPDATE approver SET password_set = 0 WHERE name = 'sam'").run();
      expect(opens("sam", sam.deviceId)).toBeNull();
      // A viewer can't approve, so it can't have a passkey.
      store.raw().prepare("UPDATE approver SET password_set = 1, role = 'viewer' WHERE name = 'sam'").run();
      expect(opens("sam", sam.deviceId)).toBeNull();
      // A removed phone.
      revokePairedDeviceRecord(store.handle, DEVICE_1, now, "removed");
      expect(opens("alex", DEVICE_1)).toBeNull();
      // No passkey actions on this engine (phone access without Gate 2).
      expect(openPasskeySetupForPairedPhone({ engine: { actions: null } } as unknown as PhoneService, store, "alex", generation("alex"), DEVICE_1)).toBeNull();
      expect(actions.isEnrollmentOpen("alex")).toBe(false);
      expect(actions.isEnrollmentOpen("sam")).toBe(false);
    });

    test("a pairing's cleanup closes only the window that pairing opened, never a newer one", async () => {
      const other = pairDevice(DEVICE_2, "alex");
      // Pairing A opened setup for its phone, then pairing B (another session) opened setup for its own phone.
      const a = openPasskeySetupForPairedPhone(service(), store, "alex", generation("alex"), DEVICE_1)!;
      const b = openPasskeySetupForPairedPhone(service(), store, "alex", generation("alex"), DEVICE_2)!;
      expect(a.windowId).not.toBe(b.windowId);
      // A's failed outcome is shown: B's window stays.
      closePasskeySetup(service(), "alex", a.windowId);
      expect(await status(other)).toMatchObject({ enrollmentOpen: true });
      // A later window for the same phone replaces A's too: A's cleanup still leaves it.
      const a1 = openPasskeySetupForPairedPhone(service(), store, "alex", generation("alex"), DEVICE_1)!;
      const a2 = openPasskeySetupForPairedPhone(service(), store, "alex", generation("alex"), DEVICE_1)!;
      closePasskeySetup(service(), "alex", a1.windowId);
      expect(await status(principal)).toMatchObject({ enrollmentOpen: true });
      closePasskeySetup(service(), "alex", a2.windowId);
      expect(await status(principal)).toMatchObject({ enrollmentOpen: false });
    });

    test("an eligible confirm narrows an open account-wide Set up window to the phone just paired; closing ends it", async () => {
      const other = pairDevice(DEVICE_2, "alex");
      actions.openEnrollmentWindow("alex", null);
      expect(await status(other)).toMatchObject({ enrollmentOpen: true });
      const setup = openPasskeySetupForPairedPhone(service(), store, "alex", generation("alex"), DEVICE_1)!;
      expect(await status(other)).toMatchObject({ enrollmentOpen: false });
      expect(await status(principal)).toMatchObject({ enrollmentOpen: true });
      closePasskeySetup(service(), "alex", setup.windowId);
      expect(await status(principal)).toMatchObject({ enrollmentOpen: false });
      // The window's own span: it ends after 5 minutes.
      openPasskeySetupForPairedPhone(service(), store, "alex", generation("alex"), DEVICE_1);
      setNow(new Date(T0.getTime() + PASSKEY_ENROLLMENT_WINDOW_MS + 1));
      expect(await status(principal)).toMatchObject({ enrollmentOpen: false });
    });
  });
});
