import { stagePlanEdit } from "../../test/approval-terms.js";
import { planApprovalFor } from "../plan-approval.js";
/**
 * Approving a release from a paired iPhone (Release 0.9.144: every tap said the plan changed): the phone reads the same
 * card the web sheet shows (`release.card`), asks for a passkey challenge with that card's digest, and `release.approve`
 * goes through the sheet's one door (release-approval.ts approveReleaseCard) around the unchanged approve(). A stale card
 * is refused as `changed` with nothing sealed or consumed; the approvals window never stands in for the tap; the plain
 * approve road says how to open the release card instead of a changed-plan loop.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { EngineWire, PairingPhone, PhoneSession } from "../../test/companion-phone.js";
import { releaseFixture, type ReleaseFixture } from "../../test/release-fixture.js";
import { assertionPayload, enrollAndUnlock, simulatedPasskey, type SimulatedPasskey } from "../../test/webauthn-test-support.js";
import { recordReleaseCi, releaseApprovalCard } from "../release-approval.js";
import { approvalOf, personApprovalOf } from "../scope.js";
import type { Store } from "../store.js";
import { createCompanionActions, RELEASE_NEEDS_CARD, type CompanionActionHandlers } from "./actions.js";
import { CompanionDaemonEngine, type CompanionReadHandlers, type PairedDevicePrincipal } from "./daemon.js";
import { createCompanionReads, type CompanionReadRuntime } from "./reads.js";
import { activatePendingDevice, getPasskeyChallenge, savePendingDevice } from "./store.js";
import { derivePasskeyUserHandle } from "./webauthn.js";

const NOW = new Date("2026-10-25T12:00:00.000Z");
const DEVICE = "dev_0f1e2d3c4b5a6978";

let f: ReleaseFixture;
let phone: PairedDevicePrincipal;
let actions: CompanionActionHandlers;
let key: SimulatedPasskey;
let readCard: (params: Record<string, unknown>) => Promise<unknown>;
let reads: CompanionReadHandlers;

/** A merged earlier release on the plane's record, so the change list reads Git only (release-approval.test.ts). */
function recordMergedRelease(store: Store, repo: string, mergeCommit: string): void {
  const db = store.handle;
  const id = Number(db.prepare(`INSERT INTO release_authority (repo, generation, version, pr, branch, base, anchor_task, anchor_digest, approved_sha, approved_tree, tip_sha, tip_task,
    policy_json, policy_digest, verify_command, verify_digest, access_digest, state, expires_at, created_at) VALUES (?,1,'0.9.70',1,'b','main','t','d',?,?,?,'t','{}','p',1,'v','a','merged',?,?)`)
    .run(repo, mergeCommit, mergeCommit, mergeCommit, NOW.toISOString(), NOW.toISOString()).lastInsertRowid);
  db.prepare("INSERT INTO release_operation (id, authority, kind, task_id, candidate, epoch, state, external_ref, reserved_at, finished_at) VALUES (?,?, 'merge', 't', ?, 1, 'succeeded', ?, ?, ?)")
    .run(`op-${id}`, id, mergeCommit, mergeCommit, NOW.toISOString(), NOW.toISOString());
}

const handle = () => derivePasskeyUserHandle(f.store.workspaceIdentity().id, "alex");
const fresh = () => crypto.randomUUID();
async function codeOf(fn: () => unknown): Promise<{ code: string; message: string }> {
  try { await fn(); return { code: "ok", message: "" }; } catch (err) { return { code: String((err as { code?: unknown }).code), message: (err as Error).message }; }
}
const sheetDigest = (): string => { const built = releaseApprovalCard(f.store, f.taskId, { evidenceRoot: f.dir, now: NOW }); if (!built.ok) throw new Error(built.why); return built.card.digest; };
const challengeFor = async (cardDigest: string) => await actions.approvalChallenge(phone, { verb: "approve", task: f.taskId, cardDigest }) as { challenge: string; wording: string; freshApproved: boolean; binding: unknown };

