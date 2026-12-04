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
import { afterEach, describe, expect, test } from "vitest";
import { serverRequest } from "../test/server-request.js";
import { createDecisionServer } from "./serve.js";
import { openStore, type Store } from "./store.js";
import { approve, approvalOf, freshFacts, hashPassword, propose, RELEASE_PASSKEY_REQUIRED } from "./scope.js";
import { releaseTermsFor } from "./release-carry.js";
import { recordReleaseCi, releaseApprovalCard } from "./release-approval.js";
import { journalFile } from "./release.js";
import { setOwnerMode } from "./owner-mode.js";
import { canonicalJson, derivePasskeyUserHandle, PASSKEY_ORIGIN, PASSKEY_RP_ID } from "./companion/webauthn.js";
import { insertAccountPasskey, savePasskeyChallenge, savePendingDevice, activatePendingDevice } from "./companion/store.js";
import { type PasskeyAssertionProof } from "./companion/passkey-gate.js";
import { executeSharedAction, prepareSharedAction } from "./chat-actions.js";
import { verifyApproverStanding } from "./principal.js";
import { RELEASE_START_ACTION, type ReleaseStartPlan } from "./release-start.js";
import { runOperate } from "./operate.js";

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
  test("refuses session-only (even in fast mode), password-now, passkey-fresh lease, chat, and CLI approval; allows live exact-action passkey", async () => {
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

      // 4. Negative: passkey window lease (passkey-fresh) is refused
      // A lease proof with no open window is refused. (A valid window authenticates as "passkey-fresh", which the
      // release rule in scope.ts refuses; opening a real window needs the companion challenge flow, covered in
      // companion/gate2-passkey.test.ts.)
      const leaseRes = approve(store, "release-1.2.3", "alex", LATER(1_000), digest, "", {}, undefined, undefined, { kind: "lease", deviceId: DEVICE_ID });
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
      const second = await readSheet();
      const proof = passkey.issueExactApproveProof("release-1.2.3", scopeDigest, NOW);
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
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      store.close();
    }
  });
});
