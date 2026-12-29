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

import { crashLanding } from "../../test/landing-crash.js";
import { planApprovalFor } from "../plan-approval.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign as cryptoSign, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store } from "../store.js";
import { ACCEPT_PROVED_ACTION, acceptAndCompleteAsOperator, assignmentOf } from "../assignment.js";
import { verifyApproverByPassword } from "../principal.js";
import { LAND_PROVED_ACTION, landingOf } from "../local-landing.js";
import { MERGE_PROVED_ACTION, MERGED_ACTION, MERGED_ELSEWHERE_ACTION, pullRequestViewOf } from "../pull-request-flow.js";
import { APPROVAL_PROOF, addApprover, approvalOf, approve, personApprovalOf, proofDetailOf, propose } from "../scope.js";
import { createCompanionActions, CompanionActionError, PASSKEY_ENROLLMENT_WINDOW_MS, PHONE_MERGE_OFF, type CompanionActionHandlers } from "./actions.js";
import { closePasskeySetup, openPasskeySetupForPairedPhone, type PhoneService } from "../server/phone-engine-api.js";
import { createCompanionReads, type CompanionReadRuntime } from "./reads.js";
import type { PairedDevicePrincipal } from "./daemon.js";
import { setPasskeyApprovalWindowMinutes, setPasskeyRequiredForApprovals } from "./passkey-gate.js";
import {
  activatePendingDevice,
  claimDeviceIdempotency,
  listActiveAccountPasskeys,
  pruneDeviceIdempotency,
  reconcileIdempotencyOnStartup,
  revokeAccountPasskey,
  savePendingDevice,
  settleDeviceIdempotency,
} from "./store.js";
import { encodeCbor } from "../../test/webauthn-test-support.js";
import {
  derivePasskeyUserHandle,
  PASSKEY_ORIGIN,
  PASSKEY_RP_ID,
  verifyAssertionResponse,
  verifyRegistrationResponse,
  type WebAuthnAssertionPayload,
} from "./webauthn.js";
import { storeEvidence } from "../evidence.js";
import { scopeApprovedForDispatch } from "../dispatch.js";
import { run as execRun } from "../exec.js";
import { activePasskeyLease, startPasskeyLease } from "./passkey-gate.js";
import { revokePairedDeviceRecord, getPasskeyChallenge } from "./store.js";
import { passkeyProofDetail } from "./webauthn.js";
import { sealVerificationReceipt } from "../verification-evidence.js";
import { recordRunCheckLevel } from "../check-levels.js";
import type { PublishExec } from "../publish.js";
import { quickVerifyKey } from "../check-levels.js";
import { phoneFinishOf } from "./finish.js";

const T0 = new Date("2026-11-28T10:00:00.000Z");
/** Device ids as the daemon mints them (daemon.ts: `dev_` + 16 hex = 20 characters), so proof rows are sized for real. */
const DEVICE_1 = "dev_0f1e2d3c4b5a6978";
const DEVICE_2 = "dev_8796a5b4c3d2e1f0";
let REPO = "/repo/gate2-passkey";

interface SimulatedPasskey {
  credentialId: string;
  privateKey: KeyObject;
  publicKey: KeyObject;
  x: Buffer;
  y: Buffer;
  signCount: number;
}

function createSimulatedPasskey(credentialId = `cred-${randomUUID()}`): SimulatedPasskey {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  return {
    credentialId: Buffer.from(credentialId, "utf8").toString("base64url"),
    privateKey,
    publicKey,
    x: Buffer.from(jwk.x, "base64url"),
    y: Buffer.from(jwk.y, "base64url"),
    signCount: 0,
  };
}

function buildRegistrationPayload(
  key: SimulatedPasskey,
  challenge: string,
  opts: {
    rpId?: string;
    origin?: string;
    type?: string;
    flags?: number;
    signCount?: number;
    coseOverrides?: Map<number, unknown>;
    credentialIdOverride?: string;
  } = {},
) {
  const rpHash = createHash("sha256").update(opts.rpId ?? PASSKEY_RP_ID).digest();
  const flags = opts.flags ?? (0x01 | 0x04 | 0x08 | 0x10 | 0x40); // UP|UV|BE|BS|AT
  const counter = Buffer.alloc(4);
  counter.writeUInt32BE(opts.signCount ?? key.signCount, 0);
  const aaguid = Buffer.alloc(16, 0);
  const credIdBuf = Buffer.from(key.credentialId, "base64url");
  const credLen = Buffer.alloc(2);
  credLen.writeUInt16BE(credIdBuf.length, 0);
  const coseMap = new Map<number, number | Buffer>([
    [1, 2], // kty: EC2
    [3, -7], // alg: ES256
    [-1, 1], // crv: P-256
    [-2, key.x],
    [-3, key.y],
  ]);
  if (opts.coseOverrides !== undefined) {
    for (const [k, v] of opts.coseOverrides.entries()) coseMap.set(k, v as number | Buffer);
  }
  const authData = Buffer.concat([rpHash, Buffer.from([flags]), counter, aaguid, credLen, credIdBuf, encodeCbor(coseMap)]);
  const attObj = encodeCbor(new Map<string, string | Buffer | Map<string, never>>([
    ["fmt", "none"],
    ["attStmt", new Map<string, never>()],
    ["authData", authData],
  ]));
  const clientDataJSON = Buffer.from(JSON.stringify({
    type: opts.type ?? "webauthn.create",
    challenge,
    origin: opts.origin ?? PASSKEY_ORIGIN,
  }), "utf8").toString("base64url");

  return {
    credentialId: opts.credentialIdOverride ?? key.credentialId,
    clientDataJSON,
    attestationObject: attObj.toString("base64url"),
  };
}

function buildAssertionPayload(
  key: SimulatedPasskey,
  challenge: string,
  userHandle: Buffer,
  opts: {
    rpId?: string;
    origin?: string;
    type?: string;
    flags?: number;
    signCount?: number;
    corruptSignature?: boolean;
    signerKey?: KeyObject;
    userHandleOverride?: Buffer;
  } = {},
): WebAuthnAssertionPayload {
  const rpHash = createHash("sha256").update(opts.rpId ?? PASSKEY_RP_ID).digest();
  const flags = opts.flags ?? (0x01 | 0x04 | 0x08 | 0x10); // UP|UV|BE|BS
  const counter = Buffer.alloc(4);
  counter.writeUInt32BE(opts.signCount ?? key.signCount, 0);
  const authData = Buffer.concat([rpHash, Buffer.from([flags]), counter]);
  const clientRaw = Buffer.from(JSON.stringify({
    type: opts.type ?? "webauthn.get",
    challenge,
    origin: opts.origin ?? PASSKEY_ORIGIN,
  }), "utf8");
  const clientHash = createHash("sha256").update(clientRaw).digest();
  const sig = cryptoSign("sha256", Buffer.concat([authData, clientHash]), opts.signerKey ?? key.privateKey);
  if (opts.corruptSignature) sig[sig.length - 1] = sig[sig.length - 1]! ^ 0xff;
  return {
    credentialId: key.credentialId,
    clientDataJSON: clientRaw.toString("base64url"),
    authenticatorData: authData.toString("base64url"),
    signature: sig.toString("base64url"),
    userHandle: (opts.userHandleOverride ?? userHandle).toString("base64url"),
  };
}

