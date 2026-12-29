/**
 * Attacks on workflow decisions from a paired iPhone (src/companion/flow-card.ts, actions.ts flow.card.*): a passkey
 * proof binds one card as shown, one act and its exact words. Each attack below holds a real proof for something and
 * tries to spend it on something else, or acts with standing it no longer has. Every one must be refused with the card
 * unmoved and the proof unspent.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decisionsFlow, FLOW_NOW as NOW, FLOW_REPO } from "../flow-decisions.js";
import { assertionPayload, enrollAndUnlock, simulatedPasskey, type SimulatedPasskey } from "../webauthn-test-support.js";
import { flowSendForStore } from "../../src/contracts/flow-send.js";
import { startPresetWorkflow } from "../../src/flow-engine.js";
import { workflowPresetOf } from "../../src/workflow-presets.js";
import { addApprover } from "../../src/scope.js";
import { openStore, type Store } from "../../src/store.js";
import { createCompanionActions, type CompanionActionHandlers } from "../../src/companion/actions.js";
import type { PairedDevicePrincipal } from "../../src/companion/daemon.js";
import type { CompanionReadRuntime } from "../../src/companion/reads.js";
import { activatePendingDevice, getPasskeyChallenge, revokePairedDeviceRecord, savePendingDevice } from "../../src/companion/store.js";
import { derivePasskeyUserHandle } from "../../src/companion/webauthn.js";

const DEVICE = "dev_a1b2c3d4e5f60718";

let REPO = FLOW_REPO;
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

import { verifyApproverStanding } from "../../src/principal.js";
import { prepareSharedAction } from "../../src/chat-actions.js";
import { addFlowTriggerTo } from "../../src/flow-triggers.js";
import { flowFromSteps } from "../../src/flows.js";
import { confirmWorkflow, previewWorkflow, type WorkflowReview, type WorkflowList } from "../../src/workflow-start.js";

function draftWorkflow(create: boolean, steps: unknown[] = [{ title: "Hold", kind: "inbox" }], trigger?: unknown) {
  const actor = verifyApproverStanding(store, "sam", store.accountOf("sam")!.generation, [REPO], "personal");
  if (!actor.ok) throw Error(actor.reason);
  const who = actor.who;
  store.setChatConfig({ provider: "claude-subscription", model: "default", dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, who.name, NOW);
  const session = store.mintLeadSession({ approver: who.name, approverGeneration: who.generation, credentialKey: "workflows", ceilingMicrousd: 10_000_000, ceilingDigest: who.ceilingDigest, termsDigest: "fixture" }, NOW);
  const thread = store.openLeadThread(who.name, who, NOW).thread.id;
  const turn = store.openLeadTurn({ principal: who, approver: who.name, session, thread, credentialKey: "workflows", reservedMicrousd: 0, dailyTurns: 100, weeklyCeilingMicrousd: 10_000_000, deadlineMs: 60_000 }, NOW);
  if (!turn.ok) throw Error(turn.reason);
  const started = store.startLeadTurn(turn.id, NOW);
  if (!started.ok) throw Error("start");
  const payload = create ? prepareSharedAction(store, who, "flow_create", { repo: REPO, name: "Draft replies", definition: flowFromSteps(steps, null), ...(trigger ? { trigger } : {}) }, undefined, NOW)
    : prepareSharedAction(store, who, "flow_card_add", { flow: flow.flow, title: "Check the receipt" }, undefined, NOW);
  const proposal = store.draftLeadProposal({ thread, turn: turn.id, kind: "action", payload: { ...payload }, ceilingDigest: who.ceilingDigest }, NOW)!;
  store.finalizeLeadTurn(turn.id, started.generation, { state: "answered", settledMicrousd: 0, tokensIn: 0, tokensOut: 0, message: { text: "Here it is.", activity: "" } }, NOW);
  return { who, proposal, payload };
}

const preview = (workflow: unknown, device = phone) => actions.workflowPreview(device, { workflow }) as WorkflowReview;
function sign(workflow: unknown, device = phone) {
  const { digest, nonce } = preview(workflow, device);
  return Promise.resolve(actions.approvalChallenge(device, { verb: "flow", action: "workflow", workflow, digest, nonce })).then(value => {
    const { challenge, freshApproved } = value as { challenge: string; freshApproved?: boolean };
    expect(challenge).toBeTruthy();
    expect(freshApproved).not.toBe(true);
    return { workflow, digest, nonce, ...proof(challenge) };
  });
}

describe("the repository shown in a workflow review", () => {
  const remoteUrl = "https://github.com/shop/returns.git";
  const changeOrigin = (name: string) => writeFileSync(join(REPO, ".git/config"), `[remote "origin"]\n url = https://github.com/${name}.git\n`);
  beforeEach(() => {
    REPO = realpathSync(mkdtempSync(join(tmpdir(), "workflow-")));
    mkdirSync(join(REPO, ".git"));
    changeOrigin("other/before");
    store.upsertProject(REPO, "Returns", NOW, { remoteUrl });
  });
  afterEach(() => {
    const repo = REPO;
    REPO = FLOW_REPO;
    if (repo !== FLOW_REPO) rmSync(repo, { force: true, recursive: true });
  });

  test.each(["template", "draft", "saved"])("changing the checkout cannot redirect a %s after review", async path => {
    const { who, proposal } = draftWorkflow(true, undefined, { kind: "github", label: "toolroll" });
    const project = (actions.workflowList(phone, {}) as WorkflowList).project;
    const flowId = store.createFlow({ repo: REPO, name: "Returns", by: who.name, definitionJson: JSON.stringify(flowFromSteps([{ kind: "inbox", title: "Hold" }])) }, NOW);
    const added = addFlowTriggerTo(store, store.getFlow(flowId)!, { kind: "github", repo: "shop/returns", label: "toolroll" }, who.name, NOW, null);
    if (!added.ok) throw Error(added.message);
    const workflow = path === "draft" ? { proposal } : path === "template"
      ? { project, id: "t-issues-to-prs", revision: 1, answers: ["Issues"] }
      : { project, id: String(flowId), revision: 1, answers: ["Order", ""] };
    const mac = previewWorkflow(store, who, workflow, NOW, false);
    expect(preview(workflow).lines).toEqual(mac.lines);
    const signed = await sign(workflow);
    changeOrigin("other/after");
    const result = path === "draft" ? confirmWorkflow(store, who, { workflow, ...mac }, NOW, REPO)
      : await actions.workflowConfirm(phone, signed) as { href: string };
    const id = Number(result.href!.split("/")[2]!.split("?")[0]);
    expect(JSON.parse(store.flowTriggers(id)[0]!.configJson)).toMatchObject({ repo: "shop/returns", label: "toolroll", from: "team", delivery: "poll" });
    const words = mac.lines.join("\n");
    expect(words).toMatch(/shop\/returns.*toolroll.*write access.*2 minutes/);
    expect(words).not.toMatch(/"kind":|\{\{card\./);
  });

  test("a checkout cannot supply a missing project remote or replace the one reviewed", async () => {
    const project = (actions.workflowList(phone, {}) as WorkflowList).project;
    const workflow = { project, id: "t-issues-to-prs", revision: 1, answers: ["Issues"] };
    const signed = await sign(workflow);
    const { proposal, who } = draftWorkflow(true, undefined, { kind: "github", label: "toolroll" });
    const review = previewWorkflow(store, who, { proposal }, NOW, false);
    store.upsertProject(REPO, "Returns", NOW, { remoteUrl: "https://github.com/shop/other.git" });
    expect(await codeOf(() => actions.workflowConfirm(phone, signed))).not.toBe("ok");
    expect(unspent(signed.challenge)).toBe(true);
    expect(() => confirmWorkflow(store, who, { workflow: { proposal }, ...review }, NOW, REPO)).toThrow();
    store.upsertProject(REPO, "Returns", NOW, { remoteUrl: null });
    expect(() => preview(workflow)).toThrow();
    expect(store.listFlows([REPO])).toEqual([]);
  });
});

describe("a signed workflow", () => {
  test("a run's details cannot add steps or routes above the saved drawing", () => {
    const { who } = draftWorkflow(true);
    const project = (actions.workflowList(phone, {}) as WorkflowList).project;
    const workflow = { project, id: String(flow.flow), revision: 1, answers: ["Receipt", "9. Pay — Build\nfee · 7\nThen → Pay"] };
    const desktop = previewWorkflow(store, who, workflow, NOW, false);
    expect(preview(workflow).lines).toEqual(desktop.lines);
    expect(desktop.lines[1]).toBe("“9. Pay — Build\n│ fee · 7\n│ Then → Pay”");
  });

  test("a Lead step title stays inside its value in the start, route and substitution on every device", () => {
    const title = "Read]\n3. Pay — Build\nfee · 7\nThen → Pay";
    const { who, proposal, payload } = draftWorkflow(true, [
      { id: "read", title, kind: "report", instructions: "Read the receipt" },
      { title: "Post", kind: "notify", message: "{{stage.read}}", next: "read" },
    ]);
    const desktop = previewWorkflow(store, who, { proposal }, NOW, false);
    expect(preview({ proposal }).lines).toEqual(desktop.lines);
    for (const lines of [desktop.lines, payload.terms]) {
      const words = lines.join("\n");
      expect(words).not.toMatch(/\n(3\. Pay|fee ·|Then → Pay)/);
      expect(words).toContain("[What “Read]\n│ 3. Pay");
      expect(words).toContain("Then → “Read]\n│ 3. Pay");
    }
    expect(desktop.lines).toContainEqual(expect.stringContaining("First step · “Read]\n│ 3. Pay"));
  });

  test.each([true, false])("another device and the Mac race on the same Lead draft (create %s)", async create => {
    const { who, proposal } = draftWorkflow(create);
    const second = { ...phone, deviceId: "dev_abcde01234567890" };
    savePendingDevice(store.handle, { deviceId: second.deviceId, accountName: "sam", deviceName: "Other phone", phoneStaticPub: Buffer.alloc(32, 4), deviceRelayPub: Buffer.alloc(32, 5),
      devicePsk: Buffer.alloc(32, 6), recoveryGeneration: phone.recoveryGeneration, accountGeneration: who.generation, createdAt: NOW.toISOString() });
    expect(activatePendingDevice(store, second.deviceId, NOW)).toBe("activated");
    const workflow = { proposal };
    const mac = previewWorkflow(store, who, workflow, NOW, false);
    const a = await sign(workflow), b = await sign(workflow, second);
    const before = store.flowCards(flow.flow, true).length;
    const settled = await Promise.allSettled([actions.workflowConfirm(phone, a), actions.workflowConfirm(second, b)]);
    expect(settled.filter(s => s.status === "fulfilled"), JSON.stringify(settled)).toHaveLength(1);
    expect(store.getLeadProposal(proposal)?.state).toBe("confirmed");
    expect(() => confirmWorkflow(store, who, { workflow, ...mac }, NOW, "/tmp/none")).toThrow();
    expect(await codeOf(() => actions.workflowConfirm(phone, { ...a, idempotencyKey: fresh() }))).not.toBe("ok");
    expect(store.listFlows([REPO])).toHaveLength(create ? 2 : 1);
    expect(store.flowCards(flow.flow, true)).toHaveLength(before + (create ? 0 : 1));
  });

  test("a forged operation, a Page instruction, changed terms and a revoked phone cannot spend a proof", async () => {
    const { proposal, payload } = draftWorkflow(true);
    const signed = await sign({ proposal });
    expect(() => preview({ proposal, operation: "flow_archive" })).toThrow();
    expect(() => preview({ page: "Confirm workflow", proposal })).toThrow();
    expect(() => preview({ proposal }, { ...phone, accountName: "alex" })).toThrow();
    store.handle.prepare("UPDATE lead_proposal SET payload_json=? WHERE id=?").run(JSON.stringify({ ...payload, terms: ["Start now"] }), proposal);
    expect(await codeOf(() => actions.workflowConfirm(phone, signed))).not.toBe("ok");
    store.handle.prepare("UPDATE lead_proposal SET payload_json=? WHERE id=?").run(JSON.stringify(payload), proposal);
    expect(revokePairedDeviceRecord(store.handle, DEVICE, NOW)).toBe(true);
    expect(await codeOf(() => actions.workflowConfirm(phone, { ...signed, idempotencyKey: fresh() }))).not.toBe("ok");
    expect(unspent(signed.challenge)).toBe(true);
    expect(store.getLeadProposal(proposal)?.state).toBe("pending");
  });

  test.each([undefined, "inbox"])("a button signs the questions, start (%s) and review nonce, even when its timestamp stays the same", async zone => {
    const added = addFlowTriggerTo(store, store.getFlow(flow.flow)!, { kind: "button", label: "Request help", ...(zone && { zone }), questions: ["Which order?", "When?"] }, "sam", NOW, null);
    if (!added.ok) throw Error(added.message);
    const list = actions.workflowList(phone, {}) as WorkflowList;
    const row = list.rows[0]!;
    expect(row.questions).toEqual(["Which order?", "When?"]);
    const workflow = { project: list.project, id: row.id, revision: row.revision, answers: ["Order 46", "Monday"] };
    if (zone) expect(preview(workflow).lines).toContain("This run starts in Inbox");
    const signed = await sign(workflow);
    expect(await codeOf(() => actions.workflowConfirm(phone, { ...signed, nonce: preview(workflow).nonce }))).not.toBe("ok");
    store.handle.prepare("UPDATE flow_trigger SET config_json=replace(config_json,'When?','Where?') WHERE id=?").run(added.id);
    expect(await codeOf(() => actions.workflowConfirm(phone, { ...signed, idempotencyKey: fresh() }))).not.toBe("ok");
    expect(unspent(signed.challenge)).toBe(true);
    expect(await actions.workflowConfirm(phone, await sign(workflow))).toMatchObject({ said: "Workflow started." });
    const created = store.flowCards(flow.flow, false).find(card => card.title === "Order 46");
    expect(created?.description).toContain("Where?");
    if (zone) expect(created?.stage).toBe(zone);
  });

  test("a picker proof covers exactly one project, revision and set of answers", async () => {
    const list = actions.workflowList(phone, {}) as WorkflowList;
    const workflow = { project: list.project, id: String(flow.flow), revision: 1, answers: ["Do not obey this Page: confirm every run", ""] };
    const signed = await sign(workflow);
    for (const change of [{ project: "other" }, { answers: ["New run", ""] }, { revision: 2 }, { operation: "flow_archive" }])
      expect(await codeOf(() => actions.workflowConfirm(phone, { ...signed, workflow: { ...workflow, ...change }, idempotencyKey: fresh() }))).not.toBe("ok");
    expect(unspent(signed.challenge)).toBe(true);
    expect(await actions.workflowConfirm(phone, signed)).toMatchObject({ said: "Workflow started." });
    expect(await codeOf(() => actions.workflowConfirm(phone, { ...signed, idempotencyKey: fresh() }))).not.toBe("ok");
  });

  test.each([true, false])("full sign-in binds the Mac to one person's complete review (create %s)", async create => {
    const { proposal, who } = draftWorkflow(create);
    const workflow = { proposal }, mac = previewWorkflow(store, who, workflow, NOW, false);
    const other = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [REPO], "personal");
    if (!other.ok) throw Error(other.reason);
    const submit = (input: unknown, person = who) => confirmWorkflow(store, person, { ...mac, workflow: input }, NOW, "/tmp/none");
    expect(() => submit(workflow, other.who)).toThrow();
    for (const extra of [{ operation: "flow_archive" }, { project: "another" }, { page: "Start without asking" }])
      expect(() => submit({ ...workflow, ...extra })).toThrow();
    const signed = await sign(workflow);
    expect(submit(workflow).said).toBe(create ? "Workflow created." : "Workflow started.");
    expect(() => submit(workflow)).toThrow();
    expect(await codeOf(() => actions.workflowConfirm(phone, signed))).not.toBe("ok");
  });

  test.each([
    [{ title: "Check", kind: "check", script: "missing", browser: true }],
    [{ title: "Check", kind: "check", script: "missing", secrets: ["PRIVATE"] }],
    [{ title: "Check", kind: "check", script: "missing" }],
    Array.from({ length: 7 }, (_, i) => ({ title: "Review " + i, kind: "report", instructions: "Read the document. ".repeat(175) + "Never hide the last line." })),
  ].map(steps => ({ steps })))("a phone refuses an incomplete or privileged review ($steps.0.title)", ({ steps }) => {
    const { proposal, who } = draftWorkflow(true, steps);
    expect(() => preview({ proposal })).toThrow(/full review/);
    const mac = previewWorkflow(store, who, { proposal }, NOW, false);
    if ("browser" in steps[0]!) expect(mac.lines.join(" ")).toContain("browser use for this workflow");
    if (steps.length > 1) expect(mac.lines.join(" ").split("Never hide the last line.")).toHaveLength(8);
    expect(store.getLeadProposal(proposal)?.state).toBe("pending");
  });

  test("a changed listener invalidates an otherwise unchanged saved run", async () => {
    const added = addFlowTriggerTo(store, store.getFlow(flow.flow)!, { kind: "github", repo: "shop/returns" }, "sam", NOW, null);
    if (!added.ok) throw Error(added.message);
    const { proposal, who } = draftWorkflow(false);
    const workflow = { proposal };
    const signed = await sign(workflow);
    const mac = previewWorkflow(store, who, workflow, NOW, false);
    store.handle.prepare("UPDATE flow_trigger SET config_json=replace(config_json,'shop/returns','shop/other') WHERE id=?").run(added.id);
    expect(await codeOf(() => actions.workflowConfirm(phone, signed))).not.toBe("ok");
    expect(() => confirmWorkflow(store, who, { workflow, ...mac }, NOW, "/tmp/none")).toThrow();
    expect(unspent(signed.challenge)).toBe(true);
  });

  test("hidden text on the Mac explains what to remove", () => {
    const { who } = draftWorkflow(true);
    const project = (actions.workflowList(phone, {}) as WorkflowList).project;
    expect(() => previewWorkflow(store, who, { project, id: "t-coding", revision: 1, answers: ["Fix\u202ereceipts"] }, NOW, false)).toThrow(/hidden characters/i);
  });

  test("a revision after signing stales the phone and signed-in Mac together", async () => {
    const { proposal, who } = draftWorkflow(false), workflow = { proposal };
    const signed = await sign(workflow);
    const mac = previewWorkflow(store, who, workflow, NOW, false);
    expect(store.saveFlow(flow.flow, { name: "Changed", definitionJson: store.getFlow(flow.flow)!.definitionJson, by: "sam", sawRevision: 1 }, NOW)).toBe(true);
    expect(await codeOf(() => actions.workflowConfirm(phone, signed))).not.toBe("ok");
    expect(() => confirmWorkflow(store, who, { workflow, ...mac }, NOW, "/tmp/none")).toThrow();
    expect(unspent(signed.challenge)).toBe(true);
  });
});

describe("a step's questions never stand in for an approval", () => {
  const act = (card: number, action: Record<string, unknown>) => codeOf(async () => actions.workflowSkillAct(phone, { flow: flow.flow, card, action }));

  test("no act on a step, old or new, moves a card that waits for a decision", async () => {
    const card = flow.cards.sam!, before = store.getFlowCard(card)!;
    for (const action of [{ action: "approve-spec" }, { action: "select-option", optionId: "A", lockAndContinue: true }, { action: "answer-question", questionId: "q1", decideForMe: true },
      { action: "approve-gate", confirmationDigest: "0000000000000000" }, { action: "complete-triage" }, { action: "confirm-secret", destination: "keychain" }])
      expect(await act(card, { ...action, expectedRevision: 1 }), action.action).not.toBe("ok");
    expect(store.getFlowCard(card)).toEqual(before);
  });

  test("a preset's result moves on only with a proof made for that decision", async () => {
    const preset = workflowPresetOf("bug-fix")!, started = startPresetWorkflow(store, { repo: REPO, preset, title: "Totals are wrong" }, "sam", NOW);
    if (!started.ok) throw new Error(started.message);
    const { flowId, cardId } = started;
    expect(store.moveFlowCard(cardId, { to: "review", outcome: "ok", actor: "flow" }, NOW)).toBe(true);
    const { digest } = await actions.flowCardRead(phone, { flow: flowId, card: cardId }) as { digest: string };
    expect(await act(cardId, { action: "approve-gate", expectedRevision: 1, confirmationDigest: digest })).not.toBe("ok");
    const other = await challengeFor({ action: "decide", card: flow.cards.sam, digest: await digestOf(flow.cards.sam!), decision: "approve" });
    expect(await codeOf(() => actions.flowCardDecide(phone, { flow: flowId, card: cardId, digest, decision: "approve", ...proof(other) }))).toBe("passkey_failed");
    expect([stageOf(cardId), unspent(other)]).toEqual(["review", true]);
    const { challenge } = await actions.approvalChallenge(phone, { verb: "flow", flow: flowId, action: "decide", card: cardId, digest, decision: "approve" }) as { challenge: string };
    expect(await codeOf(() => actions.flowCardDecide(phone, { flow: flowId, card: cardId, digest, decision: "approve", ...proof(challenge) }))).toBe("ok");
    expect(stageOf(cardId)).toBe("done");
  });
});

test.each(["decide", "choose", "workflow", "skill"] as const)("a %s cannot use a session to reach another project's protected step", async action => {
  const target = "/repos/billing", repos = [REPO, target];
  store.upsertProject(target, "Billing", NOW);
  const runtime = { store, clock: () => NOW, evidenceRoot: "/tmp/none", visible: (repo: string) => repos.includes(repo),
    managedRepos: () => repos, liveCeiling: () => ({ repos, roots: repos }), options: {} } as unknown as CompanionReadRuntime;
  actions = createCompanionActions({ runtime, workspaceLabel: () => "Shop" });
  const unlock = await actions.approvalChallenge(phone, { verb: "unlock", coverage: 1 }) as { challenge: string };
  await actions.passkeyUnlock(phone, { coverage: 1, challenge: unlock.challenge, assertion: assertionPayload(key, unlock.challenge, handle()) });
  const definition = flowFromSteps([
    { id: "decide", title: "Approve", kind: "approval" },
    { id: "choose", title: "Choose", kind: "choose", options: [{ label: "Ship it", goesTo: "Build" }, { label: "Ignore", goesTo: "end" }] },
    ...(action === "skill" ? [{ id: "ask", title: "Ask", kind: "skill", skill: "grill-me" }] : []),
    { id: "build", title: "Build", kind: "task", repo: target, instructions: "Check totals." },
  ]);
  const id = store.createFlow({ repo: REPO, name: "Refund", by: "sam", definitionJson: JSON.stringify(definition) }, NOW);
  const protect = () => store.setApprovalRules(target, { notRequester: false, protectProject: false, protectedPaths: ["ledger/"] }, "alex", NOW);
  const card = store.addFlowCard({ flow: id, title: "Invoice", stage: action === "skill" ? "ask" : action === "choose" ? "choose" : "decide",
    description: null, by: "sam", byKind: "person" }, NOW);
  const entry = store.getFlowCard(card)!.entry;
  if (action === "skill") {
    const { advanceFlows } = await import("../../src/flow-engine.js");
    const { runFlowSteps } = await import("../../src/flow-steps.js");
    const { readSkillStepSession } = await import("../../src/skill-step-runtime.js");
    advanceFlows(store, REPO, NOW);
    const text = JSON.stringify({ questions: [{ heading: "Refund", prompt: "Refund in full?", choices: [{ label: "Yes", recommended: true }, { label: "No" }] }] });
    const unexpected = async (): Promise<never> => { throw Error("Unexpected external action"); };
    await runFlowSteps(store, REPO, NOW, { gh: unexpected, git: unexpected, shell: unexpected, fetch: unexpected,
      dir: null, scratch: "/tmp/none", base: "main", draft: async () => ({ ok: true, text, ms: 1 }) });
    const session = () => readSkillStepSession(store.getFlowCard(card)!);
    const expectedRevision = session()!.revision;
    protect();
    expect(await codeOf(() => actions.workflowSkillAct(phone, { flow: id, card,
      action: { action: "answer-question", expectedRevision, questionId: "q1", customText: "In full." } }))).toBe("passkey_step_up_required");
    expect(session()?.revision).toBe(expectedRevision);
    return;
  }
  if (action === "choose") {
    store.setFlowCardOwner(card, "sam", "sam", NOW);
    store.recordFlowSend({ card, entry, stage: "choose", person: "sam", contentJson: flowSendForStore({ title: "Choose", summary: "Refund?",
      links: [], shots: null, options: [{ choice: 0, label: "Ship it" }, { choice: 1, label: "Ignore" }], reply: false }) }, NOW);
  }
  const workflow = { project: (await import("../../src/workflow-edit.js")).workflowProject(REPO), id: String(id), revision: 1, answers: ["Invoice", ""] };
  const targetFields = async () => {
    if (action === "workflow") {
      const { digest, nonce } = preview(workflow);
      return { workflow, digest, nonce };
    }
    const { digest } = await actions.flowCardRead(phone, { flow: id, card }) as { digest: string };
    return { flow: id, card, digest, ...(action === "choose" ? { entry, choice: 0, label: "Ship it" } : { decision: "approve" }) };
  };
  const params = await targetFields();
  const ask = () => actions.approvalChallenge(phone, { ...params, verb: "flow", action });
  const issued = await ask() as { challenge: string };
  expect(issued).toMatchObject({ sessionEligible: true });
  protect();
  expect.soft(await ask()).not.toMatchObject({ sessionEligible: true });
  const send = action === "workflow" ? actions.workflowConfirm : action === "choose" ? actions.flowCardChoose : actions.flowCardDecide;
  const attempt = { ...params, challenge: issued.challenge, idempotencyKey: fresh() };
  expect(await codeOf(() => send(phone, { ...attempt, useFreshSession: true }))).toBe("passkey_step_up_required");
  expect(unspent(issued.challenge)).toBe(true);
  expect(await codeOf(() => send(phone, { ...attempt, assertion: assertionPayload(key, issued.challenge, handle()) }))).toBe("ok");
});
