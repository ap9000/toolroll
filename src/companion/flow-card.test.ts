/**
 * Workflow cards from a paired iPhone (flow-card.ts, actions.ts flow.card.*): the phone reads the card the flow page
 * shows, asks for a passkey challenge bound to that card as shown, and decides or chooses through the flow's own doors
 * (decideFlowCard, chooseFlowCard). A changed card refuses with nothing consumed; a subagent's question and allowing
 * browser use stay on the Mac; the approvals window never stands in for the tap.
 */
import { trayOf } from "../chat-v2/tray.js";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { decisionsFlow, FLOW_NOW as NOW, FLOW_REPO as REPO } from "../../test/flow-decisions.js";
import { assertionPayload, enrollAndUnlock, simulatedPasskey, type SimulatedPasskey } from "../../test/webauthn-test-support.js";
import { flowSendForStore } from "../contracts/flow-send.js";
import { addApprover } from "../scope.js";
import { openStore, type Store } from "../store.js";
import { createCompanionActions, type CompanionActionHandlers } from "./actions.js";
import type { PairedDevicePrincipal } from "./daemon.js";
import { HIDDEN_QUESTION } from "../helper-question.js";
import { flowDefinitionOf } from "../flow-engine.js";
import { flowView } from "../flow-view-data.js";
import { callWords, makeCall } from "../subagent-tools.js";
import { answerSubagentQuestion, subagentTurn } from "../subagent-work.js";
import { flowAsks } from "../server/home-asks.js";
import { notifyPeople } from "../flow-people.js";
import { openQuestionOf } from "../subagent-question.js";
import { flowCardDigest, flowTextHash, phoneFlowCard } from "./flow-card.js";
import type { CompanionReadRuntime } from "./reads.js";
import { activatePendingDevice, getPasskeyChallenge, savePendingDevice } from "./store.js";
import { derivePasskeyUserHandle } from "./webauthn.js";

const DEVICE = "dev_5a6978a1b2c3d4e5";

let store: Store;
let flow: ReturnType<typeof decisionsFlow>;
let actions: CompanionActionHandlers;
let phone: PairedDevicePrincipal;
let key: SimulatedPasskey;

const handle = () => derivePasskeyUserHandle(store.workspaceIdentity().id, "sam");
const fresh = () => crypto.randomUUID();
async function codeOf(fn: () => unknown): Promise<{ code: string; message: string }> {
  try { await fn(); return { code: "ok", message: "" }; } catch (err) { return { code: String((err as { code?: unknown }).code), message: (err as Error).message }; }
}
type Read = { flow: { id: number; name: string; project: string; href: string }; card: Record<string, unknown> & { choose: { entry: number; summary: string; options: { choice: number; label: string }[] } | null };
  ask: string; digest: string; said?: string };
const read = async (card: number, who = phone) => await actions.flowCardRead(who, { flow: flow.flow, card }) as Read;
type Challenge = { challenge: string; wording: string; freshApproved: boolean; binding: Record<string, unknown> };
const challenge = async (params: Record<string, unknown>) => await actions.approvalChallenge(phone, { verb: "flow", flow: flow.flow, ...params }) as Challenge;

beforeEach(async () => {
  store = openStore(":memory:");
  const alex = addApprover(store, "alex", NOW);
  if (!alex.ok || !addApprover(store, "sam", NOW, { name: "alex", token: alex.token }).ok) throw new Error("approvers");
  store.upsertProject(REPO, "flows-home", NOW);
  flow = decisionsFlow(store);
  // The "Person chooses" zone sent sam its options, as the flow engine keeps a visit's content (flow-send.ts keep).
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
  await enrollAndUnlock(actions, phone, key, handle(), { unlock: true });
});
afterEach(() => store.close());