beforeEach(async () => {
  f = releaseFixture({ termsless: true, approve: false, candidate: { "src/card.js": "export const c = 1;\n" } });
  recordMergedRelease(f.store, f.repo, f.base);
  const store = f.store;
  const runtime = {
    store, clock: () => NOW, evidenceRoot: f.dir, visible: (repo: string | null) => repo === f.repo, familyOf: (id: string) => store.taskFamilyOf(id, null, true),
    runVisible: () => true, taskRepoOf: (ref: number) => store.refById(ref)?.repo ?? null, workAccess: () => ({ principal: "operator" as const, repos: [f.repo], includeUnplaced: false, viewer: null }) as never, options: {} as never,
    liveCeiling: () => ({ repos: [f.repo], roots: [f.repo] }), managedRepos: () => [f.repo],
  } as unknown as CompanionReadRuntime;
  actions = createCompanionActions({ runtime, workspaceLabel: () => "Shop" });
  reads = createCompanionReads({ runtime, readWorkRows: async () => null, workspaceLabel: () => "Shop", toolrollVersion: "test" });
  readCard = async params => reads.releaseCard!(phone, params);
  const identity = store.workspaceIdentity();
  savePendingDevice(store.handle, { deviceId: DEVICE, accountName: "alex", deviceName: "iPhone", phoneStaticPub: Buffer.alloc(32, 1), deviceRelayPub: Buffer.alloc(32, 2),
    devicePsk: Buffer.alloc(32, 3), recoveryGeneration: identity.recoveryGeneration, accountGeneration: store.accountOf("alex")!.generation, createdAt: NOW.toISOString() });
  expect(activatePendingDevice(store, DEVICE, NOW)).toBe("activated");
  phone = { kind: "paired-device", deviceId: DEVICE, accountName: "alex", workspaceId: identity.id, recoveryGeneration: identity.recoveryGeneration, requestFromThisComputer: false };
  key = simulatedPasskey();
  await enrollAndUnlock(actions, phone, key, handle(), { unlock: false });
});
afterEach(() => f.close());

