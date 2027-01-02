/**
 * Release approval passkey enforcement on every surface + Start release in console and lead chat
 * (plan-v2 §Slice B #4).
 */
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign as cryptoSign } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { serverRequest } from "../test/server-request.js";
import { createDecisionServer } from "./serve.js";
import { openStore, openReleaseAuthority, releaseAuthorityOfTask, type Store } from "./store.js";
import { planApprovalFor } from "./plan-approval.js";
import { approve, approvalOf, deployCheckApprovalMethodOf, deployCheckGuardNote, freshFacts, hashPassword, passkeyDeployCheckOf, personApprovalOf, propose, RELEASE_PASSKEY_REQUIRED } from "./scope.js";
import { releaseCheckPurposeFor, releaseTermsFor } from "./release-carry.js";
import { recordReleaseCi, releaseApprovalCard, noteReleaseReady, releasePushOf } from "./release-approval.js";
import { releaseApprovalSetting } from "./release-authority.js";
import { authorizeAutoCheck, sealAutoGreen, setReleaseApproval } from "./release-auto.js";
import { journalFile } from "./release.js";
import { setOwnerMode } from "./owner-mode.js";
import { canonicalJson, derivePasskeyUserHandle, PASSKEY_ORIGIN, PASSKEY_RP_ID } from "./companion/webauthn.js";
import { insertAccountPasskey, savePasskeyChallenge, savePendingDevice, activatePendingDevice } from "./companion/store.js";
import { ApnsPushCoordinator, setStoreApnsCoordinator } from "./companion/push.js";
import { CONSOLE_PASSKEY_DEVICE_ID, type PasskeyAssertionProof } from "./companion/passkey-gate.js";
import { executeSharedAction, prepareSharedAction } from "./chat-actions.js";
import { verifyApproverStanding } from "./principal.js";
import { RELEASE_START_ACTION, type ReleaseStartPlan } from "./release-start.js";
import { runOperate } from "./operate.js";
import { EVIDENCE, releaseFixture, letApprovalsCarry } from "../test/release-fixture.js";
import { authorize, check, green, seal as sealAutoWorld } from "../test/auto-approve-world.js";

const NOW = new Date("2026-12-04T12:00:00.000Z");
const LATER = (ms: number) => new Date(NOW.getTime() + ms);
const ORIGIN = "http://127.0.0.1:4180";
const DEVICE_ID = "dev_0f1e2d3c4b5a6978";
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function initRepo(dir: string): { repo: string; head: string } {
  const repo = join(dir, "toolroll-app");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "toolroll-app", version: "1.2.3" }));
  execFileSync("git", ["add", "package.json"], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  return { repo, head };
}

function enrollPasskey(store: Store, accountName: string) {
  const identity = store.workspaceIdentity();
  const account = store.accountOf(accountName)!;
  savePendingDevice(store.handle, {
    deviceId: DEVICE_ID,
    deviceName: "Owner iPhone",
    accountName,
    accountGeneration: account.generation,
    recoveryGeneration: identity.recoveryGeneration,
    phoneStaticPub: Buffer.alloc(32, 1),
    deviceRelayPub: Buffer.alloc(32, 2),
    devicePsk: Buffer.alloc(32, 3),
    createdAt: NOW.toISOString(),
  });
  activatePendingDevice(store, DEVICE_ID, NOW);
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const credentialId = Buffer.from(`cred-${randomUUID()}`, "utf8").toString("base64url");
  const userHandle = derivePasskeyUserHandle(identity.id, accountName);
  const spki = publicKey.export({ format: "der", type: "spki" }).toString("base64url");
  insertAccountPasskey(store.handle, {
    credentialId,
    workspaceId: identity.id,
    accountName,
    userHandle: userHandle.toString("base64url"),
    publicKeySpki: spki,
    signCount: 0,
    label: "Owner Passkey",
    createdAt: NOW.toISOString(),
    recoveryGeneration: identity.recoveryGeneration,
  });
  return {
    credentialId,
    userHandle: userHandle.toString("base64url"),
    signChallenge(challenge: string, rpId: string, origin: string) {
      const rpHash = createHash("sha256").update(rpId).digest();
      const flags = 0x01 | 0x04 | 0x08 | 0x10;
      const counter = Buffer.alloc(4);
      counter.writeUInt32BE(1, 0);
      const authData = Buffer.concat([rpHash, Buffer.from([flags]), counter]);
      const clientRaw = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin }), "utf8");
      const clientHash = createHash("sha256").update(clientRaw).digest();
      const sig = cryptoSign("sha256", Buffer.concat([authData, clientHash]), privateKey);
      return {
        credentialId,
        authenticatorData: authData.toString("base64url"),
        clientDataJSON: clientRaw.toString("base64url"),
        signature: sig.toString("base64url"),
        userHandle: userHandle.toString("base64url"),
      };
    },
    issueExactApproveProof(taskId: string, sawDigest: string, now = NOW): PasskeyAssertionProof {
      const challenge = Buffer.from(randomUUID(), "utf8").toString("base64url");
      savePasskeyChallenge(store.handle, {
        challenge,
        kind: "approve",
        workspaceId: identity.id,
        accountName,
        deviceId: DEVICE_ID,
        recoveryGeneration: identity.recoveryGeneration,
        bindingJson: canonicalJson({ verb: "approve", taskId, sawDigest }),
        expiresAt: new Date(now.getTime() + 120_000).toISOString(),
      });
      const rpHash = createHash("sha256").update(PASSKEY_RP_ID).digest();
      const flags = 0x01 | 0x04 | 0x08 | 0x10;
      const counter = Buffer.alloc(4);
      counter.writeUInt32BE(1, 0);
      const authData = Buffer.concat([rpHash, Buffer.from([flags]), counter]);
      const clientRaw = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin: PASSKEY_ORIGIN }), "utf8");
      const clientHash = createHash("sha256").update(clientRaw).digest();
      const sig = cryptoSign("sha256", Buffer.concat([authData, clientHash]), privateKey);
      return {
        kind: "assertion",
        deviceId: DEVICE_ID,
        challenge,
        assertion: {
          credentialId,
          authenticatorData: authData.toString("base64url"),
          clientDataJSON: clientRaw.toString("base64url"),
          signature: sig.toString("base64url"),
          userHandle: userHandle.toString("base64url"),
        },
      };
    },
  };
}

