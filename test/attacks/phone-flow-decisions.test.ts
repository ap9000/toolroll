/**
 * Attacks on workflow decisions from a paired iPhone (src/companion/flow-card.ts, actions.ts flow.card.*): a passkey
 * proof binds one card as shown, one act and its exact words. Each attack below holds a real proof for something and
 * tries to spend it on something else, or acts with standing it no longer has. Every one must be refused with the card
 * unmoved and the proof unspent.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { decisionsFlow, FLOW_NOW as NOW, FLOW_REPO as REPO } from "../flow-decisions.js";
import { assertionPayload, enrollAndUnlock, simulatedPasskey, type SimulatedPasskey } from "../webauthn-test-support.js";
import { flowSendForStore } from "../../src/contracts/flow-send.js";
import { addApprover } from "../../src/scope.js";
import { openStore, type Store } from "../../src/store.js";
import { createCompanionActions, type CompanionActionHandlers } from "../../src/companion/actions.js";
import type { PairedDevicePrincipal } from "../../src/companion/daemon.js";
import type { CompanionReadRuntime } from "../../src/companion/reads.js";
import { activatePendingDevice, getPasskeyChallenge, revokePairedDeviceRecord, savePendingDevice } from "../../src/companion/store.js";
import { derivePasskeyUserHandle } from "../../src/companion/webauthn.js";

const DEVICE = "dev_a1b2c3d4e5f60718";

let store: Store;
let flow: ReturnType<typeof decisionsFlow>;
let actions: CompanionActionHandlers;
let phone: PairedDevicePrincipal;
let key: SimulatedPasskey;

const handle = () => derivePasskeyUserHandle(store.workspaceIdentity().id, "sam");
const fresh = () => crypto.randomUUID();
async function codeOf(fn: () => unknown): Promise<string> {
  try { await fn(); return "ok"; } catch (err) { return String((err as { code?: unknown }).code); }
}
const digestOf = async (card: number) => (await actions.flowCardRead(phone, { flow: flow.flow, card }) as { digest: string }).digest;
const entryOf = async (card: number) => (await actions.flowCardRead(phone, { flow: flow.flow, card }) as { card: { choose: { entry: number } } }).card.choose.entry;
const challengeFor = async (params: Record<string, unknown>) =>
  (await actions.approvalChallenge(phone, { verb: "flow", flow: flow.flow, ...params }) as { challenge: string }).challenge;
const proof = (challenge: string) => ({ challenge, assertion: assertionPayload(key, challenge, handle()), idempotencyKey: fresh() });
const unspent = (challenge: string) => (getPasskeyChallenge(store.handle, challenge)?.consumedAt ?? null) === null;
const stageOf = (card: number) => store.getFlowCard(card)!.stage;
const stateOf = (card: number) => store.getFlowCard(card)!.state;

beforeEach(async () => {
  store = openStore(":memory:");
  const alex = addApprover(store, "alex", NOW);
  if (!alex.ok || !addApprover(store, "sam", NOW, { name: "alex", token: alex.token }).ok) throw new Error("approvers");
  store.upsertProject(REPO, "flows-home", NOW);
  flow = decisionsFlow(store);
  const pick = store.getFlowCard(flow.cards.pick!)!;
  store.recordFlowSend({ card: pick.id, entry: pick.entry, stage: "pick", person: "sam",
    contentJson: flowSendForStore({ title: "Pick a reply", summary: "Which reply goes out?", links: [], shots: null, options: [{ choice: 0, label: "Ship it" }, { choice: 1, label: "Ignore" }], reply: false }) }, NOW);
  const runtime = {
    store, clock: () => NOW, evidenceRoot: "/tmp/none", visible: (repo: string | null) => repo === REPO, familyOf: () => null,
    runVisible: () => true, taskRepoOf: () => null, workAccess: () => ({ ok: true }) as never, options: {} as never,
    liveCeiling: () => ({ repos: [REPO], roots: [REPO] }), managedRepos: () => [REPO],
  } as unknown as CompanionReadRuntime;
  actions = createCompanionActions({ runtime, workspaceLabel: () => "Shop" });
  const identity = store.workspaceIdentity();
  savePendingDevice(store.handle, { deviceId: DEVICE, accountName: "sam", deviceName: "iPhone", phoneStaticPub: Buffer.alloc(32, 1), deviceRelayPub: Buffer.alloc(32, 2),
    devicePsk: Buffer.alloc(32, 3), recoveryGeneration: identity.recoveryGeneration, accountGeneration: store.accountOf("sam")!.generation, createdAt: NOW.toISOString() });
  expect(activatePendingDevice(store, DEVICE, NOW)).toBe("activated");
  phone = { kind: "paired-device", deviceId: DEVICE, accountName: "sam", workspaceId: identity.id, recoveryGeneration: identity.recoveryGeneration, requestFromThisComputer: false };
  key = simulatedPasskey();
  // Unlocked on purpose: the approvals window must never carry a workflow decision.
  await enrollAndUnlock(actions, phone, key, handle(), { unlock: true });
});
afterEach(() => store.close());

describe("a workflow decision proof is spent only on what it was made for", () => {
  test("a proof for one card is refused on another card that also waits on this person", async () => {
    const samDigest = await digestOf(flow.cards.sam!), anyoneDigest = await digestOf(flow.cards.anyone!);
    const challenge = await challengeFor({ action: "decide", card: flow.cards.sam, digest: samDigest, decision: "approve" });
    expect(await codeOf(() => actions.flowCardDecide(phone, { flow: flow.flow, card: flow.cards.anyone, digest: anyoneDigest, decision: "approve", ...proof(challenge) }))).toBe("passkey_failed");
    expect(stageOf(flow.cards.anyone!)).toBe("anyone");
    expect(stageOf(flow.cards.sam!)).toBe("sam-decides");
    expect(unspent(challenge)).toBe(true);
  });

  test("an approve proof is refused as a send-back, and a note proof with other words is refused", async () => {
    const digest = await digestOf(flow.cards.sam!);
    const approve = await challengeFor({ action: "decide", card: flow.cards.sam, digest, decision: "approve" });
    expect(await codeOf(() => actions.flowCardDecide(phone, { flow: flow.flow, card: flow.cards.sam, digest, decision: "send-back", ...proof(approve) }))).toBe("passkey_failed");
    const noted = await challengeFor({ action: "decide", card: flow.cards.sam, digest, decision: "approve", note: "Refund $30" });
    expect(await codeOf(() => actions.flowCardDecide(phone, { flow: flow.flow, card: flow.cards.sam, digest, decision: "approve", note: "Refund $3000", ...proof(noted) }))).toBe("passkey_failed");
    expect(stageOf(flow.cards.sam!)).toBe("sam-decides");
    expect(unspent(approve)).toBe(true);
    expect(unspent(noted)).toBe(true);
  });

  test("a decide proof is refused as a choice, and a choice proof is refused for another option", async () => {
    const samDigest = await digestOf(flow.cards.sam!);
    const decide = await challengeFor({ action: "decide", card: flow.cards.sam, digest: samDigest, decision: "approve" });
    const pickDigest = await digestOf(flow.cards.pick!), entry = await entryOf(flow.cards.pick!);
    expect(await codeOf(() => actions.flowCardChoose(phone, { flow: flow.flow, card: flow.cards.pick, digest: pickDigest, entry, choice: 1, label: "Ignore", ...proof(decide) }))).toBe("passkey_failed");
    const ship = await challengeFor({ action: "choose", card: flow.cards.pick, digest: pickDigest, entry, choice: 0, label: "Ship it" });
    expect(await codeOf(() => actions.flowCardChoose(phone, { flow: flow.flow, card: flow.cards.pick, digest: pickDigest, entry, choice: 1, label: "Ignore", ...proof(ship) }))).toBe("passkey_failed");
    // Words that don't match the option at that place never reach the passkey check.
    expect(await codeOf(() => actions.flowCardChoose(phone, { flow: flow.flow, card: flow.cards.pick, digest: pickDigest, entry, choice: 1, label: "Ship it", ...proof(ship) }))).toBe("changed");
    expect(stateOf(flow.cards.pick!)).toBe("active");
    expect(unspent(decide)).toBe(true);
    expect(unspent(ship)).toBe(true);
  });

  test("a task approval's proof is refused for a workflow card", async () => {
    // Any challenge row of another kind: the verb is bound into the challenge, so no other verb's proof replays here.
    const digest = await digestOf(flow.cards.sam!);
    const unlock = (await actions.approvalChallenge(phone, { verb: "unlock" }) as { challenge: string }).challenge;
    expect(await codeOf(() => actions.flowCardDecide(phone, { flow: flow.flow, card: flow.cards.sam, digest, decision: "approve", ...proof(unlock) }))).toBe("passkey_failed");
    expect(stageOf(flow.cards.sam!)).toBe("sam-decides");
  });

  test("a card that changed after the proof was made is refused", async () => {
    const digest = await digestOf(flow.cards.sam!);
    const challenge = await challengeFor({ action: "decide", card: flow.cards.sam, digest, decision: "approve" });
    // What the card says it waits on changes (a redraft, a new handoff): the proof was for the card as it was.
    store.updateFlowCard(flow.cards.sam!, { waiting: "Waiting for sam: refund $3000 now" }, NOW);
    expect(await codeOf(() => actions.flowCardDecide(phone, { flow: flow.flow, card: flow.cards.sam, digest, decision: "approve", ...proof(challenge) }))).toBe("changed");
    expect(stageOf(flow.cards.sam!)).toBe("sam-decides");
    expect(unspent(challenge)).toBe(true);
  });

  test("a proof is refused once anything the phone showed of the card changes: an earlier step's output", async () => {
    const digest = await digestOf(flow.cards.sam!);
    const challenge = await challengeFor({ action: "decide", card: flow.cards.sam, digest, decision: "approve" });
    store.updateFlowCard(flow.cards.sam!, { outputs: { "sam-decides": "Refund $3000 to a new account" } }, NOW);
    expect(await codeOf(() => actions.flowCardDecide(phone, { flow: flow.flow, card: flow.cards.sam, digest, decision: "approve", ...proof(challenge) }))).toBe("changed");
    expect(stageOf(flow.cards.sam!)).toBe("sam-decides");
    expect(unspent(challenge)).toBe(true);
  });

  test("the approvals window never stands in for the tap", async () => {
    const digest = await digestOf(flow.cards.sam!);
    expect(await codeOf(() => actions.flowCardDecide(phone, { flow: flow.flow, card: flow.cards.sam, digest, decision: "approve", useFreshSession: true, idempotencyKey: fresh() }))).not.toBe("ok");
    expect(stageOf(flow.cards.sam!)).toBe("sam-decides");
  });
});

describe("standing is read again at the act", () => {
  test("an account turned viewer is refused, proof in hand", async () => {
    const digest = await digestOf(flow.cards.sam!);
    const challenge = await challengeFor({ action: "decide", card: flow.cards.sam, digest, decision: "approve" });
    store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = 'sam'").run();
    expect(["refused", "standing_revoked"]).toContain(await codeOf(() => actions.flowCardDecide(phone, { flow: flow.flow, card: flow.cards.sam, digest, decision: "approve", ...proof(challenge) })));
    expect(stageOf(flow.cards.sam!)).toBe("sam-decides");
    expect(unspent(challenge)).toBe(true);
  });

  test("a removed iPhone is refused, proof in hand", async () => {
    const digest = await digestOf(flow.cards.sam!);
    const challenge = await challengeFor({ action: "decide", card: flow.cards.sam, digest, decision: "approve" });
    expect(revokePairedDeviceRecord(store.handle, DEVICE, NOW)).toBe(true);
    expect(await codeOf(() => actions.flowCardDecide(phone, { flow: flow.flow, card: flow.cards.sam, digest, decision: "approve", ...proof(challenge) }))).toBe("standing_revoked");
    expect(stageOf(flow.cards.sam!)).toBe("sam-decides");
  });

  test("a subagent's question and another person's decision are never decided from the phone", async () => {
    for (const card of [flow.cards.askedSam!, flow.cards.owner!]) {
      const digest = await digestOf(card);
      expect(await codeOf(() => challengeFor({ action: "decide", card, digest, decision: "approve" }))).toBe("refused");
    }
  });
});