describe("flow.card.read", () => {
  test("a hidden question stays private from the turn through delivery and removal", async () => {
    const current = store.getFlow(flow.flow)!, definition = flowDefinitionOf(current)!;
    const stage = definition.stages.find(one => one.id === "inbox")!;
    const mate = store.subagentByHandle(REPO, "maya")!;
    const viewer = { name: "alex", approver: true };
    const secret = "ghp_" + "fixture42".repeat(4);
    for (const field of ["question", "reason", "options"]) {
      const id = store.addFlowCard({ flow: current.id, stage: stage.id, by: "alex", byKind: "person", title: "Review refund", description: null }, NOW);
      const card = store.getFlowCard(id)!;
      const prefix = "Refund to original account? ".repeat(85);
      const outcome = await subagentTurn(store, current, definition, stage, card, mate, NOW, { turn: async () => ({
        ok: true, ms: 1, value: { action: "ask", question: "Refund to original account?", reason: "Review details", options: ["Yes"],
          [field]: field === "options" ? [prefix + "\n" + secret] : prefix + secret },
      }) });
      expect(outcome.state).toBe("waiting");
      const q = store.openSubagentQuestionOn(id, card.entry)!;
      expect(q).toMatchObject({ question: HIDDEN_QUESTION, options: [] });
      const key = `flow-card:${id}:teammate-q:${q.id}:alex`;
      expect(openQuestionOf(store, key)).toBeNull();
      const notification = store.handle.prepare("SELECT * FROM notification WHERE dedupe_key=?").get(key);
      expect(notification?.["body"]).toBe(HIDDEN_QUESTION);
      const event = store.subagentEvents(mate.id, 1)[0];
      expect(event).toMatchObject({ said: HIDDEN_QUESTION, detail: { reason: HIDDEN_QUESTION } });
      const page = () => flowView(store, current, viewer, id).cards.find(one => one.id === id);
      expect(page()).toMatchObject({ waiting: HIDDEN_QUESTION, question: null });
      const tray = () => trayOf({ store, now: NOW, project: null, deck: { cards: [], needsYouCount: 0 },
        viewer: { name: "alex", role: "approver", access: null, repos: null, includeUnscoped: true, visible: repo => repo === REPO } });
      expect(tray().items.find(item => item.id === `helper:${q.id}`)?.title).toBe(HIDDEN_QUESTION);
      const readers = () => [store.getFlowCard(id), page(), tray(), flowAsks(store, [REPO], viewer, null), read(id),
        actions.flowCardRead(phone, { flow: flow.flow, card: id, questions: true })];
      const saved = [outcome, notification, event, store.openSubagentQuestions([mate.id]),
        store.handle.prepare("SELECT * FROM subagent_question WHERE id=?").get(q.id),
        store.handle.prepare("SELECT waiting FROM flow_card WHERE id=?").get(id),
        store.handle.prepare("SELECT * FROM subagent_event WHERE card=?").all(id)];
      expect(JSON.stringify([...saved, ...await Promise.all(readers())])).not.toMatch(/ghp_|original account/);
      // Older installations kept the original turn.
      store.handle.prepare("UPDATE subagent_question SET question=? WHERE id=?").run(prefix + secret, q.id);
      expect(tray().items.find(item => item.id === `helper:${q.id}`)).toMatchObject({
        title: HIDDEN_QUESTION, options: [], route: null, saveable: false,
      });
      store.dropSubagentQuestion(q.id, NOW);
      expect(tray().items.some(item => item.id === `helper:${q.id}`)).toBe(false);
      expect(store.getFlowCard(id)?.waiting).toBeNull();
      expect(JSON.stringify(await Promise.all(readers()))).not.toMatch(/ghp_|original account/);
    }
  });
  test("decoded turns cannot put a key in a call, approval, wait or log", async () => {
    const current = store.getFlow(flow.flow)!, definition = flowDefinitionOf(current)!;
    const stage = definition.stages.find(one => one.id === "inbox")!;
    const mate = store.subagentByHandle(REPO, "maya")!;
    const secret = "ghp_" + "fixture42".repeat(4);
    const disguised = secret.slice(0, 8) + "\u200b" + secret.slice(8);
    const specJson = JSON.stringify({ name: "shop", command: "shop", args: [], secrets: [], about: "Shop" });
    store.addProjectTool({ repo: REPO, name: "shop", specJson, digest: "shop", source: "fixture", by: "alex" }, NOW);
    store.saveSubagentGrant({ subagent: mate.id, tool: "shop", listedAt: NOW.toISOString(),
      actions: ["lookup", "refund"].map(name => ({ name, about: name, input: { properties: { order: { type: "string" } } }, readOnly: name === "lookup" })),
      rules: { lookup: { use: "free" }, refund: { use: "ask" } } }, "alex", NOW);
    const sent: unknown[] = [];
    const callTool = async (_spec: unknown, _values: unknown, action: string, input: unknown) => {
      sent.push({ action, input });
      return { ok: true as const, isError: false, text: "Done" };
    };
    const card = () => store.getFlowCard(store.addFlowCard({ flow: current.id, stage: stage.id, by: "alex",
      byKind: "person", title: "Review refund", description: null }, NOW))!;
    const inputs = [
      { note: "Order ".repeat(43) + "\n" + secret },
      { items: [{ reason: "Order ".repeat(90) + "\n" + disguised }] },
      { note: "Order ".repeat(90), "-----BEGIN": "PRIVATE KEY-----" },
    ];
    const turns = [
      { action: "invalid", extra: [{ data: { label: "\n" + secret } }] },
      { action: "ask", question: "Refund?", options: [disguised] },
      ...["lookup", "refund"].flatMap(action => inputs.map(input => ({ action: "use_tool", tool: "shop." + action, input: JSON.stringify(input) }))),
    ];
    for (const value of turns) {
      const row = card();
      let first = true;
      const outcome = await subagentTurn(store, current, definition, stage, row, mate, NOW, {
        callTool, turn: async () => {
          const answer = first ? value : { action: "cant", note: "Finished" };
          first = false;
          return { ok: true, ms: 1, value: answer };
        },
      });
      expect.soft(outcome.log).toContain(HIDDEN_QUESTION);
      expect.soft(store.subagentCallsOn(row.id)).toHaveLength(0);
      expect.soft([null, HIDDEN_QUESTION]).toContain(store.getFlowCard(row.id)?.waiting);
      expect.soft(JSON.stringify([outcome, await read(row.id)])).not.toMatch(/fixture42|PRIVATE KEY/);
    }
    const row = card();
    const call = { subagent: mate.id, card: row.id, entry: row.entry, tool: "shop", action: "lookup",
      rule: "free" as const, why: "Check", state: "approved" as const };
    for (const input of inputs) {
      expect.soft(callWords("shop", "lookup", input, 160)).toBe(HIDDEN_QUESTION);
      expect.soft(() => store.addSubagentCall({ ...call, input }, NOW)).toThrow(HIDDEN_QUESTION);
    }
    const id = store.addSubagentCall({ ...call, input: { order: "42" } }, NOW);
    store.handle.prepare("UPDATE subagent_call SET input_json=? WHERE id=?").run(JSON.stringify(inputs[1]), id);
    const saved = store.subagentCall(id)!;
    expect.soft(saved).toMatchObject({ input: { hidden: HIDDEN_QUESTION }, why: HIDDEN_QUESTION });
    expect.soft(await makeCall(store, saved, REPO, { callTool }, NOW)).toMatchObject({ state: "refused" });
    const asked = store.addSubagentCall({ ...call, input: {}, rule: "ask", state: "asked" }, NOW);
    const q = store.openSubagentQuestion({ ...call, toolCall: asked, question: "Use shop?", askedOf: "sam",
      options: [{ id: "approve", label: "Approve" }] }, NOW)!;
    store.handle.prepare("UPDATE subagent_call SET input_json=? WHERE id=?").run(JSON.stringify(inputs[2]), asked);
    expect(store.subagentQuestion(q)).toMatchObject({ question: HIDDEN_QUESTION, options: [] });
    expect(answerSubagentQuestion(store, q, { choice: "approve", text: null, by: "sam", via: "web" }, NOW))
      .toEqual({ ok: false, said: HIDDEN_QUESTION });
    expect(store.subagentCall(asked)?.state).toBe("asked");
    expect(await read(row.id)).toMatchObject({ said: HIDDEN_QUESTION });
    store.claimFlowStep({ card: row.id, entry: row.entry, stage: stage.id, kind: "subagent", script: null, scriptVersion: null }, NOW);
    const result = "Try again. (Try 1 of 3 didn't work.)";
    store.handle.prepare("UPDATE flow_step_run SET log=?, result=? WHERE card=? AND entry=?")
      .run(JSON.stringify(inputs[1]), result, row.id, row.entry);
    expect(store.flowStepRun(row.id, row.entry)).toMatchObject({ log: HIDDEN_QUESTION, result });

    const clean = card(), input = { order: "42", note: "Return to original card" };
    const oversized = { order: "42", note: "a".repeat(480), extra: "charge another account" };
    const legacy = card();
    const pending = { ...call, card: legacy.id, input: oversized, action: "refund", rule: "ask" as const };
    const old = store.addSubagentCall({ ...pending, state: "asked" }, NOW);
    const question = store.openSubagentQuestion({ ...pending, toolCall: old, question: "Use shop → refund · order 42 · note a…?",
      askedOf: "alex", options: [{ id: "approve", label: "Approve" }, { id: "deny", label: "Deny" }] }, NOW)!;
    expect(store.subagentQuestion(question)?.options).toEqual([{ id: "deny", label: "Deny" }]);
    expect(answerSubagentQuestion(store, question, { choice: "approve", text: null, by: "alex", via: "web" }, NOW).ok).toBe(false);
    const queued = store.addSubagentCall({ ...pending, state: "approved" }, NOW);
    expect((await makeCall(store, store.subagentCall(queued)!, REPO, { callTool }, NOW)).state).toBe("refused");

    const long = { action: "use_tool", tool: "shop.refund", input: JSON.stringify(oversized) };
    const value = { action: "use_tool", tool: "shop.refund", input: JSON.stringify(input) };
    const prompts: string[] = [];
    await subagentTurn(store, current, definition, stage, clean, mate, NOW, {
      callTool, turn: async ({ prompt }) => {
        prompts.push(prompt);
        return { ok: true, ms: 1, value: prompts.length === 1 ? long : value };
      },
    });
    expect(store.subagentCallsOn(clean.id).map(c => c.state)).toEqual(["refused", "asked"]);
    expect(prompts[1]).toContain("shorter input");
    const approval = store.openSubagentQuestionOn(clean.id, clean.entry)!;
    expect(approval.question).toContain("shop → refund · order 42 · note Return to original card");
    expect(sent).toHaveLength(0);
    expect(answerSubagentQuestion(store, approval.id, { choice: "approve", text: null, by: "alex", via: "web" }, NOW).ok).toBe(true);
    await makeCall(store, store.subagentCall(approval.toolCall!)!, REPO, { callTool }, NOW);
    expect(sent).toEqual([{ action: "refund", input }]);
  });

  test("reads the card the flow page shows, with what it waits on from this person and a digest of it as shown", async () => {
    const sam = await read(flow.cards.sam!);
    expect(sam).toMatchObject({ flow: { id: flow.flow, name: "Refunds" }, card: { id: flow.cards.sam, title: "Refund $30", waiting: "Waiting for sam" }, ask: "decide" });
    const row = store.getFlowCard(flow.cards.sam!)!, flowRow = store.getFlow(flow.flow)!;
    const view = phoneFlowCard(store, flow.flow, flow.cards.sam!, { name: "sam" }, [REPO], null)!;
    expect(sam.digest).toBe(flowCardDigest(flowRow, row, view.card));
    // Another person's decision reads, but asks nothing of sam.
    expect((await read(flow.cards.owner!)).ask).toBe("none");
    // Earlier clients cannot distinguish an ordinary question from tool approval.
    const asked = await read(flow.cards.askedSam!);
    expect(asked.ask).toBe("elsewhere");
    expect(asked.said).toContain("Answer it on your Mac");
    const id = flow.cards.askedSam!, questionRow = store.getFlowCard(id)!;
    const change = (question: string) => {
      store.handle.prepare("UPDATE subagent_question SET question=? WHERE card=? AND entry=?").run(question, id, questionRow.entry);
      store.updateFlowCard(id, { waiting: question.slice(0, 300) }, NOW);
    };
    const shown = () => actions.flowCardRead(phone, { flow: flow.flow, card: id, questions: true }) as Read;
    const prefix = "Should we include the receipts? ".repeat(100);
    change(prefix);
    const long = shown();
    expect(long.card.choose?.summary).toBe(prefix.slice(0, 2000));
    store.updateFlowCard(id, { waiting: prefix }, NOW);
    expect((await read(id)).card.waiting).toBe(prefix.slice(0, 2000));
    change(prefix + "Changed");
    expect(shown().digest).not.toBe(long.digest);
    change(prefix + "-----BEGIN PRIVATE KEY-----");
    const inbox = flowAsks(store, [REPO], { name: "sam", approver: true }, null).find(need => need.id === `flow:${id}`);
    expect(inbox?.line).toContain("contents are hidden");
    expect(JSON.stringify(inbox)).not.toContain("include the receipts");
    const key = `teammate-q:${store.openSubagentQuestionOn(id, questionRow.entry)!.id}`;
    const dedupe = `flow-card:${id}:${key}:sam`;
    expect(notifyPeople(store, questionRow, ["sam"], null, { key, subject: prefix, body: prefix }, NOW)).toEqual(["sam"]);
    expect(store.handle.prepare("SELECT subject, body FROM notification WHERE dedupe_key=?").get(dedupe))
      .toEqual({ subject: "Question hidden", body: expect.stringContaining("contents are hidden") });
    expect(openQuestionOf(store, dedupe)).toBeNull();
    for (const safe of [shown(), await read(id)]) {
      expect(safe).toMatchObject({ ask: "elsewhere", card: { waiting: null, choose: null } });
      expect(JSON.stringify(safe)).not.toContain("include the receipts");
    }
  });

  test.each([true, false])("only the named recipient can answer a plain helper question by option or text (%s)", async option => {
    const card = flow.cards.askedSam!;
    const open = async (id: number) => await actions.flowCardRead(phone, { flow: flow.flow, card: id, questions: true }) as Read;
    expect((await open(flow.cards.askedJo!)).ask).toBe("none");
    const shown = await open(card);
    expect(shown.card.choose).toMatchObject({ summary: "Refund it?", reply: true });
    const entry = shown.card.choose!.entry;
    const params = { card, digest: shown.digest, entry, ...(option ? { choice: 1, label: "No" } : { note: "Check the receipt first." }) };
    expect((await codeOf(() => challenge({ action: "choose", card, digest: shown.digest, entry, note: "x".repeat(2001) }))).code).toBe("invalid_note");
    const signed = await challenge({ action: "choose", ...params });
    const id = store.openSubagentQuestionOn(card, entry)!.id;
    expect(await actions.flowCardChoose(phone, { ...params, flow: flow.flow, challenge: signed.challenge,
      assertion: assertionPayload(key, signed.challenge, handle()), idempotencyKey: fresh() })).toMatchObject({ ok: true });
    expect(store.subagentQuestion(id)).toMatchObject({ state: "answered", choice: option ? "no" : null });
  });

  test("a missing card, another flow's card and a project out of view answer alike", async () => {
    expect(await codeOf(() => actions.flowCardRead(phone, { flow: flow.flow, card: 99_999 }))).toMatchObject({ code: "not_found" });
    expect(await codeOf(() => actions.flowCardRead(phone, { flow: 99_999, card: flow.cards.sam }))).toMatchObject({ code: "not_found" });
    // Out of the account's projects: refused before anything about the card is read.
    expect(store.setAccountProjects("sam", ["/repos/elsewhere"], "alex", NOW).ok).toBe(true);
    expect(["not_found", "standing_revoked"]).toContain((await codeOf(() => actions.flowCardRead(phone, { flow: flow.flow, card: flow.cards.sam }))).code);
  });
});