function makeReleaseTask(store: Store, repo: string, head: string, taskId = "release-1.2.3"): { digest: string } {
  store.upsertProject(repo, "toolroll-app", NOW, { remoteUrl: "https://github.com/owner/toolroll-app.git" });
  store.setVerifyCommand({ repo, command: "npm test", timeoutMs: 60_000, approvedBy: "alex" }, NOW);
  for (const phase of ["build", "plan", "review"] as const) {
    store.setPhaseConfig("installation", phase, "claude", "claude-sonnet-4-6", "alex", NOW);
  }
  store.createTask({ id: taskId, title: "Release 1.2.3" }, NOW);
  const ref = store.refFor("built-in", taskId).id;
  store.placeTask(ref, repo, {}, NOW);
  letApprovalsCarry(store, repo);
  const terms = releaseTermsFor(store, { repo, version: "1.2.3", branch: "release-1.2.3", pr: 42, candidate: head, now: NOW });
  if (!terms.ok) throw new Error(terms.why);
  const scope = propose(store, {
    taskId,
    goal: "Verify release 1.2.3",
    candidate: head,
    acceptance: [{ id: "c1", statement: "The release check passes", how: null, evidence: ["check"] }],
    releaseTerms: terms.terms,
    now: NOW,
  });
  recordReleaseCi(store, { taskId, candidate: head, state: "passed", failed: [], runs: [{ name: "ci", status: "completed", conclusion: "success" }], now: NOW });
  return { digest: scope.digest };
}