describe("Gate 2: WebAuthn verifier, Passkey enrollment, per-verb transactions, and idempotency", () => {
  let dir = "";
  let evidenceRoot = "";
  let store: Store;
  let now = new Date(T0.getTime());
  let principal: PairedDevicePrincipal;
  let actions: CompanionActionHandlers;
  let runtime: CompanionReadRuntime;
  let alexToken = "";

  function makeRuntime(s: Store): CompanionReadRuntime {
    return {
      store: s,
      clock: () => now,
      evidenceRoot,
      visible: (repo: string | null) => repo !== null,
      familyOf: (taskId: string) => s.taskFamilyOf(taskId, null, true),
      runVisible: () => true,
      taskRepoOf: (taskRef: number) => s.refById(taskRef)?.repo ?? null,
      workAccess: () => ({ ok: true, mode: "owner", actor: "alex" } as never),
      options: {} as never,
      liveCeiling: () => ({ repos: [REPO], roots: [REPO] }),
      managedRepos: () => [REPO],
    };
  }

  function pairDevice(deviceId: string, accountName: string): PairedDevicePrincipal {
    const id = store.workspaceIdentity();
    const account = store.accountOf(accountName)!;
    savePendingDevice(store.handle, {
      deviceId,
      accountName,
      deviceName: "Alex iPhone 16 Pro",
      phoneStaticPub: Buffer.alloc(32, 7),
      deviceRelayPub: Buffer.alloc(32, 8),
      devicePsk: Buffer.alloc(32, 9),
      recoveryGeneration: id.recoveryGeneration,
      accountGeneration: account.generation,
      createdAt: now.toISOString(),
    });
    expect(activatePendingDevice(store, deviceId, now)).toBe("activated");
    return {
      kind: "paired-device",
      deviceId,
      accountName,
      workspaceId: id.id,
      recoveryGeneration: id.recoveryGeneration,
      requestFromThisComputer: false,
    };
  }

  async function enrollKey(key: SimulatedPasskey, dev = principal): Promise<void> {
    actions.openEnrollmentWindow(dev.accountName, dev.deviceId);
    const begin = (await actions.passkeyRegisterBegin(dev, {})) as { challenge: string; user: { id: string } };
    const reg = buildRegistrationPayload(key, begin.challenge);
    const fin = (await actions.passkeyRegisterFinish(dev, {
      challenge: begin.challenge,
      credentialId: reg.credentialId,
      clientDataJSON: reg.clientDataJSON,
      attestationObject: reg.attestationObject,
      label: "Alex iPhone",
    })) as { ok: boolean; credentialId: string };
    expect(fin.ok).toBe(true);
    expect(fin.credentialId).toBe(key.credentialId);
  }

  function createTaskWithScope(taskId: string, touches: string[] = ["src/auth.ts"]): { digest: string; scopeDigest: string; taskRef: number } {
    store.createTask({ id: taskId, title: `Task ${taskId}` }, now);
    const ref = store.refFor("built-in", taskId);
    store.placeTask(ref.id, REPO, {}, now);
    const scope = propose(store, {
      taskId,
      goal: `Complete ${taskId}`,
      touches,
      acceptance: [{ id: "c1", statement: "Tests pass", how: null, evidence: ["check"] }],
      now,
    });
    return { digest: planApprovalFor(store, evidenceRoot, taskId, now)!.digest, scopeDigest: scope.digest, taskRef: ref.id };
  }

  function seedReviewableResult(taskId: string, opts: { refuted?: boolean; touches?: string[] } = {}): { runId: number; receiptDigest: string; headSha: string } {
    const BASE = execFileSync("git", ["-C", REPO, "rev-parse", "HEAD"]).toString("utf8").trim();
    const branch = `toolroll/${taskId}`;
    execFileSync("git", ["-C", REPO, "checkout", "-q", "-b", branch, BASE]);
    writeFileSync(join(REPO, "src", "auth.ts"), "new\n", "utf8");
    execFileSync("git", ["-C", REPO, "add", "src/auth.ts"]);
    execFileSync("git", ["-C", REPO, "commit", "-q", "-m", `build ${taskId}`]);
    const HEAD = execFileSync("git", ["-C", REPO, "rev-parse", "HEAD"]).toString("utf8").trim();
    const patch = execFileSync("git", ["-C", REPO, "diff", BASE, HEAD]).toString("utf8");
    execFileSync("git", ["-C", REPO, "checkout", "-q", "main"]);
    store.setVerifyCommand({ repo: REPO, command: "true", timeoutMs: 30_000, approvedBy: "alex" }, now);
    const { scopeDigest: digest, taskRef } = createTaskWithScope(taskId, opts.touches);
    expect(store.sealScopeApproval(taskId, "alex", now)).toBe(true);
    const authority = store.routeAuthorityFor(taskRef, "builder");
    if (!authority?.ok) throw new Error("route authority unavailable");
    const runId = store.startRun({
      taskRef,
      leaseId: `lease-${taskId}`,
      runner: "claude",
      branch,
      worktree: "/tmp/wt",
      now,
      route: authority.stamp,
    });
    store.stampRun(runId, { scopeDigest: digest, baseRevision: BASE });
    store.recordOutcomeFacts(runId, { headRevision: HEAD, handoff: "Built cleanly." });
    store.finishRun(runId, { outcome: "built", committed: true, now });
    store.setTaskState(taskId, "done", now);
    recordRunCheckLevel(store, { id: runId, taskId, repo: REPO }, "full", "project", now);
    if (opts.refuted === true) store.saveProofVerdict(runId, "refuted", ["The report doesn't match its changes."], now, [{ id: "c1", statement: "Tests pass", requiredEvidence: ["check"], state: "fail", detail: [], answered: [], review: null }] as never, "refuted");
    else store.saveProofVerdict(runId, "verified", [], now, [{ id: "c1", statement: "Tests pass", requiredEvidence: ["check"], state: "pass", detail: [], answered: [{ kind: "check", ref: "true" }], review: null }] as never, "verified");
    storeEvidence(store, evidenceRoot, runId, "terminal-diff", "diff.patch", Buffer.from(patch), "git diff (exit 0)", now, { captureStatus: "ok" });
    storeEvidence(store, evidenceRoot, runId, "diff-stat", "diff-stat.json", Buffer.from(JSON.stringify({ schema: 1, head: HEAD, base: BASE, filesTruncated: false, fileCount: 1, files: [{ path: "src/auth.ts" }] })), "git diff --numstat", now, { captureStatus: "ok" });
    storeEvidence(store, evidenceRoot, runId, "check-log", "checks.txt", Buffer.from("1 passed\n"), "true", now, { captureStatus: "ok" });
    sealVerificationReceipt(store, evidenceRoot, runId, HEAD, store.liveVerifyCommand(REPO)!, { configured: true, ran: true, exitCode: 0 }, now);
    store.recordRunCheck(runId, { status: "passed", exitCode: 0, suites: [] }, now);
    const assigned = assignmentOf(store, taskId, now, { principal: "operator", repos: [REPO] }, evidenceRoot);
    expect(assigned?.receipt).not.toBeNull();
    return { runId, receiptDigest: assigned!.receipt!.digest, headSha: HEAD };
  }

  function seedPullRequest(taskId: string, runId: number, headSha: string): void {
    store.savePublicationGrant({
      repo: REPO,
      githubRepo: "ap9000/toolroll",
      remote: "origin",
      headPrefix: "toolroll/",
      base: "main",
      capabilities: ["push-branch", "open-pr"],
      selector: "ours",
      draft: false,
      grantedBy: "alex",
      merge: true,
      mergeMethod: "squash",
      mergeDeleteBranch: false,
    }, now);
    const refId = store.refFor("built-in", taskId).id;
    const pubId = store.createPublicationIntent({
      run: runId,
      taskRef: refId,
      githubRepo: "ap9000/toolroll",
      remote: "origin",
      base: "main",
      head: `toolroll/${taskId}`,
      headSha: headSha,
      bodyHash: "body-hash-1",
      draft: false,
    }, now);
    store.markPublicationPushed(pubId, now);
    store.markPublicationOpened(pubId, 42, "https://github.com/ap9000/toolroll/pull/42", now);
    store.handle
      .prepare("INSERT INTO pull_request_follow (publication, flow_card, revisions, created_at, updated_at) VALUES (?, NULL, 0, ?, ?)")
      .run(pubId, now.toISOString(), now.toISOString());
  }

  beforeEach(() => {
    now = new Date(T0.getTime());
    dir = mkdtempSync(join(tmpdir(), "toolroll-gate2-"));
    evidenceRoot = join(dir, "evidence");
    const repoPath = join(dir, "repo");
    mkdirSync(join(repoPath, "src"), { recursive: true });
    writeFileSync(join(repoPath, "src", "auth.ts"), "old\n", "utf8");
    execFileSync("git", ["init", "-q", "-b", "main", repoPath]);
    execFileSync("git", ["-C", repoPath, "config", "user.email", "alex@toolroll.dev"]);
    execFileSync("git", ["-C", repoPath, "config", "user.name", "Alex"]);
    execFileSync("git", ["-C", repoPath, "add", "."]);
    execFileSync("git", ["-C", repoPath, "commit", "-q", "-m", "init"]);
    REPO = realpathSync(repoPath);
    store = openStore(join(dir, "orders.db"));
    const alex = addApprover(store, "alex", now);
    if (!alex.ok) throw new Error("alex approver setup failed");
    alexToken = alex.token;
    for (const phase of ["build", "plan", "review"] as const) {
      store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", now);
    }
    runtime = makeRuntime(store);
    principal = pairDevice(DEVICE_1, "alex");
    actions = createCompanionActions({ runtime, workspaceLabel: () => "Studio Mac" });
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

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
      now = new Date(T0.getTime() + 125_000);
      await expect(actions.passkeyRegisterFinish(principal, {
        challenge: begin.challenge,
        ...buildRegistrationPayload(key1, begin.challenge),
      })).rejects.toMatchObject({ code: "passkey_failed" });

      // Fresh challenge succeeds once; replay fails.
      now = new Date(T0.getTime() + 130_000);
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

      // Exact receipt commits atomically and writes `accept proved`.
      const res = (await actions.taskAccept(principal, {
        task: "t-accept-1",
        runId,
        receiptDigest,
        challenge: ch.challenge,
        idempotencyKey: randomUUID(),
        assertion: buildAssertionPayload(key, ch.challenge, userHandle),
      })) as { ok: boolean; accepted: boolean };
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
      now = new Date(T0.getTime() + 5 * 60_000);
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
      now = new Date(T0.getTime() + 16 * 60_000);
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
      now = new Date(now.getTime() + 45 * 60_000); // 45 min into 60-min window -> still unlocked!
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
      now = new Date(T0.getTime() + 60_000);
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
        if (args.includes("hash-object")) now = new Date(now.getTime() + 125_000);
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

  // Finishing from the phone (Open pull request, Land, Merge): the challenge carries the terms the phone shows, read with
  // the binding; a target that moved on is refused as `changed` and nothing happens; the approvals window never covers
  // these acts; a viewer or a removed phone gets nothing.
  describe("Finish from the phone: Open pull request, Land, Merge", () => {
    const userHandle = () => derivePasskeyUserHandle(store.workspaceIdentity().id, "alex");
    const gh = (headSha: string, merges: string[]): PublishExec => async (_cmd, args) => {
      const joined = args.join(" ");
      if (joined.includes("pr merge")) { merges.push(joined); return { timedOut: false, notFound: false, code: 0, stdout: "", stderr: "" }; }
      return { timedOut: false, notFound: false, code: 0, stdout: JSON.stringify({ state: merges.length > 0 ? "MERGED" : "OPEN", isDraft: false, headRefOid: headSha, baseRefName: "main",
        url: "https://github.com/ap9000/toolroll/pull/42", mergeCommit: merges.length > 0 ? { oid: "c".repeat(40) } : null,
        statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }] }), stderr: "" };
    };
    async function accepted(taskId: string, key: SimulatedPasskey): Promise<{ runId: number; headSha: string }> {
      const { runId, receiptDigest, headSha } = seedReviewableResult(taskId);
      const ch = (await actions.approvalChallenge(principal, { verb: "accept", task: taskId, runId, receiptDigest, forceFresh: true })) as { challenge: string };
      await actions.taskAccept(principal, { task: taskId, runId, receiptDigest, challenge: ch.challenge, idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, ch.challenge, userHandle()) });
      await actions.passkeyLock(principal);
      return { runId, headSha };
    }
    const mainHead = () => execFileSync("git", ["-C", REPO, "rev-parse", "main"]).toString("utf8").trim();

    test("a session confirms ordinary landing, undo, merge and publication only on the reviewed terms", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const task = "session-land";
      const land = await accepted(task, key);
      const unlock = await actions.approvalChallenge(principal, { verb: "unlock", coverage: 1 }) as { challenge: string };
      await actions.passkeyUnlock(principal, { coverage: 1, challenge: unlock.challenge, assertion: buildAssertionPayload(key, unlock.challenge, userHandle()) });
      const proof = (challenge: string) => ({ challenge, useFreshSession: true, idempotencyKey: randomUUID() });
      const restricted = async (taskId: string, run: number, act: () => unknown) => {
        const protect = (protectProject: boolean) => store.setApprovalRules(REPO, { notRequester: false, protectProject, protectedPaths: [] }, "alex", now);
        protect(true);
        await expect(act()).rejects.toThrow();
        protect(false);
        const terms = JSON.stringify({ version: 1, purpose: "release-check", repo: REPO, packageVersion: "1.0.0",
          branch: "release-1", pr: 42, base: "main", approvedSha: "a".repeat(40), approvedTree: "b".repeat(40),
          grant: { id: 1, digest: "grant" }, access: "sandboxed" });
        const change = store.handle.prepare("UPDATE task_scope SET release_check_json=? WHERE task_id=?");
        change.run(terms, taskId);
        expect(store.getScope(taskId)?.releaseCheck?.purpose).toBe("release-check");
        await expect(act()).rejects.toThrow();
        change.run(null, taskId);
        const prior = store.proofAcceptance(run);
        store.acceptProof(run, "alex", "Exception", now);
        await expect(act()).rejects.toThrow();
        if (prior) store.acceptProof(run, prior.approver, prior.note, new Date(prior.acceptedAt));
        else store.handle.prepare("DELETE FROM proof_acceptance WHERE run=?").run(run);
      };
      const before = mainHead();
      execFileSync("git", ["-C", REPO, "checkout", "-q", "-b", "elsewhere"]);
      for (const undo of [false, true]) {
        const ch = await actions.approvalChallenge(principal, { verb: "land", task, undo, into: "main" }) as { challenge: string; binding: { planKey: string } };
        expect(ch).toMatchObject({ sessionEligible: true });
        const act = () => actions.taskLand(principal, { task, undo, into: "main", key: ch.binding.planKey, ...proof(ch.challenge) });
        await restricted(task, land.runId, act);
        expect(await act()).toMatchObject({ landed: true });
      }
      expect(execFileSync("git", ["-C", REPO, "diff", before, "main"]).length).toBe(0);
      execFileSync("git", ["-C", REPO, "checkout", "-q", "main"]);
      const { runId, headSha } = seedReviewableResult("session-ship");
      seedPullRequest("session-ship", runId, headSha);
      const merges: string[] = [];
      let moved = "";
      const ship = createCompanionActions({ runtime, workspaceLabel: () => "Studio Mac", phoneMerge: true, publishExec: async (cmd, args, opts) => {
        const result = await gh(headSha, merges)(cmd, args, opts);
        if (moved && result.stdout) result.stdout = JSON.stringify({ ...JSON.parse(result.stdout), [moved]: "a".repeat(40) });
        return result;
      } });
      const merge = async (anyway = false) => {
        const ch = await ship.approvalChallenge(principal, { verb: "ship", runId, anyway }) as { challenge: string };
        return () => ship.taskShip(principal, { runId, anyway, ...proof(ch.challenge) });
      };
      await expect((await merge(true))()).rejects.toThrow();
      const act = await merge();
      await restricted("session-ship", runId, act);
      for (moved of ["baseRefName", "headRefOid"]) await expect(act()).rejects.toThrow();
      moved = "";
      expect(merges).toHaveLength(0);
      expect(await act()).toMatchObject({ shipped: true });
      expect(merges).toHaveLength(1);
      const pub = { task: "session-publish", ...seedReviewableResult("session-publish"), publish: true };
      store.savePublicationGrant({ repo: REPO, githubRepo: "ap9000/toolroll", remote: "origin", headPrefix: "toolroll/", base: "main",
        capabilities: ["push-branch", "open-pr"], selector: "all", draft: false, grantedBy: "alex", merge: false, mergeMethod: "squash", mergeDeleteBranch: true, publishOn: "complete" }, now);
      const ch = await actions.approvalChallenge(principal, { verb: "accept", ...pub }) as { challenge: string };
      const publish = () => actions.taskAccept(principal, { ...pub, ...proof(ch.challenge) });
      await restricted(pub.task, pub.runId, publish);
      expect(store.publicationForRun(pub.runId)).toBeNull();
      expect(await publish()).toMatchObject({ published: true });
    });

    test("a land challenge carries the console's landing lines with its binding; a plan that moved on is refused as changed and lands nothing", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const { headSha } = await accepted("t-fin-land", key);
      const ch = (await actions.approvalChallenge(principal, { verb: "land", task: "t-fin-land" })) as {
        challenge: string; binding: { planKey: string; into: string | null; undo: boolean }; freshApproved: boolean;
        terms: { kind: string; title: string; branch: string; commit: string | null; onto: string; checks: string; lines: string[] } };
      expect(ch.freshApproved).toBe(false);
      expect(ch.terms).toMatchObject({ kind: "land", title: "Land on main", branch: "main", onto: mainHead(), checks: "passed", handoff: false });
      expect(ch.terms.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(ch.terms.lines[0]).toMatch(/^Lands 1 commit on main: src\/auth\.ts/);
      // The project's checks change after the phone read the plan: its key no longer matches.
      store.setVerifyCommand({ repo: quickVerifyKey(REPO), command: "quick-check", timeoutMs: 5_000, approvedBy: "alex" }, now);
      const before = mainHead();
      await expect(actions.taskLand(principal, { task: "t-fin-land", key: ch.binding.planKey, challenge: ch.challenge, idempotencyKey: randomUUID(),
        assertion: buildAssertionPayload(key, ch.challenge, userHandle()) })).rejects.toMatchObject({ code: "changed" });
      expect(mainHead()).toBe(before);
      expect(getPasskeyChallenge(store.handle, ch.challenge)?.consumedAt).toBeNull();
      // A new look binds the new plan, and that one lands.
      const again = (await actions.approvalChallenge(principal, { verb: "land", task: "t-fin-land" })) as { challenge: string; binding: { planKey: string } };
      expect(again.binding.planKey).not.toBe(ch.binding.planKey);
      const act = () => actions.taskLand(principal, { task: "t-fin-land", key: again.binding.planKey, challenge: again.challenge,
        idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, again.challenge, userHandle()) });
      const file = join(REPO, "src", "auth.ts");
      writeFileSync(file, "mine\n");
      await expect(act()).rejects.toThrow(/src\/auth\.ts/);
      execFileSync("git", ["-C", REPO, "update-index", "--assume-unchanged", "src/auth.ts"]);
      await expect(actions.approvalChallenge(principal, { verb: "land", task: "t-fin-land" })).rejects.toThrow(/src\/auth\.ts/);
      execFileSync("git", ["-C", REPO, "update-index", "--no-assume-unchanged", "src/auth.ts"]);
      expect(readFileSync(file, "utf8")).toBe("mine\n");
      expect(mainHead()).toBe(before);
      expect(getPasskeyChallenge(store.handle, again.challenge)?.consumedAt).toBeNull();
      writeFileSync(file, "old\n");
      const second = pairDevice(DEVICE_2, "alex");
      const reviewed = (await actions.approvalChallenge(second, { verb: "land", task: "t-fin-land" })) as typeof ch;
      expect(reviewed.binding.planKey).toBe(again.binding.planKey);
      expect(await act()).toMatchObject({ ok: true, landed: true, branch: "main", mode: "files", commit: reviewed.terms.commit });
      expect(mainHead()).toBe(reviewed.terms.commit);
      expect(execFileSync("git", ["-C", REPO, "rev-parse", "main^"]).toString().trim()).toBe(before);
      expect(execFileSync("git", ["-C", REPO, "diff", headSha, "main"]).length).toBe(0);
      expect(readFileSync(file, "utf8")).toBe("new\n");
      expect(await actions.taskLand(second, { task: "t-fin-land", key: reviewed.binding.planKey, challenge: reviewed.challenge,
        idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, reviewed.challenge, userHandle()) }))
        .toMatchObject({ replayed: true, commit: mainHead() });
      await expect(actions.approvalChallenge(principal, { verb: "land", task: "t-fin-land" })).rejects.toThrow(/already landed/);
      expect(getPasskeyChallenge(store.handle, again.challenge)?.consumedAt).not.toBeNull();
    });

    test.each(["land", "undo"])("a crashed ref-only %s stays reviewable on the phone while Git is busy and after another checkout moved it", async kind => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const task = "t-crashed-ref";
      await accepted(task, key);
      const git = (...args: string[]) => execFileSync("git", ["-C", REPO, ...args], { encoding: "utf8" }).trim();
      git("checkout", "-qb", "elsewhere");
      const review = async (into?: string) => actions.approvalChallenge(principal, { task, verb: "land", into }) as Promise<{
        challenge: string; binding: { planKey: string }; terms: { kind: string; recovery: Record<string, string> }
      }>;
      const confirm = async (ch: Awaited<ReturnType<typeof review>>, into?: string) => actions.taskLand(principal, {
        task, into, key: ch.binding.planKey, challenge: ch.challenge, idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, ch.challenge, userHandle()),
      });
      if (kind === "undo") await confirm(await review("main"), "main");
      await crashLanding(dir, task, now, "after ref", kind === "undo");
      const offer = () => phoneFinishOf(store, store.taskFamilyOf(task, null, true)!, "alex",
        { now, access: { principal: "operator", repos: [REPO] }, evidenceRoot, git: () => null });
      const lock = join(REPO, ".git", "HEAD.lock");
      writeFileSync(lock, "ref: refs/heads/elsewhere\n");
      await expect(review()).rejects.toThrow(/Git is busy/);
      expect(offer()).toEqual({ step: "recover", canAct: true });
      expect(readFileSync(lock, "utf8")).toBe("ref: refs/heads/elsewhere\n");
      rmSync(lock);
      git("commit", "-q", "--allow-empty", "-m", "Separate work");
      const other = git("rev-parse", "HEAD");
      const committed = mainHead();
      git("update-ref", "refs/heads/main", other, committed);
      const ch = await review();
      expect(offer()).toEqual({ step: "recover", canAct: true });
      expect(ch.terms).toMatchObject({ kind: "dismiss", recovery: { dismiss: ch.binding.planKey } });
      expect(Object.keys(ch.terms.recovery)).toEqual(["dismiss"]);
      if (kind === "undo") {
        git("update-ref", "refs/heads/main", committed, other);
        const exact = await review();
        expect(exact.terms.kind).toBe("complete");
        await expect(confirm(exact)).resolves.toMatchObject({ ok: true, mode: "undo" });
        expect(getPasskeyChallenge(store.handle, exact.challenge)?.consumedAt).not.toBeNull();
        expect(landingOf(store, task)?.undone).toBe(true);
        expect(mainHead()).toBe(committed);
      } else {
        await expect(confirm(ch)).resolves.toMatchObject({ ok: true, landed: false, mode: "dismiss" });
        expect(getPasskeyChallenge(store.handle, ch.challenge)?.consumedAt).not.toBeNull();
        expect(mainHead()).toBe(other);
      }
      expect(offer()?.step).not.toBe("recover");
    });

    test.each(["complete", "rollback", "dismiss"] as const)("the paired phone can %s only the interrupted landing it reviewed", async choice => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const task = "t-interrupted";
      await accepted(task, key);
      const old = mainHead(), lock = join(REPO, ".git", "HEAD.lock");
      let locked = false;
      const interrupted = createCompanionActions({ runtime, workspaceLabel: () => "Studio Mac", git: async (file, args, opts) => {
        if (args.includes("read-tree")) locked = existsSync(lock);
        if (args.includes("read-tree") || args.some(arg => arg.startsWith("toolroll: rollback land"))) {
          throw Error("interrupted");
        }
        return execRun(file, args, opts);
      } });
      const review = async (plan?: string) => await actions.approvalChallenge(principal, { task, verb: "land", key: plan }) as {
        challenge: string; binding: { planKey: string }; terms: { kind: string; commit: string; onto: string; recovery: Record<typeof choice, string> }
      };
      const submit = (ch: Awaited<ReturnType<typeof review>>, plan = ch.binding.planKey, server = actions) =>
        server.taskLand(principal, { task, key: plan, challenge: ch.challenge, idempotencyKey: randomUUID(),
          assertion: buildAssertionPayload(key, ch.challenge, userHandle()) });
      const first = await review();
      await expect(submit(first, first.binding.planKey, interrupted)).rejects.toThrow();
      expect(locked).toBe(true);
      expect(existsSync(lock)).toBe(false);
      expect(mainHead()).toBe(first.terms.commit);
      writeFileSync(lock, "toolroll-land 2147483647\n");
      expect(phoneFinishOf(store, store.taskFamilyOf(task, null, true)!, "alex",
        { now, access: { principal: "operator", repos: [REPO] }, evidenceRoot, git: () => null })).toEqual({ step: "recover", canAct: true });
      const again = await review();
      expect(existsSync(lock)).toBe(false);
      expect(again.terms).toMatchObject({ kind: "complete", commit: first.terms.commit, onto: old });
      const selected = await review(again.terms.recovery[choice]);
      expect(selected.terms.kind).toBe(choice);
      await expect(submit(selected, again.terms.recovery[choice === "dismiss" ? "complete" : "dismiss"])).rejects.toThrow();
      expect(getPasskeyChallenge(store.handle, selected.challenge)?.consumedAt).toBeNull();
      await expect(submit(selected)).resolves.toMatchObject({ ok: true, landed: choice === "complete", mode: choice });
      expect(getPasskeyChallenge(store.handle, selected.challenge)?.consumedAt).not.toBeNull();
      expect(mainHead()).toBe(choice === "rollback" ? old : first.terms.commit);
      expect(readFileSync(join(REPO, "src/auth.ts"), "utf8")).toBe(choice === "complete" ? "new\n" : "old\n");
      await expect(review(selected.binding.planKey)).rejects.toThrow();
      execFileSync("git", ["-C", REPO, "checkout", "-q", "-b", "after-recovery"]);
    });

    test("a checked-out branch that diverged after review stays untouched", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const task = "t-diverged";
      await accepted(task, key);
      const ch = await actions.approvalChallenge(principal, { verb: "land", task }) as { challenge: string; binding: { planKey: string } };
      execFileSync("git", ["-C", REPO, "commit", "-q", "--allow-empty", "-m", "other work"]);
      const moved = mainHead();
      await expect(actions.taskLand(principal, { task, key: ch.binding.planKey, challenge: ch.challenge,
        idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, ch.challenge, userHandle()) })).rejects.toThrow(/moved/);
      expect(mainHead()).toBe(moved);
      expect(getPasskeyChallenge(store.handle, ch.challenge)?.consumedAt).toBeNull();
    });

    test("a merge challenge carries the bound pull request, head and method; a method that changed is refused as changed and merges nothing", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const { runId, headSha } = seedReviewableResult("t-fin-ship");
      seedPullRequest("t-fin-ship", runId, headSha);
      const merges: string[] = [];
      const ship = createCompanionActions({ runtime, workspaceLabel: () => "Studio Mac", phoneMerge: true, publishExec: gh(headSha, merges) });
      const ch = (await ship.approvalChallenge(principal, { verb: "ship", runId })) as { challenge: string; freshApproved: boolean;
        terms: { kind: string; title: string; pr: number; head: string; method: string; base: string | null; lines: string[] } };
      expect(ch.freshApproved).toBe(false);
      expect(ch.terms).toMatchObject({ kind: "merge", title: "Merge pull request #42", pr: 42, head: headSha, method: "squash", base: "main",
        lines: ["Squash-merges PR #42 into main and deletes its branch."] });
      // The project's merge method changes after the phone read it: the signed method is no longer the one that would run.
      store.savePublicationGrant({ repo: REPO, githubRepo: "ap9000/toolroll", remote: "origin", headPrefix: "toolroll/", base: "main", capabilities: ["push-branch", "open-pr"],
        selector: "ours", draft: false, grantedBy: "alex", merge: true, mergeMethod: "merge", mergeDeleteBranch: false }, now);
      await expect(ship.taskShip(principal, { runId, challenge: ch.challenge, idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, ch.challenge, userHandle()) }))
        .rejects.toMatchObject({ code: "changed" });
      expect(merges).toEqual([]);
      expect(getPasskeyChallenge(store.handle, ch.challenge)?.consumedAt).toBeNull();
    });

    test("Codex R1 #1: a publish binds where it opens; a destination changed after the challenge is refused as changed, publishes nothing, consumes nothing", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const { runId, receiptDigest } = seedReviewableResult("t-fin-pub");
      const grant = (base: string, githubRepo = "ap9000/toolroll") => store.savePublicationGrant({ repo: REPO, githubRepo, remote: "origin", headPrefix: "toolroll/", base,
        capabilities: ["push-branch", "open-pr"], selector: "all", draft: false, grantedBy: "alex", merge: false, mergeMethod: "squash", mergeDeleteBranch: true, publishOn: "complete" }, now);
      grant("main");
      const ch = (await actions.approvalChallenge(principal, { verb: "accept", task: "t-fin-pub", runId, receiptDigest, publish: true, forceFresh: true })) as {
        challenge: string; binding: { destination: { githubRepo: string; base: string; remote: string } | null }; terms: { target: string; lines: string[] } };
      expect(ch.binding.destination).toMatchObject({ githubRepo: "ap9000/toolroll", remote: "origin", base: "main" });
      expect(ch.terms.target).toBe("ap9000/toolroll into main");
      for (const moved of [() => grant("release"), () => grant("main", "someone-else/toolroll")]) {
        moved();
        await expect(actions.taskAccept(principal, { task: "t-fin-pub", runId, receiptDigest, publish: true, challenge: ch.challenge, idempotencyKey: randomUUID(),
          assertion: buildAssertionPayload(key, ch.challenge, userHandle()) })).rejects.toMatchObject({ code: "changed" });
        expect(store.publicationForRun(runId)).toBeNull();
        expect(getPasskeyChallenge(store.handle, ch.challenge)?.consumedAt).toBeNull();
        expect(assignmentOf(store, "t-fin-pub", now, { principal: "operator", repos: [REPO] }, evidenceRoot)?.state).toBe("ready-to-check");
      }
      // The same destination as shown publishes there.
      grant("main");
      const again = (await actions.approvalChallenge(principal, { verb: "accept", task: "t-fin-pub", runId, receiptDigest, publish: true, forceFresh: true })) as { challenge: string };
      expect(await actions.taskAccept(principal, { task: "t-fin-pub", runId, receiptDigest, publish: true, challenge: again.challenge, idempotencyKey: randomUUID(),
        assertion: buildAssertionPayload(key, again.challenge, userHandle()) })).toMatchObject({ accepted: true, published: true });
      expect(store.publicationForRun(runId)).toMatchObject({ githubRepo: "ap9000/toolroll", base: "main" });
    });

    test("Codex R1 #2: a merge binds the pull request's base as GitHub reads it; a base retargeted after the challenge is refused as changed and merges nothing", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const { runId, headSha } = seedReviewableResult("t-fin-base");
      seedPullRequest("t-fin-base", runId, headSha);
      let base = "develop";
      const merges: string[] = [];
      const exec: PublishExec = async (_cmd, args) => {
        const joined = args.join(" ");
        if (joined.includes("pr merge")) { merges.push(joined); return { timedOut: false, notFound: false, code: 0, stdout: "", stderr: "" }; }
        return { timedOut: false, notFound: false, code: 0, stdout: JSON.stringify({ state: merges.length > 0 ? "MERGED" : "OPEN", isDraft: false, headRefOid: headSha, baseRefName: base,
          url: "https://github.com/ap9000/toolroll/pull/42", mergeCommit: merges.length > 0 ? { oid: "c".repeat(40) } : null,
          statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }] }), stderr: "" };
      };
      const ship = createCompanionActions({ runtime, workspaceLabel: () => "Studio Mac", phoneMerge: true, publishExec: exec });
      // The base shown and signed is GitHub's (develop), not the one recorded when the pull request opened (main).
      const ch = (await ship.approvalChallenge(principal, { verb: "ship", runId })) as { challenge: string; binding: { base: string; githubRepo: string }; terms: { base: string; lines: string[] } };
      expect(ch.binding).toMatchObject({ base: "develop", githubRepo: "ap9000/toolroll" });
      expect(ch.terms.base).toBe("develop");
      expect(ch.terms.lines).toEqual(["Squash-merges PR #42 into develop and deletes its branch."]);
      // Retargeted on GitHub after the person looked: refused as a change, nothing merges, nothing is consumed.
      base = "main";
      await expect(ship.taskShip(principal, { runId, challenge: ch.challenge, idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, ch.challenge, userHandle()) }))
        .rejects.toMatchObject({ code: "changed" });
      expect(merges).toEqual([]);
      expect(getPasskeyChallenge(store.handle, ch.challenge)?.consumedAt).toBeNull();
      // Read again, the new base is what is signed, and it merges.
      const again = (await ship.approvalChallenge(principal, { verb: "ship", runId })) as { challenge: string; binding: { base: string } };
      expect(again.binding.base).toBe("main");
      expect(await ship.taskShip(principal, { runId, challenge: again.challenge, idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, again.challenge, userHandle()) }))
        .toMatchObject({ shipped: true });
      expect(merges).toHaveLength(1);
      expect(merges[0]).toContain(`--match-head-commit ${headSha}`);
    });

    test("Codex R1 #2: a base GitHub changed between its fresh read and the merge is reported as merged elsewhere, never as this merge", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const { runId, headSha } = seedReviewableResult("t-fin-race");
      seedPullRequest("t-fin-race", runId, headSha);
      let merged = false;
      const exec: PublishExec = async (_cmd, args) => {
        const joined = args.join(" ");
        if (joined.includes("pr merge")) { merged = true; return { timedOut: false, notFound: false, code: 0, stdout: "", stderr: "" }; }
        return { timedOut: false, notFound: false, code: 0, stdout: JSON.stringify({ state: merged ? "MERGED" : "OPEN", isDraft: false, headRefOid: headSha, baseRefName: merged ? "release" : "main",
          url: "https://github.com/ap9000/toolroll/pull/42", mergeCommit: merged ? { oid: "c".repeat(40) } : null,
          statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }] }), stderr: "" };
      };
      const ship = createCompanionActions({ runtime, workspaceLabel: () => "Studio Mac", phoneMerge: true, publishExec: exec });
      const ch = (await ship.approvalChallenge(principal, { verb: "ship", runId })) as { challenge: string };
      await expect(ship.taskShip(principal, { runId, challenge: ch.challenge, idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, ch.challenge, userHandle()) }))
        .rejects.toMatchObject({ code: "merged_elsewhere", message: expect.stringContaining("It merged into release, not main") });
      // Codex R2 C: kept on the task as a merge that happened and needs a person, never as this merge.
      expect(store.handle.prepare("SELECT outcome FROM action_ledger WHERE run_id = ? AND action = ?").get(runId, MERGED_ELSEWHERE_ACTION)).toEqual({ outcome: "needs-person" });
      expect(pullRequestViewOf(store, runId)).toMatchObject({ state: "failed", label: "Merged into another branch", mergeCommit: null, canMerge: false });
    });

    test("Codex R2 A: Merge from the phone is off: the challenge and the merge are refused before anything reaches GitHub", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const { runId, headSha } = seedReviewableResult("t-fin-off");
      seedPullRequest("t-fin-off", runId, headSha);
      const calls: string[] = [];
      const exec: PublishExec = async (_cmd, args) => { calls.push(args.join(" ")); return { timedOut: false, notFound: false, code: 0, stdout: "{}", stderr: "" }; };
      const off = createCompanionActions({ runtime, workspaceLabel: () => "Studio Mac", publishExec: exec });
      await expect(off.approvalChallenge(principal, { verb: "ship", runId })).rejects.toMatchObject({ code: "refused", message: PHONE_MERGE_OFF });
      await expect(off.taskShip(principal, { runId, challenge: "x", idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, "x", userHandle()) }))
        .rejects.toMatchObject({ code: "refused", message: PHONE_MERGE_OFF });
      expect(calls).toEqual([]);
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM action_ledger WHERE run_id = ? AND action = ?").get(runId, MERGE_PROVED_ACTION)).toEqual({ n: 0 });
    });

    test("Codex R2 B: a pull request retargeted and merged by someone else after the challenge is never reported or recorded as this merge", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const { runId, headSha } = seedReviewableResult("t-fin-taken");
      seedPullRequest("t-fin-taken", runId, headSha);
      let view = { state: "OPEN", base: "main", head: headSha };
      const merges: string[] = [];
      const exec: PublishExec = async (_cmd, args) => {
        const joined = args.join(" ");
        if (joined.includes("pr merge")) { merges.push(joined); return { timedOut: false, notFound: false, code: 0, stdout: "", stderr: "" }; }
        return { timedOut: false, notFound: false, code: 0, stdout: JSON.stringify({ state: view.state, isDraft: false, headRefOid: view.head, baseRefName: view.base,
          url: "https://github.com/ap9000/toolroll/pull/42", mergeCommit: view.state === "MERGED" ? { oid: "d".repeat(40) } : null,
          statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }] }), stderr: "" };
      };
      const ship = createCompanionActions({ runtime, workspaceLabel: () => "Studio Mac", phoneMerge: true, publishExec: exec });
      for (const [taken, words] of [[{ state: "MERGED", base: "release", head: headSha }, "It merged into release, not main"],
        [{ state: "MERGED", base: "main", head: "e".repeat(40) }, "It merged at eeeeeee, not the approved"]] as const) {
        view = { state: "OPEN", base: "main", head: headSha };
        const ch = (await ship.approvalChallenge(principal, { verb: "ship", runId })) as { challenge: string };
        view = { ...taken };
        await expect(ship.taskShip(principal, { runId, challenge: ch.challenge, idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, ch.challenge, userHandle()) }))
          .rejects.toMatchObject({ code: "merged_elsewhere", message: expect.stringContaining(words) });
        expect(merges).toEqual([]);
        expect(store.handle.prepare("SELECT COUNT(*) AS n FROM action_ledger WHERE run_id = ? AND action = ?").get(runId, MERGED_ACTION)).toEqual({ n: 0 });
        expect(pullRequestViewOf(store, runId)).toMatchObject({ state: "failed", label: "Merged into another branch", mergeCommit: null });
      }
    });

    test("an open approvals window never covers a landing, a merge or a publish, even for routine work", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      await accepted("t-fin-lease-land", key);
      const unlockCh = (await actions.approvalChallenge(principal, { verb: "unlock" })) as { challenge: string };
      expect(await actions.passkeyUnlock(principal, { challenge: unlockCh.challenge, assertion: buildAssertionPayload(key, unlockCh.challenge, userHandle()) })).toMatchObject({ unlocked: true });
      const landCh = (await actions.approvalChallenge(principal, { verb: "land", task: "t-fin-lease-land" })) as { challenge: string; freshApproved: boolean; binding: { planKey: string } };
      expect(landCh).toMatchObject({ freshApproved: false });
      expect(landCh.challenge).not.toBe("");
      const before = mainHead();
      await expect(actions.taskLand(principal, { task: "t-fin-lease-land", key: landCh.binding.planKey, idempotencyKey: randomUUID(), useFreshSession: true }))
        .rejects.toMatchObject({ code: "invalid_params" });
      expect(mainHead()).toBe(before);
      expect(landingOf(store, "t-fin-lease-land")).toBeNull();

      const { runId: shipRun, headSha } = seedReviewableResult("t-fin-lease-ship");
      seedPullRequest("t-fin-lease-ship", shipRun, headSha);
      const merges: string[] = [];
      const ship = createCompanionActions({ runtime, workspaceLabel: () => "Studio Mac", phoneMerge: true, publishExec: gh(headSha, merges) });
      const shipCh = (await ship.approvalChallenge(principal, { verb: "ship", runId: shipRun })) as { challenge: string; freshApproved: boolean };
      expect(shipCh).toMatchObject({ freshApproved: false });
      expect(shipCh.challenge).not.toBe("");
      await expect(ship.taskShip(principal, { runId: shipRun, idempotencyKey: randomUUID(), useFreshSession: true })).rejects.toMatchObject({ code: "invalid_params" });
      expect(merges).toEqual([]);
      const { runId, receiptDigest } = seedReviewableResult("t-fin-lease-pub");
      await expect(ship.taskAccept(principal, { task: "t-fin-lease-pub", runId, receiptDigest, publish: true, idempotencyKey: randomUUID(), useFreshSession: true }))
        .rejects.toMatchObject({ code: "passkey_step_up_required" });
    });

    test("a viewer's phone and a removed phone can't land or merge, or even read the terms", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const { runId, headSha } = seedReviewableResult("t-fin-who");
      seedPullRequest("t-fin-who", runId, headSha);
      const merges: string[] = [];
      const ship = createCompanionActions({ runtime, workspaceLabel: () => "Studio Mac", phoneMerge: true, publishExec: gh(headSha, merges) });
      expect(addApprover(store, "vic", now, { name: "alex", token: alexToken }).ok).toBe(true);
      store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = ?").run("vic");
      const viewer = pairDevice(DEVICE_2, "vic");
      await expect(ship.approvalChallenge(viewer, { verb: "ship", runId })).rejects.toMatchObject({ code: "refused" });
      await expect(ship.approvalChallenge(viewer, { verb: "land", task: "t-fin-who" })).rejects.toMatchObject({ code: "refused" });
      await expect(ship.taskShip(viewer, { runId, challenge: "x", idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, "x", userHandle()) }))
        .rejects.toMatchObject({ code: "refused" });
      // The approver's own challenge, then the phone is removed before the passkey is used: nothing merges.
      const ch = (await ship.approvalChallenge(principal, { verb: "ship", runId })) as { challenge: string };
      expect(revokePairedDeviceRecord(store.handle, DEVICE_1, now, "removed")).toBe(true);
      await expect(ship.taskShip(principal, { runId, challenge: ch.challenge, idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, ch.challenge, userHandle()) }))
        .rejects.toMatchObject({ code: "standing_revoked" });
      await expect(ship.approvalChallenge(principal, { verb: "land", task: "t-fin-who" })).rejects.toMatchObject({ code: "standing_revoked" });
      expect(merges).toEqual([]);
    });

    test("the finishing step the phone reads: Accept and open a pull request, Open pull request, Merge, Land and Undo", async () => {
      const key = createSimulatedPasskey();
      await enrollKey(key);
      const read = (taskId: string, viewer = "alex") => phoneFinishOf(store, store.taskFamilyOf(taskId, null, true)!, viewer,
        { now, access: { principal: "operator", repos: [REPO], includeUnplaced: false, viewer: null }, evidenceRoot, git: (cwd, args) => {
          try { return execFileSync("git", ["-C", cwd, ...args]).toString("utf8").trim(); } catch { return null; }
        } });
      // A project without pull requests: Land once accepted, then Undo.
      await accepted("t-fin-read-land", key);
      expect(read("t-fin-read-land")).toMatchObject({ step: "land", canLand: true, canUndo: false, landed: null, canAct: true });
      // The folder stands on another branch, so main itself moves (no handoff), and Undo is offered.
      const base = mainHead();
      execFileSync("git", ["-C", REPO, "checkout", "-q", "-b", "elsewhere"]);
      const ch = (await actions.approvalChallenge(principal, { verb: "land", task: "t-fin-read-land", into: "main" })) as { challenge: string; binding: { planKey: string } };
      expect(await actions.taskLand(principal, { task: "t-fin-read-land", key: ch.binding.planKey, into: "main", challenge: ch.challenge, idempotencyKey: randomUUID(),
        assertion: buildAssertionPayload(key, ch.challenge, userHandle()) })).toMatchObject({ landed: true, mode: "ref" });
      expect(read("t-fin-read-land")).toMatchObject({ step: "land", branch: "main", canLand: false, canUndo: true });
      // Back to the start, for the next result.
      execFileSync("git", ["-C", REPO, "update-ref", "refs/heads/main", base]);
      execFileSync("git", ["-C", REPO, "checkout", "-q", "main"]);
      const { runId, headSha } = seedReviewableResult("t-fin-read-pr");
      // With pull requests: a waiting result offers Accept and open one; a result with one offers Merge (not to a viewer).
      store.savePublicationGrant({ repo: REPO, githubRepo: "ap9000/toolroll", remote: "origin", headPrefix: "toolroll/", base: "main", capabilities: ["push-branch", "open-pr"],
        selector: "all", draft: false, grantedBy: "alex", merge: false, mergeMethod: "squash", mergeDeleteBranch: true, publishOn: "complete" }, now);
      expect(read("t-fin-read-pr")).toMatchObject({ step: "open-pr", accepted: false, run: runId, target: "ap9000/toolroll into main" });
      seedPullRequest("t-fin-read-pr", runId, headSha);
      store.handle.prepare("UPDATE publication SET last_check_state = 'passing' WHERE run = ?").run(runId);
      expect(read("t-fin-read-pr")).toMatchObject({ step: "merge", pr: 42, state: "ready", canMerge: true, method: "squash" });
      expect(addApprover(store, "vic", now, { name: "alex", token: alexToken }).ok).toBe(true);
      store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = ?").run("vic");
      expect(read("t-fin-read-pr", "vic")).toMatchObject({ step: "merge", canMerge: false, canAct: false });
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
      now = new Date(T0.getTime() + 125_000);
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
      now = new Date(T0.getTime() + PASSKEY_ENROLLMENT_WINDOW_MS + 1);
      expect(await status(principal)).toMatchObject({ enrollmentOpen: false });
    });
  });
});