describe("flow.card.decide", () => {
  test("a fresh tap bound to the card approves it through the flow's own door, and the proof is spent", async () => {
    const card = await read(flow.cards.sam!);
    const asked = await challenge({ action: "decide", card: flow.cards.sam, digest: card.digest, decision: "approve" });
    // Never the approvals window, even unlocked.
    expect(asked.freshApproved).toBe(false);
    expect(asked.wording).toBe("Approve “Refund $30” in Refunds");
    expect(asked.binding).toMatchObject({ verb: "flow", action: "decide", flowId: flow.flow, cardId: flow.cards.sam, sawDigest: card.digest, decision: "approve",
      noteHash: flowTextHash(null), draftHash: flowTextHash(null) });
    const done = await actions.flowCardDecide(phone, { flow: flow.flow, card: flow.cards.sam, digest: card.digest, decision: "approve",
      challenge: asked.challenge, assertion: assertionPayload(key, asked.challenge, handle()), idempotencyKey: fresh() });
    expect(done).toMatchObject({ ok: true });
    expect(store.getFlowCard(flow.cards.sam!)!.stage).not.toBe("sam-decides");
    expect(getPasskeyChallenge(store.handle, asked.challenge)?.consumedAt).not.toBeNull();
    const ledger = store.handle.prepare("SELECT action, actor, detail FROM action_ledger WHERE action IN ('flow decision', 'flow decision proved') ORDER BY id").all();
    expect(ledger.map(one => one["action"])).toEqual(["flow decision proved", "flow decision"]);
    expect(String(ledger[1]!["detail"])).toContain("via the iPhone");
  });

  test("a card that changed after the challenge is refused with nothing consumed or moved", async () => {
    const card = await read(flow.cards.sam!);
    const asked = await challenge({ action: "decide", card: flow.cards.sam, digest: card.digest, decision: "approve" });
    store.updateFlowCard(flow.cards.sam!, { waiting: "Waiting for sam (redrafted)" }, NOW);
    const refused = await codeOf(() => actions.flowCardDecide(phone, { flow: flow.flow, card: flow.cards.sam, digest: card.digest, decision: "approve",
      challenge: asked.challenge, assertion: assertionPayload(key, asked.challenge, handle()), idempotencyKey: fresh() }));
    expect(refused.code).toBe("changed");
    expect(getPasskeyChallenge(store.handle, asked.challenge)?.consumedAt ?? null).toBeNull();
    expect(store.getFlowCard(flow.cards.sam!)!.stage).toBe("sam-decides");
  });

  test("only what the card waits on from this person: another's decision, a choice and a question are refused", async () => {
    const owner = await read(flow.cards.owner!);
    expect((await codeOf(() => challenge({ action: "decide", card: flow.cards.owner, digest: owner.digest, decision: "approve" }))).code).toBe("refused");
    const pick = await read(flow.cards.pick!);
    expect((await codeOf(() => challenge({ action: "decide", card: flow.cards.pick, digest: pick.digest, decision: "approve" }))).code).toBe("refused");
    const asked = await read(flow.cards.askedSam!);
    expect((await codeOf(() => challenge({ action: "decide", card: flow.cards.askedSam, digest: asked.digest, decision: "approve" }))).code).toBe("refused");
    expect((await codeOf(() => challenge({ action: "decide", card: flow.cards.sam, digest: "stale", decision: "approve" }))).code).toBe("changed");
  });

  test("the same request twice decides once", async () => {
    const card = await read(flow.cards.sam!);
    const asked = await challenge({ action: "decide", card: flow.cards.sam, digest: card.digest, decision: "approve", note: "Refund it" });
    const params = { flow: flow.flow, card: flow.cards.sam, digest: card.digest, decision: "approve", note: "Refund it",
      challenge: asked.challenge, assertion: assertionPayload(key, asked.challenge, handle()), idempotencyKey: fresh() };
    const first = await actions.flowCardDecide(phone, params);
    const again = await actions.flowCardDecide(phone, params);
    expect(again).toEqual(first);
    const decisions = store.handle.prepare("SELECT count(*) AS n FROM action_ledger WHERE action = 'flow decision'").get();
    expect(decisions).toEqual({ n: 1 });
  });

  test("a decision the flow refuses rolls back with the proof unspent and nothing written", async () => {
    // This zone has nowhere to send work back to: the flow's own refusal, said as it is.
    const card = await read(flow.cards.sam!);
    const asked = await challenge({ action: "decide", card: flow.cards.sam, digest: card.digest, decision: "send-back", note: "Ask for the receipt" });
    const refused = await codeOf(() => actions.flowCardDecide(phone, { flow: flow.flow, card: flow.cards.sam, digest: card.digest, decision: "send-back", note: "Ask for the receipt",
      challenge: asked.challenge, assertion: assertionPayload(key, asked.challenge, handle()), idempotencyKey: fresh() }));
    expect(refused).toEqual({ code: "refused", message: "This zone has nowhere to send work back to." });
    expect(getPasskeyChallenge(store.handle, asked.challenge)?.consumedAt ?? null).toBeNull();
    expect(store.handle.prepare("SELECT count(*) AS n FROM action_ledger WHERE action LIKE 'flow decision%'").get()).toEqual({ n: 0 });
  });

  test("a viewer account and the demo authorize nothing", async () => {
    const card = await read(flow.cards.sam!);
    store.recordInstallationFact("demo", "1", NOW);
    expect((await codeOf(() => actions.flowCardDecide(phone, { flow: flow.flow, card: flow.cards.sam, digest: card.digest, decision: "approve",
      challenge: "x", assertion: {}, idempotencyKey: fresh() }))).code).toBe("refused");
  });
});