describe("Release approval passkey enforcement on every surface (B4)", () => {
  test("refuses session-only (even in fast mode), password-now, unpaired device, chat, and CLI approval; allows live exact-action passkey", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-release-pk-")));
    dirs.push(dir);
    const { repo, head } = initRepo(dir);
    const dbPath = join(dir, "orders.db");
    const store = openStore(dbPath);
    const password = "owner-password-1";
    store.bootstrapApproverIfNone("alex", hashPassword(password), NOW);
    setOwnerMode(store, "fast", "alex", NOW);
    const passkey = enrollPasskey(store, "alex");
    const { digest } = makeReleaseTask(store, repo, head, "release-1.2.3");

    try {
      // 1. Negative: session-only in fast mode is refused
      const sessionRes = freshFacts.run(
        { actor: "alex", local: true, allowlisted: true, live: () => true, passwordAt: () => null, ssoReauthAt: () => null, ssoNow: () => null, consumeSsoNow: () => () => {}, floor: () => 0, stamp: () => {} } as never,
        () => approve(store, "release-1.2.3", "alex", NOW, digest, ""),
      );
      expect(sessionRes).toEqual({ ok: false, reason: "policy", message: RELEASE_PASSKEY_REQUIRED });
      expect(approvalOf(store.getScope("release-1.2.3")).approved).toBe(false);

      // 2. Negative: typed password is refused
      const pwRes = approve(store, "release-1.2.3", "alex", NOW, digest, password);
      expect(pwRes).toEqual({ ok: false, reason: "policy", message: RELEASE_PASSKEY_REQUIRED });

      // 3. Negative: chat approval is refused
      const chatRes = approve(store, "release-1.2.3", "alex", NOW, digest, "", {}, undefined, { modeDigest: "m", shown: null });
      expect(chatRes).toEqual({ ok: false, reason: "policy", message: RELEASE_PASSKEY_REQUIRED });

      // 4. An unpaired device has no authority, even with the correct release digest.
      const leaseRes = approve(store, "release-1.2.3", "alex", LATER(1_000), digest, "", {}, undefined, undefined, { kind: "lease", deviceId: "unpaired" });
      expect(leaseRes.ok).toBe(false);
      expect(approvalOf(store.getScope("release-1.2.3")).approved).toBe(false);

      // 5. Negative: CLI `toolroll release approve` (with journal + real password + exact card digest) is refused
      const card = releaseApprovalCard(store, "release-1.2.3");
      if (!card.ok) throw new Error(card.why);
      const jFile = journalFile(dir, "release-1.2.3");
      mkdirSync(join(dir, "releases"), { recursive: true });
      writeFileSync(jFile, JSON.stringify({
        version: 1, id: "j", github: "owner/toolroll-app", checkout: repo, branch: "release-1.2.3",
        candidate: { sha: head, tree: "t" }, packageName: "toolroll-app", packageVersion: "1.2.3",
        tag: "v1.2.3", pr: 42, step: "approval", task: { id: "release-1.2.3", scopeDigest: digest }, approval: null, intents: {},
      }));
      const cliOut: string[] = [];
      const cliCode = await runOperate(
        "release",
        ["approve", "release-1.2.3", "--repo", repo, "--as", "alex", "--token", password, "--digest", card.card.digest, "--json"],
        line => cliOut.push(line),
        { databaseFile: dbPath, now: NOW },
      );
      expect(cliCode).not.toBe(0);
      expect(cliOut.join("\n")).toContain(RELEASE_PASSKEY_REQUIRED);
      expect(approvalOf(store.getScope("release-1.2.3")).approved).toBe(false);

      // 6. Positive: live exact-action passkey succeeds!
      const liveProof = passkey.issueExactApproveProof("release-1.2.3", digest, LATER(2_000));
      const ok = approve(store, "release-1.2.3", "alex", LATER(2_000), digest, "", {}, undefined, undefined, liveProof);
      expect(ok.ok).toBe(true);
      expect(approvalOf(store.getScope("release-1.2.3")).approved).toBe(true);
    } finally {
      store.close();
    }
  });

  test("console release sheet accepts live passkey tap and refuses password-only / session-only approval", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-release-sheet-pk-")));
    dirs.push(dir);
    const { repo, head } = initRepo(dir);
    const store = openStore(join(dir, "orders.db"));
    const password = "owner-password-1";
    store.bootstrapApproverIfNone("alex", hashPassword(password), NOW);
    setOwnerMode(store, "fast", "alex", NOW);
    const passkey = enrollPasskey(store, "alex");
    const { digest: scopeDigest } = makeReleaseTask(store, repo, head, "release-1.2.3");

    const server: Server = createDecisionServer({
      store,
      evidenceRoot: join(dir, "evidence"),
      repos: [repo],
      terminalHost: null,
      configDir: dir,
      allowedHosts: ["127.0.0.1:4180"],
      clock: () => NOW,
    } as Parameters<typeof createDecisionServer>[0]);
    try {
      const login = await serverRequest(server, "/login", { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, {
        method: "POST",
        body: new URLSearchParams({ name: "alex", token: password }).toString(),
      });
      const cookie = login.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
      const readSheet = async () => {
        const page = (await serverRequest(server, "/t/release-1.2.3/release", { cookie })).body;
        const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(page)?.[1] ?? "";
        const nonce = /"nonce":"([^"]+)"/.exec(page)?.[1] ?? /name="nonce" value="([^"]+)"/.exec(page)?.[1] ?? "";
        const digest = /"digest":"([^"]+)"/.exec(page)?.[1] ?? /name="digest" value="([^"]+)"/.exec(page)?.[1] ?? "";
        return { csrf, nonce, digest };
      };

      // Password-only on console release sheet is refused (403)
      const first = await readSheet();
      const pwAttempt = await serverRequest(server, "/t/release-1.2.3/approve", { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, {
        method: "POST",
        body: new URLSearchParams({ csrf: first.csrf, sheet: "release", nonce: first.nonce, digest: first.digest, token: password }).toString(),
      });
      expect(pwAttempt.status).toBe(403);
      expect(pwAttempt.body).toContain(RELEASE_PASSKEY_REQUIRED);
      expect(approvalOf(store.getScope("release-1.2.3")).approved).toBe(false);

      // A client-named passkey window (lease) is never accepted from a form: it reads as no passkey at all.
      const leased = await readSheet();
      const leaseAttempt = await serverRequest(server, "/t/release-1.2.3/approve", { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, {
        method: "POST",
        body: new URLSearchParams({ csrf: leased.csrf, sheet: "release", nonce: leased.nonce, digest: leased.digest, token: "", passkey: JSON.stringify({ kind: "lease", deviceId: DEVICE_ID }) }).toString(),
      });
      expect(leaseAttempt.status).not.toBe(303);
      expect(approvalOf(store.getScope("release-1.2.3")).approved).toBe(false);

      // Live exact-action passkey on console release sheet succeeds (303)!
      // A tap that names only the scope, not the plan and terms shown with it, is refused.
      const loose = await readSheet();
      const looseAttempt = await serverRequest(server, "/t/release-1.2.3/approve", { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, {
        method: "POST",
        body: new URLSearchParams({ csrf: loose.csrf, sheet: "release", nonce: loose.nonce, digest: loose.digest, token: "", passkey: JSON.stringify(passkey.issueExactApproveProof("release-1.2.3", scopeDigest, NOW)) }).toString(),
      });
      expect(looseAttempt.status).toBe(403);
      expect(approvalOf(store.getScope("release-1.2.3")).approved).toBe(false);

      const second = await readSheet();
      const proof = passkey.issueExactApproveProof("release-1.2.3", planApprovalFor(store, join(dir, "evidence"), "release-1.2.3", NOW)!.digest, NOW);
      const pkAttempt = await serverRequest(server, "/t/release-1.2.3/approve", { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, {
        method: "POST",
        body: new URLSearchParams({ csrf: second.csrf, sheet: "release", nonce: second.nonce, digest: second.digest, token: "", passkey: JSON.stringify(proof) }).toString(),
      });
      expect(pkAttempt.status).toBe(303);
      expect(approvalOf(store.getScope("release-1.2.3")).approved).toBe(true);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      store.close();
    }
  });
});

describe("Start release from console and lead chat (B4)", () => {
  test("console POST /release/start and lead chat release_start proposal both invoke the shared release-start action", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-release-start-")));
    dirs.push(dir);
    const { repo } = initRepo(dir);
    const store = openStore(join(dir, "orders.db"));
    const password = "owner-password-1";
    store.bootstrapApproverIfNone("alex", hashPassword(password), NOW);
    store.upsertProject(repo, "toolroll-app", NOW);
    setOwnerMode(store, "fast", "alex", NOW);

    const launched: ReleaseStartPlan[] = [];
    const server: Server = createDecisionServer({
      store,
      evidenceRoot: join(dir, "evidence"),
      repos: [repo],
      terminalHost: null,
      configDir: dir,
      allowedHosts: ["127.0.0.1:4180"],
      clock: () => NOW,
      releaseStart: { start: plan => launched.push(plan), stateDir: dir },
    } as Parameters<typeof createDecisionServer>[0]);
    try {
      const login = await serverRequest(server, "/login", { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, {
        method: "POST",
        body: new URLSearchParams({ name: "alex", token: password }).toString(),
      });
      const cookie = login.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
      const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec((await serverRequest(server, "/settings/general", { cookie })).body)?.[1] ?? "";

      // Console POST /release/start
      const res = await serverRequest(server, "/release/start", { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, {
        method: "POST",
        body: new URLSearchParams({ csrf, repo, version: "1.2.3" }).toString(),
      });
      expect(res.status).toBe(303);
      expect(launched).toHaveLength(1);
      expect(launched[0]!.args).toEqual(["release", "1.2.3", "--repo", repo]);

      // Invalid version rejected (400)
      const bad = await serverRequest(server, "/release/start", { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, {
        method: "POST",
        body: new URLSearchParams({ csrf, repo, version: "--evil" }).toString(),
      });
      expect(bad.status).toBe(400);
      expect(launched).toHaveLength(1);

      // Lead chat proposal: prepareSharedAction + executeSharedAction("release_start")
      const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo]);
      if (!verified.ok) throw new Error("standing failed");
      const prepared = prepareSharedAction(store, verified.who, "release_start", { repo, version: "1.2.4" }, undefined, NOW);
      expect(prepared.title).toContain("Start release 1.2.4");
      expect(prepared.terms.join("\n")).toContain("live passkey tap");

      const session = store.mintLeadSession({
        approver: verified.who.name,
        approverGeneration: verified.who.generation,
        credentialKey: "release-start-fixture",
        ceilingMicrousd: 10_000_000,
        ceilingDigest: verified.who.ceilingDigest,
        termsDigest: "fixture",
      }, NOW);
      const thread = store.openLeadThread(verified.who.name, verified.who.ceilingDigest, NOW).thread.id;
      const turn = store.openLeadTurn({
        approver: verified.who.name,
        session,
        thread,
        credentialKey: "release-start-fixture",
        reservedMicrousd: 0,
        dailyTurns: 100,
        weeklyCeilingMicrousd: 10_000_000,
        deadlineMs: 60_000,
      }, NOW);
      if (!turn.ok) throw new Error(turn.reason);
      const startedTurn = store.startLeadTurn(turn.id, NOW);
      if (!startedTurn.ok) throw new Error("failed to start lead turn");
      const proposalId = store.draftLeadProposal({
        thread,
        turn: turn.id,
        kind: "action",
        payload: { ...prepared },
        ceilingDigest: verified.who.ceilingDigest,
      }, NOW);
      if (proposalId === null) throw new Error("failed to draft proposal");
      store.finalizeLeadTurn(turn.id, startedTurn.generation, {
        state: "answered",
        settledMicrousd: 0,
        tokensIn: 0,
        tokensOut: 0,
        message: { text: "Start release 1.2.4", activity: "" },
      }, NOW);
      store.handle.prepare("UPDATE lead_proposal SET state = 'confirming' WHERE id = ?").run(proposalId);

      const executed = executeSharedAction(store, verified.who, proposalId, prepared, NOW, {
        via: "web",
        person: true,
        confirm: true,
        releaseStart: { start: plan => launched.push(plan), stateDir: dir },
      });
      expect(executed).toMatchObject({ ok: true });
      expect(launched).toHaveLength(2);
      expect(launched[1]!.args).toEqual(["release", "1.2.4", "--repo", repo]);

      const ledgerRows = store.handle.prepare("SELECT outcome FROM action_ledger WHERE action = ? ORDER BY id ASC").all(RELEASE_START_ACTION);
      expect(ledgerRows.map(r => r["outcome"])).toEqual(["1.2.3", "1.2.4"]);

      // Finding 1: Start release NEVER seals any release scope, opens release authority, or turns on auto-green!
      expect(releaseApprovalSetting(store, repo).auto).toBe(false);
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM release_authority").get()).toEqual({ n: 0 });
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM task_scope WHERE approved_at IS NOT NULL").get()).toEqual({ n: 0 });
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      store.close();
    }
  });
});

describe("Finding 1 & Finding 8: shared release boundary, auto-green exception, and real console WebAuthn + iPhone push + Start release UI", () => {
  test("Finding 1: shared boundary refuses direct chat/unwitnessed seal and openReleaseAuthority; auto-green works ONLY when enabled & green", () => {
    // 1. Direct primitive bypass attempts are refused on a release scope when auto-green is off.
    const fOff = releaseFixture({ approve: false });
    try {
      const scope = fOff.store.getScope(fOff.taskId)!;
      expect(fOff.store.sealScopeApproval(fOff.taskId, "alex", NOW, {}, { kind: "chat", modeDigest: "m", card: "release", cardDigest: "a".repeat(64) })).toBe(false);
      expect(fOff.store.sealScopeApproval(fOff.taskId, "alex", NOW, {})).toBe(false);
      expect(openReleaseAuthority(fOff.store, { taskId: fOff.taskId, digest: scope.digest, terms: scope.releaseTerms!, by: "alex", now: NOW })).toBeNull();
      expect(authorizeAutoCheck(fOff.store, { taskId: fOff.taskId, digest: scope.digest, candidate: fOff.approved, base: fOff.base, now: NOW }).ok).toBe(false);
      expect(releaseAuthorityOfTask(fOff.store, fOff.taskId)).toBeNull();
      expect(approvalOf(fOff.store.getScope(fOff.taskId)).approved).toBe(false);
    } finally {
      fOff.close();
    }

    // 2. Auto-approve-when-green stays functional ONLY when explicitly enabled for that project and CI + release check are green.
    const fOn = releaseFixture({ approve: false });
    try {
      setReleaseApproval(fOn.store, fOn.repo, true, "alex", NOW);
      expect(authorize(fOn)).toEqual({ ok: true, already: false });
      // auto-check authorizes only the check; no release authority yet!
      expect(releaseAuthorityOfTask(fOn.store, fOn.taskId)).toBeNull();
      const run = check(fOn);
      // Turning the setting off before sealAutoGreen refuses!
      setReleaseApproval(fOn.store, fOn.repo, false, "alex", NOW);
      const refused = sealAutoGreen(fOn.store, {
        taskId: fOn.taskId,
        digest: fOn.store.getScope(fOn.taskId)!.digest,
        candidate: fOn.approved,
        run,
        receipt: "r",
        evidenceRoot: EVIDENCE(fOn),
        ci: green(fOn.approved),
        mainUpToDate: true,
        now: NOW,
      });
      expect(refused.ok).toBe(false);
      expect(releaseAuthorityOfTask(fOn.store, fOn.taskId)).toBeNull();
    } finally {
      fOn.close();
    }

    // 3. Enabled + passing check + green CI seals auto-green and opens release authority.
    const fGreen = releaseFixture({ approve: false });
    try {
      setReleaseApproval(fGreen.store, fGreen.repo, true, "alex", NOW);
      expect(authorize(fGreen)).toEqual({ ok: true, already: false });
      const run = check(fGreen);
      const sealed = sealAutoWorld(fGreen, run);
      expect(sealed).toMatchObject({ ok: true, by: "alex" });
      expect(fGreen.store.getScope(fGreen.taskId)!.approvalBasis).toBe("auto-green");
      expect(releaseAuthorityOfTask(fGreen.store, fGreen.taskId)).not.toBeNull();
    } finally {
      fGreen.close();
    }
  });

  test("Finding 8: console release sheet renders WebAuthn passkey + iPhone push + Start release (no password/passwordless promise), completes WebAuthn challenge→approve, and rejects wrong origin", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-release-webauthn-")));
    dirs.push(dir);
    const { repo, head } = initRepo(dir);
    const store = openStore(join(dir, "orders.db"));
    const password = "owner-password-1";
    store.bootstrapApproverIfNone("alex", hashPassword(password), NOW);
    setOwnerMode(store, "fast", "alex", NOW);
    const passkey = enrollPasskey(store, "alex");
    const phoneAccess = (on: boolean) => store.handle.prepare("INSERT INTO companion_access (singleton, enabled, hosted_relay, changed_by, changed_at) VALUES (1, ?, NULL, 'alex', ?) ON CONFLICT(singleton) DO UPDATE SET enabled = excluded.enabled").run(on ? 1 : 0, NOW.toISOString());
    phoneAccess(true);
    makeReleaseTask(store, repo, head, "release-1.2.3");
    // The release already asked once, as the coordinator does on entering the approval step.
    expect(noteReleaseReady(store, { taskId: "release-1.2.3", now: NOW })).toBe(true);
    const prompts = () => store.handle.prepare("SELECT id FROM notification WHERE kind = 'release-ready' AND resolved_at IS NULL").all().map(row => store.notificationById(Number(row["id"]))!);
    const asked = prompts()[0]!.id;

    const server: Server = createDecisionServer({
      store,
      evidenceRoot: join(dir, "evidence"),
      repos: [repo],
      terminalHost: null,
      configDir: dir,
      allowedHosts: ["127.0.0.1:4180"],
      clock: () => NOW,
    } as Parameters<typeof createDecisionServer>[0]);
    try {
      const login = await serverRequest(server, "/login", { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, {
        method: "POST",
        body: new URLSearchParams({ name: "alex", token: password }).toString(),
      });
      const cookie = login.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;

      // 1. Rendered console release sheet: no password input, no passwordless/remembered promise, HAS WebAuthn + iPhone push + Start release.
      const sheetRes = await serverRequest(server, "/t/release-1.2.3/release", { cookie });
      expect(sheetRes.status).toBe(200);
      expect(sheetRes.body).not.toContain('type="password"');
      expect(sheetRes.body).not.toContain("Passwordless is on");
      expect(sheetRes.body).not.toContain("Your password is remembered");
      // Off Toolroll's own domain the phone approves; this browser's passkey isn't offered where it can't work.
      expect(sheetRes.body).toContain("Approve on your iPhone");
      expect(sheetRes.body).toContain("data-release-phone-push");
      expect(sheetRes.body).not.toContain("data-release-passkey-approve");
      expect(sheetRes.body).toContain('name="sheet" value="release"');
      expect(sheetRes.body).toContain("Approve on your iPhone");
      expect(sheetRes.body).toContain('"hasPasskey":true');
      expect(sheetRes.body).toContain('"hasPhone":true');
      // Settings -> Approval -> Releases exposes Start release wired to /release/start.
      const approvalRes = await serverRequest(server, `/settings/approval?repo=${encodeURIComponent(repo)}`, { cookie });
      expect(approvalRes.status).toBe(200);
      expect(approvalRes.body).toContain("/release/start");
      expect(approvalRes.body).toContain("Start release");

      const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(sheetRes.body)?.[1] ?? "";
      const nonce = /"nonce":"([^"]+)"/.exec(sheetRes.body)?.[1] ?? "";
      const cardDigest = /"digest":"([^"]+)"/.exec(sheetRes.body)?.[1] ?? "";
      expect(csrf).not.toBe("");
      expect(nonce).not.toBe("");
      expect(cardDigest).not.toBe("");

      // 2. Push to iPhone route enqueues release-ready notification cleanly.
      const pushRes = await serverRequest(server, "/t/release-1.2.3/release/push-phone", { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, {
        method: "POST",
        body: new URLSearchParams({ csrf, digest: cardDigest }).toString(),
      });
      expect(pushRes.status).toBe(200);
      // This phone never registered for notifications, so the page says where to find the release instead of "Sent".
      expect(JSON.parse(pushRes.body)).toMatchObject({ ok: true, message: expect.stringContaining("aren't set up") });
      // The prompt is this person's own; everyone's first one stays, and the coordinator's repeat leaves both.
      const sent = prompts();
      expect(sent.map(one => one.recipient)).toEqual([null, "alex"]);
      expect(sent[0]!.id).toBe(asked);
      expect(releasePushOf(store, sent[1]!)).not.toBeNull();
      noteReleaseReady(store, { taskId: "release-1.2.3", now: NOW });
      expect(prompts().map(one => one.id)).toEqual(sent.map(one => one.id));

      // A phone that can't approve is never sent a prompt: the page offers its setup, and the route says which step is missing.
      const push = () => serverRequest(server, "/t/release-1.2.3/release/push-phone", { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, {
        method: "POST", body: new URLSearchParams({ csrf, digest: cardDigest }).toString() });
      // With notifications on, "Sent" means sent: at once, though the person is at their Mac, where other alerts wait.
      store.handle.prepare("INSERT INTO companion_push_token (device_id, token_hex, kind, activity_id, sandbox, updated_at) VALUES (?, ?, 'alert', '', 0, ?)").run(DEVICE_ID, "ab".repeat(32), NOW.toISOString());
      vi.stubEnv("TOOLROLL_APNS_DISABLED", "1");
      expect(JSON.parse((await push()).body).message).toContain("aren't set up");
      const alerts: string[] = [];
      const coordinator = new ApnsPushCoordinator({
        store, config: { keyId: "KEYID12345", teamId: "TEAMID1234", bundleId: "dev.example.app", privateKeyPem: generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString() },
        clock: () => NOW.getTime(), probe: () => ({ screenLocked: false, idleMs: 1_000 }),
        transport: async sending => { alerts.push(String(sending.headers["apns-collapse-id"])); return { status: 200, apnsId: "ok", reason: null }; },
      });
      setStoreApnsCoordinator(store, coordinator);
      expect(JSON.parse((await push()).body).message).toContain("Sent to your iPhone");
      expect(await coordinator.pass(NOW)).toMatchObject({ sent: 1, held: 1 });
      expect(alerts).toEqual([String(prompts().find(one => one.recipient === "alex")!.id)]);
      setStoreApnsCoordinator(store, null);
      vi.unstubAllEnvs();
      // Asking again replaces only this person's own prompt.
      noteReleaseReady(store, { taskId: "release-1.2.3", now: new Date(NOW.getTime() + 1_000), to: "alex" });
      const again = prompts().map(one => one.id);
      expect(again).toHaveLength(2);
      expect(again[0]).toBe(asked);
      expect(again[1]).not.toBe(sent[1]!.id);
      for (const [off, on, label, error] of [
        ["UPDATE account_passkeys SET revoked_at = '2026-01-01T00:00:00.000Z'", "UPDATE account_passkeys SET revoked_at = NULL", "Turn on iPhone approvals", "Turn on iPhone approvals in Settings"],
        ["UPDATE companion_access SET enabled = 0", "UPDATE companion_access SET enabled = 1", "Set up your iPhone", "Turn on phone access in Settings"],
        ["UPDATE companion_paired_device SET activated_at = NULL", "UPDATE companion_paired_device SET activated_at = created_at", "Set up your iPhone", "Pair your iPhone in Settings"],
      ] as const) {
        store.handle.prepare(off).run();
        const refused = await push();
        expect(refused.status).toBe(409);
        expect(JSON.parse(refused.body).error).toContain(error);
        expect(prompts().map(one => one.id)).toEqual(again);
        const page = (await serverRequest(server, "/t/release-1.2.3/release", { cookie })).body;
        expect(page).toContain(label);
        expect(page).not.toContain("data-release-phone-push");
        store.handle.prepare(on).run();
      }

      // 3. Mint exact-action WebAuthn challenge for the browser console (server-derived rpId).
      const chal1 = await serverRequest(server, "/t/release-1.2.3/release/passkey/challenge", { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, {
        method: "POST",
        body: new URLSearchParams({ csrf, digest: cardDigest }).toString(),
      });
      expect(chal1.status).toBe(200);
      const chalBody1 = JSON.parse(chal1.body) as { ok: boolean; challenge: string; rpId: string; allowCredentials: { id: string; type: string }[] };
      expect(chalBody1).toMatchObject({ ok: true, rpId: "127.0.0.1", allowCredentials: [{ id: passkey.credentialId, type: "public-key" }] });

      // Wrong origin signed in assertion -> refused (403), nothing sealed!
      const badAssertion = passkey.signChallenge(chalBody1.challenge, chalBody1.rpId, "https://evil.example");
      const badApprove = await serverRequest(server, "/t/release-1.2.3/approve", { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, {
        method: "POST",
        body: new URLSearchParams({
          csrf,
          sheet: "release",
          nonce,
          digest: cardDigest,
          passkey: JSON.stringify({ kind: "assertion", deviceId: CONSOLE_PASSKEY_DEVICE_ID, challenge: chalBody1.challenge, assertion: badAssertion }),
        }).toString(),
      });
      expect(badApprove.status).toBe(403);
      expect(approvalOf(store.getScope("release-1.2.3")).approved).toBe(false);

      // 4. Fresh sheet + valid browser WebAuthn assertion for server-derived origin + rpId -> 303, seals release & opens release authority!
      const sheet2 = (await serverRequest(server, "/t/release-1.2.3/release", { cookie })).body;
      const nonce2 = /"nonce":"([^"]+)"/.exec(sheet2)?.[1] ?? "";
      const chal2 = await serverRequest(server, "/t/release-1.2.3/release/passkey/challenge", { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, {
        method: "POST",
        body: new URLSearchParams({ csrf, digest: cardDigest }).toString(),
      });
      const chalBody2 = JSON.parse(chal2.body) as { ok: boolean; challenge: string; rpId: string };
      const goodAssertion = passkey.signChallenge(chalBody2.challenge, chalBody2.rpId, ORIGIN);
      const goodApprove = await serverRequest(server, "/t/release-1.2.3/approve", { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, {
        method: "POST",
        body: new URLSearchParams({
          csrf,
          sheet: "release",
          nonce: nonce2,
          digest: cardDigest,
          passkey: JSON.stringify({ kind: "assertion", deviceId: CONSOLE_PASSKEY_DEVICE_ID, challenge: chalBody2.challenge, assertion: goodAssertion }),
        }).toString(),
      });
      expect(goodApprove.status).toBe(303);
      expect(approvalOf(store.getScope("release-1.2.3")).approved).toBe(true);
      expect(releaseAuthorityOfTask(store, "release-1.2.3")).not.toBeNull();
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      store.close();
    }
  });

  test("paired-device release approval unlocks the deploy check's own sandbox for that exact commit and command, with distinct audit notes", () => {
    const f = releaseFixture({ approve: false, termsless: true });
    try {
      enrollPasskey(f.store, "alex");
      const made = releaseCheckPurposeFor(f.store, { repo: f.repo, version: "0.9.71", branch: "release-0.9.71", pr: 240, candidate: f.approved, main: { check: "deploy" } });
      if (!made.ok) throw new Error(made.why);
      const { digest } = propose(f.store, { taskId: f.taskId, goal: "Check 0.9.71", candidate: f.approved, releaseCheck: made.purpose, now: NOW });
      const command = f.store.liveVerifyCommand(f.repo)!;
      expect(passkeyDeployCheckOf(f.store, f.taskId, { sha: f.approved, tree: null }, command)).toBe(false);
      const approved = approve(f.store, f.taskId, "alex", NOW, digest, "", {}, undefined, undefined, { kind: "lease", deviceId: DEVICE_ID });
      expect(approved).toMatchObject({ ok: true });
      expect(personApprovalOf(f.store, f.taskId)).toMatchObject({ ok: true, by: "alex", method: "paired-device" });
      expect(deployCheckApprovalMethodOf(f.store, f.taskId, { sha: f.approved, tree: null }, command)).toBe("paired-device");
      expect(passkeyDeployCheckOf(f.store, f.taskId, { sha: f.approved, tree: null }, command)).toBe(true);
      expect(deployCheckGuardNote("paired-device")).toContain("paired iPhone (login-only passkey)");
      expect(deployCheckGuardNote("passkey")).toContain("with their passkey");
      expect(passkeyDeployCheckOf(f.store, f.taskId, { sha: "f".repeat(40), tree: null }, command)).toBe(false);

      f.store.setVerifyCommand({ repo: f.repo, command: "echo changed", timeoutMs: 60_000, approvedBy: "alex" }, LATER(1_000));
      const changed = f.store.liveVerifyCommand(f.repo)!;
      expect(passkeyDeployCheckOf(f.store, f.taskId, { sha: f.approved, tree: null }, command)).toBe(false);
      expect(passkeyDeployCheckOf(f.store, f.taskId, { sha: f.approved, tree: null }, changed)).toBe(false);

      const fullMade = releaseCheckPurposeFor(f.store, { repo: f.repo, version: "0.9.71", branch: "release-0.9.71", pr: 240, candidate: f.approved, main: { check: "full" } });
      if (!fullMade.ok) throw new Error(fullMade.why);
      f.store.createTask({ id: "release-full-check", title: "Full check 0.9.71" }, LATER(2_000));
      f.store.placeTask(f.store.refFor("built-in", "release-full-check").id, f.repo, {}, LATER(2_000));
      const fullScope = propose(f.store, { taskId: "release-full-check", goal: "Full check 0.9.71", candidate: f.approved, releaseCheck: fullMade.purpose, now: LATER(2_000) });
      expect(approve(f.store, "release-full-check", "alex", LATER(2_000), fullScope.digest, "", {}, undefined, undefined, { kind: "lease", deviceId: DEVICE_ID })).toMatchObject({ ok: true });
      expect(passkeyDeployCheckOf(f.store, "release-full-check", { sha: f.approved, tree: null }, changed)).toBe(false);
    } finally {
      f.close();
    }
  });
});
