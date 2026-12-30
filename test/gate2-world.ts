/** One paired phone, its owner and a real repository, new for every test: what the Gate 2 files share. */
import { planApprovalFor } from "../src/plan-approval.js";
import { afterEach, beforeEach, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign as cryptoSign, type KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store } from "../src/store.js";
import { assignmentOf } from "../src/assignment.js";
import { addApprover, propose } from "../src/scope.js";
import { createCompanionActions, type CompanionActionHandlers } from "../src/companion/actions.js";
import type { CompanionReadRuntime } from "../src/companion/reads.js";
import type { PairedDevicePrincipal } from "../src/companion/daemon.js";
import { activatePendingDevice, savePendingDevice } from "../src/companion/store.js";
import { encodeCbor } from "./webauthn-test-support.js";
import { derivePasskeyUserHandle, PASSKEY_ORIGIN, PASSKEY_RP_ID, type WebAuthnAssertionPayload } from "../src/companion/webauthn.js";
import { storeEvidence } from "../src/evidence.js";
import { sealVerificationReceipt } from "../src/verification-evidence.js";
import { recordRunCheckLevel } from "../src/check-levels.js";

export const T0 = new Date("2026-11-28T10:00:00.000Z");
/** Device ids as the daemon mints them (daemon.ts: `dev_` + 16 hex = 20 characters), so proof rows are sized for real. */
export const DEVICE_1 = "dev_0f1e2d3c4b5a6978";
export const DEVICE_2 = "dev_8796a5b4c3d2e1f0";
export let REPO = "/repo/gate2-passkey";

export interface SimulatedPasskey {
  credentialId: string;
  privateKey: KeyObject;
  publicKey: KeyObject;
  x: Buffer;
  y: Buffer;
  signCount: number;
}

export function createSimulatedPasskey(credentialId = `cred-${randomUUID()}`): SimulatedPasskey {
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

export function buildRegistrationPayload(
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

export function buildAssertionPayload(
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

export let dir = "";
export let evidenceRoot = "";
export let store: Store;
export let now = new Date(T0.getTime());
export let principal: PairedDevicePrincipal;
export let actions: CompanionActionHandlers;
export let runtime: CompanionReadRuntime;
export let alexToken = "";

export function makeRuntime(s: Store): CompanionReadRuntime {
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

export function pairDevice(deviceId: string, accountName: string): PairedDevicePrincipal {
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

export async function enrollKey(key: SimulatedPasskey, dev = principal): Promise<void> {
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

export function createTaskWithScope(taskId: string, touches: string[] = ["src/auth.ts"]): { digest: string; scopeDigest: string; taskRef: number } {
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

export function seedReviewableResult(taskId: string, opts: { refuted?: boolean; touches?: string[] } = {}): { runId: number; receiptDigest: string; headSha: string } {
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
  storeEvidence(store, evidenceRoot, runId, "diff-stat", "diff-stat.json", Buffer.from(JSON.stringify({ schema: 1, head: HEAD, base: BASE, filesTruncated: false, fileCount: 1, additions: 1, deletions: 1, binaryCount: 0, files: [{ path: "src/auth.ts", additions: 1, deletions: 1 }] })), "git diff --numstat", now, { captureStatus: "ok" });
  storeEvidence(store, evidenceRoot, runId, "check-log", "checks.txt", Buffer.from("1 passed\n"), "true", now, { captureStatus: "ok" });
  sealVerificationReceipt(store, evidenceRoot, runId, HEAD, store.liveVerifyCommand(REPO)!, { configured: true, ran: true, exitCode: 0 }, now);
  store.recordRunCheck(runId, { status: "passed", exitCode: 0, suites: [] }, now);
  const assigned = assignmentOf(store, taskId, now, { principal: "operator", repos: [REPO] }, evidenceRoot);
  expect(assigned?.receipt).not.toBeNull();
  return { runId, receiptDigest: assigned!.receipt!.digest, headSha: HEAD };
}

export function seedPullRequest(taskId: string, runId: number, headSha: string): void {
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

export function setNow(at: Date): void { now = at; }

export const userHandle = () => derivePasskeyUserHandle(store.workspaceIdentity().id, "alex");
/** An accepted result, with the phone's approvals locked again. */
export async function accepted(taskId: string, key: SimulatedPasskey): Promise<{ runId: number; headSha: string }> {
  const { runId, receiptDigest, headSha } = seedReviewableResult(taskId);
  const ch = (await actions.approvalChallenge(principal, { verb: "accept", task: taskId, runId, receiptDigest, forceFresh: true })) as { challenge: string };
  await actions.taskAccept(principal, { task: taskId, runId, receiptDigest, challenge: ch.challenge, idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, ch.challenge, userHandle()) });
  await actions.passkeyLock(principal);
  return { runId, headSha };
}
export const mainHead = () => execFileSync("git", ["-C", REPO, "rev-parse", "main"]).toString("utf8").trim();