describe("release.card and release.approve", () => {
  test("a release from main (sealed as a release check, no release terms) tells the phone it is a release, so the task page opens the release card (0.9.202: Approve and build was refused)", async () => {
    expect(f.store.getScope(f.taskId)?.releaseTerms ?? null).toBeNull();
    const steps = await reads.taskSteps(phone, { task: f.taskId }) as { passkey: { release: boolean }; cards: { key: string; terms?: unknown }[] };
    expect(steps.cards.find(one => one.key === "approve")?.terms ?? null).not.toBeNull();
    expect(steps.passkey.release).toBe(true);
    // ...and the card that page then loads is the one the release sheet would approve.
    const { card } = await readCard({ task: f.taskId }) as { card: { digest: string; refusal: string | null } };
    expect(card).toMatchObject({ digest: sheetDigest(), refusal: null });
  });

  test("the phone reads the sheet's card, signs for that release, and release.approve seals it", async () => {
    const { card } = await readCard({ task: f.taskId }) as { card: { digest: string; commit: string; version: string; consequence: string[]; changes: { commits: unknown[] | null }; refusal: string | null } };
    expect(card.digest).toBe(sheetDigest());
    expect(card).toMatchObject({ commit: f.approved, refusal: null });
    expect(card.consequence.length).toBeGreaterThan(0);
    expect(card.changes.commits).not.toBeNull();

    const asked = await challengeFor(card.digest);
    expect(asked.freshApproved).toBe(false);
    expect(asked.wording).toBe(`Approve release ${card.version} (${f.approved.slice(0, 7)})`);
    // The same plan fingerprint reaches the release authority.
    expect(asked.binding).toEqual({ verb: "approve", taskId: f.taskId, sawDigest: planApprovalFor(f.store, f.dir, f.taskId, NOW)!.digest });

    const done = await actions.releaseApprove(phone, { task: f.taskId, cardDigest: card.digest, challenge: asked.challenge, assertion: assertionPayload(key, asked.challenge, handle()), idempotencyKey: fresh() });
    expect(done).toMatchObject({ ok: true, approved: true, task: f.taskId });
    // The phone reads this step as approved, so an older Work row can't keep asking for it.
    const after = await reads.taskSteps(phone, { task: f.taskId }) as { cards: { key: string; state: string; terms?: unknown }[] };
    expect(after.cards.find(one => one.key === "approve")).toMatchObject({ state: "done" });
    expect(after.cards.find(one => one.key === "approve")?.terms ?? null).toBeNull();
    expect(personApprovalOf(f.store, f.taskId)).toMatchObject({ ok: true, by: "alex", method: "passkey" });
    expect(getPasskeyChallenge(f.store.handle, asked.challenge)?.consumedAt).not.toBeNull();
  });

  test("over the paired-device wire: hello lists release.v1, and release.card → approval.challenge → release.approve seals it (review finding)", async () => {
    const engine = new CompanionDaemonEngine({ store: f.store, handlers: reads, actions, paths: () => [{ kind: "direct", url: "ws://192.168.1.20:4199/v1/direct" }] });
    try {
      const qr = engine.startPairing("alex", "alex:s", f.store.accountOf("alex")!.generation);
      if (!qr.ok) throw new Error(qr.error);
      const pairing = await PairingPhone.scan(qr.qr, EngineWire.open(engine, "pair", qr.qr.pairSessionId));
      await pairing.ready();
      await engine.confirmPairing(qr.qr.pairSessionId, "alex:s");
      const outcome = await pairing.answer(1);
      if (outcome === null || !outcome.ok) throw new Error("no pairing outcome");
      const paired = pairing.paired(outcome.result);
      await pairing.done(paired.deviceId);
      await pairing.answer(3);
      const s = await PhoneSession.connect(paired, EngineWire.open(engine, "device", paired.deviceId));
      const hello = await s.call("device.hello");
      expect(hello).toMatchObject({ ok: true });
      expect((hello as { result: { features: string[] } }).result.features).toContain("release.v1");
      // The passkey belongs to the account (enrolled in beforeEach), so it signs for this newly paired phone too.

      const read = await s.call("release.card", { task: f.taskId }) as { ok: true; result: { card: { digest: string } } };
      expect(read).toMatchObject({ ok: true });
      expect(read.result.card.digest).toBe(sheetDigest());
      const asked = await s.call("approval.challenge", { verb: "approve", task: f.taskId, cardDigest: read.result.card.digest }) as { ok: true; result: { challenge: string } };
      expect(asked).toMatchObject({ ok: true });
      const done = await s.call("release.approve", { task: f.taskId, cardDigest: read.result.card.digest, challenge: asked.result.challenge,
        assertion: assertionPayload(key, asked.result.challenge, handle()), idempotencyKey: fresh() });
      expect(done).toMatchObject({ ok: true, result: { ok: true, approved: true, task: f.taskId } });
      expect(personApprovalOf(f.store, f.taskId)).toMatchObject({ ok: true, by: "alex", method: "passkey" });
    } finally {
      engine.handleRelayDisconnected();
    }
  });

  test("a stale card digest is refused as changed: nothing sealed, the passkey not consumed", async () => {
    const apply = stagePlanEdit(f.store, f.dir, f.taskId, NOW);
    const beforeEdit = sheetDigest();
    const original = await challengeFor(beforeEdit);
    apply();
    const old = await codeOf(() => actions.releaseApprove(phone, { task: f.taskId, cardDigest: beforeEdit, challenge: original.challenge,
      assertion: assertionPayload(key, original.challenge, handle()), idempotencyKey: fresh() }));
    expect(old.code).toBe("changed");
    expect(getPasskeyChallenge(f.store.handle, original.challenge)?.consumedAt).toBeNull();
    expect(f.store.getScope(f.taskId)!.approvedDigest).toBeNull();
    const shown = sheetDigest();
    expect(await codeOf(() => challengeFor("0".repeat(64)))).toEqual({ code: "changed", message: "This release changed while you were reading it. Read it again." });

    const asked = await challengeFor(shown);
    // CI read after the person looked: the card they signed is no longer the one the Mac would approve.
    recordReleaseCi(f.store, { taskId: f.taskId, candidate: f.approved, state: "running", failed: [], runs: [{ id: 1, name: "test", status: "in_progress", conclusion: null }], now: NOW });
    expect(sheetDigest()).not.toBe(shown);
    const stale = await codeOf(() => actions.releaseApprove(phone, { task: f.taskId, cardDigest: shown, challenge: asked.challenge, assertion: assertionPayload(key, asked.challenge, handle()), idempotencyKey: fresh() }));
    expect(stale.code).toBe("changed");
    expect(stale.message).toBe("This release changed while you were reading it. Read it again.");
    expect(approvalOf(f.store.getScope(f.taskId)!).approved).toBe(false);
    expect(getPasskeyChallenge(f.store.handle, asked.challenge)?.consumedAt).toBeNull();
  });

  test("a tap for card A can't approve card B after CI changed it (review finding: the passkey is bound to the card shown)", async () => {
    const cardA = sheetDigest();
    const scopeBefore = f.store.getScope(f.taskId)!.digest;
    const askedA = await challengeFor(cardA);
    recordReleaseCi(f.store, { taskId: f.taskId, candidate: f.approved, state: "running", failed: [], runs: [{ id: 1, name: "test", status: "in_progress", conclusion: null }], now: NOW });
    const cardB = sheetDigest();
    expect(cardB).not.toBe(cardA);
    expect(f.store.getScope(f.taskId)!.digest).toBe(scopeBefore);

    const swapped = await codeOf(() => actions.releaseApprove(phone, { task: f.taskId, cardDigest: cardB, challenge: askedA.challenge, assertion: assertionPayload(key, askedA.challenge, handle()), idempotencyKey: fresh() }));
    expect(swapped).toEqual({ code: "changed", message: "This release changed while you were reading it. Read it again." });
    expect(approvalOf(f.store.getScope(f.taskId)!).approved).toBe(false);
    expect(getPasskeyChallenge(f.store.handle, askedA.challenge)?.consumedAt).toBeNull();

    const askedB = await challengeFor(cardB);
    const done = await actions.releaseApprove(phone, { task: f.taskId, cardDigest: cardB, challenge: askedB.challenge, assertion: assertionPayload(key, askedB.challenge, handle()), idempotencyKey: fresh() });
    expect(done).toMatchObject({ ok: true, approved: true, task: f.taskId });
  });

  test("a paired approver confirms the exact release card without a second passkey", async () => {
    const unlock = await actions.approvalChallenge(phone, { verb: "unlock" }) as { challenge: string };
    await actions.passkeyUnlock(phone, { challenge: unlock.challenge, assertion: assertionPayload(key, unlock.challenge, handle()) });
    expect((await challengeFor(sheetDigest())).freshApproved).toBe(false);
    expect(approvalOf(f.store.getScope(f.taskId)!).approved).toBe(false);
    const request = { task: f.taskId, cardDigest: sheetDigest(), useFreshSession: true, idempotencyKey: fresh() };
    expect(await actions.releaseApprove(phone, request)).toMatchObject({ approved: true, task: f.taskId });
    expect(approvalOf(f.store.getScope(f.taskId)!).approved).toBe(true);
  });

  test("the plain approve road says how to approve a release on the phone, never that the plan changed and never to use the Mac", async () => {
    const digest = f.store.getScope(f.taskId)!.digest;
    expect(await codeOf(() => actions.approvalChallenge(phone, { verb: "approve", task: f.taskId, digest }))).toEqual({ code: "refused", message: RELEASE_NEEDS_CARD });
    expect(await codeOf(() => actions.taskApprove(phone, { task: f.taskId, digest, challenge: "c", assertion: assertionPayload(key, "c", handle()), idempotencyKey: fresh() })))
      .toEqual({ code: "refused", message: RELEASE_NEEDS_CARD });
    expect(RELEASE_NEEDS_CARD).not.toMatch(/changed/i);
    expect(RELEASE_NEEDS_CARD).not.toMatch(/on your Mac/i);
    expect(approvalOf(f.store.getScope(f.taskId)!).approved).toBe(false);
  });

  test("release.card answers not_found for a task that isn't a release", async () => {
    f.store.createTask({ id: "t-plain", title: "Plain" }, NOW);
    f.store.placeTask(f.store.refFor("built-in", "t-plain").id, f.repo, {}, NOW);
    expect((await codeOf(() => readCard({ task: "t-plain" }))).code).toBe("not_found");
  });
});