describe("flow.card.choose", () => {
  test("an option is chosen on the visit it was sent on, by its place and words", async () => {
    const pick = await read(flow.cards.pick!);
    expect(pick.ask).toBe("choose");
    const choose = pick.card.choose!;
    const ignore = choose.options.find(one => one.label === "Ignore")!;
    const asked = await challenge({ action: "choose", card: flow.cards.pick, digest: pick.digest, entry: choose.entry, choice: ignore.choice, label: ignore.label });
    expect(asked.wording).toBe("Choose “Ignore” for “Pick a reply” in Refunds");
    // Words that don't match the option at that place are a changed option.
    expect((await codeOf(() => challenge({ action: "choose", card: flow.cards.pick, digest: pick.digest, entry: choose.entry, choice: ignore.choice, label: "Ship it" }))).code).toBe("changed");
    const done = await actions.flowCardChoose(phone, { flow: flow.flow, card: flow.cards.pick, digest: pick.digest, entry: choose.entry, choice: ignore.choice, label: ignore.label,
      challenge: asked.challenge, assertion: assertionPayload(key, asked.challenge, handle()), idempotencyKey: fresh() });
    expect(done).toMatchObject({ ok: true, said: "Ignored. The card is closed." });
    expect(store.getFlowCard(flow.cards.pick!)!.state).toBe("cancelled");
  });

  test("an option takes no note, and a step without a reply takes none", async () => {
    const pick = await read(flow.cards.pick!);
    const entry = pick.card.choose!.entry;
    expect((await codeOf(() => challenge({ action: "choose", card: flow.cards.pick, digest: pick.digest, entry, choice: 0, label: "Ship it", note: "and thank them" }))).code).toBe("invalid_params");
    expect((await codeOf(() => challenge({ action: "choose", card: flow.cards.pick, digest: pick.digest, entry, note: "Something else" }))).code).toBe("refused");
  });
});
