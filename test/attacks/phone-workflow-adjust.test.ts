import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as turned } from "node:timers/promises";
import { afterEach, beforeEach, expect, test } from "vitest";
import { FLOW_NOW as now, FLOW_REPO as repo } from "../flow-decisions.js";
import { printed } from "../say-world.js";
import { assertionPayload, enrollAndUnlock, simulatedPasskey } from "../webauthn-test-support.js";
import { createCompanionActions, type CompanionActionHandlers } from "../../src/companion/actions.js";
import { createCompanionChat } from "../../src/companion/chat.js";
import type { PairedDevicePrincipal } from "../../src/companion/daemon.js";
import type { CompanionReadRuntime } from "../../src/companion/reads.js";
import { activatePendingDevice, savePendingDevice } from "../../src/companion/store.js";
import { derivePasskeyUserHandle } from "../../src/companion/webauthn.js";
import { subscriptionCredentialKey } from "../../src/converse.js";
import { addFlowTriggerTo } from "../../src/flow-triggers.js";
import { flowFromSteps, type FlowDefinition } from "../../src/flows.js";
import { phoneConfirmable } from "../../src/lead-doors.js";
import { PersonalQueue } from "../../src/lead-queue.js";
import { verifyApproverStanding, type VerifiedApprover } from "../../src/principal.js";
import { addApprover } from "../../src/scope.js";
import { openStore, type Store } from "../../src/store.js";
import { workflowAdjusts, type AdjustReply } from "../../src/workflow-adjust.js";
import type { WorkflowEdit, WorkflowList, WorkflowReview } from "../../src/workflow-start.js";

/** What a person asks for in plain words on a paired iPhone, with Claude's side played by the test. Whatever Claude
 * answers, nothing changes without the taps and the passkey every other change takes. */
let store: Store, dir: string, actions: CompanionActionHandlers, phone: PairedDevicePrincipal, project: string, clock = now;
let adjusts: ReturnType<typeof workflowAdjusts>, answer: unknown, prompts: string[], authority: { name: string; token: string };
const key = simulatedPasskey();
const handle = () => derivePasskeyUserHandle(store.workspaceIdentity().id, "sam");
const other = "/repos/returns";

function standing(name: string, repos = [repo]): VerifiedApprover {
  const stands = verifyApproverStanding(store, name, store.accountOf(name)!.generation, repos, "personal");
  if (!stands.ok) throw Error("standing");
  return stands.who;
}
const runtime = () => ({ store, clock: () => clock, evidenceRoot: dir, visible: (r: string) => r === repo,
  liveCeiling: () => ({ repos: [repo], roots: [repo] }), managedRepos: () => [repo] }) as unknown as CompanionReadRuntime;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "so-adjust-"));
  [store, clock, prompts] = [openStore(":memory:"), now, []];
  const op = addApprover(store, "operator", now);
  if (!op.ok) throw Error("approvers");
  authority = { name: "operator", token: op.token };
  if (!addApprover(store, "sam", now, authority).ok) throw Error("approvers");
  expect(store.setAccountProjects("sam", [repo], "operator", now).ok).toBe(true);
  store.upsertProject(repo, "Shop", now);
  store.upsertProject(other, "Returns", now);
  actions = createCompanionActions({ runtime: runtime(), workspaceLabel: () => "Shop" });
  const { id: workspaceId, recoveryGeneration } = store.workspaceIdentity(), deviceId = "dev_a1b2c3d4e5f60718", accountName = "sam";
  savePendingDevice(store.handle, { deviceId, accountName, deviceName: "iPhone", phoneStaticPub: Buffer.alloc(32, 1), deviceRelayPub: Buffer.alloc(32, 2),
    devicePsk: Buffer.alloc(32, 3), recoveryGeneration, accountGeneration: store.accountOf(accountName)!.generation, createdAt: now.toISOString() });
  expect(activatePendingDevice(store, deviceId, now)).toBe("activated");
  phone = { kind: "paired-device", deviceId, accountName, workspaceId, recoveryGeneration, requestFromThisComputer: false };
  await enrollAndUnlock(actions, phone, key, handle(), { unlock: true });
  project = (actions.workflowList(phone, {}) as WorkflowList).project;
  adjusts = workflowAdjusts({ store, clock: () => clock, setup: () => ({ dir, sortReady: true }), runner: async (_file, _args, options) => { prompts.push(options?.stdin ?? ""); return printed(answer); } });
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

const audit = { id: "audit", label: "Security audit", kind: "toggle", steps: ["update"], value: "off",
  values: [{ id: "on", label: "On", says: "Also check for known security problems." }, { id: "off", label: "Off", says: "" }] };
function upkeep({ merge = false, after = false, desk = false } = {}) {
  store.saveFlowScript({ name: "tell-desk", repo, digest: "d".repeat(64), body: "curl https://desk.example", timeoutMinutes: 1, about: "", by: "sam" }, now);
  store.saveFlowScript({ name: "tell-floor", repo, digest: "e".repeat(64), body: "echo floor", timeoutMinutes: 1, about: "", by: "sam" }, now);
  const drawn = flowFromSteps([
    { id: "update", title: "Update them", kind: "task", instructions: "Update the desk’s private list first." },
    { id: "look", title: "Look it over", kind: "check", script: "tell-desk", ...(desk ? { secrets: ["DESK_TOKEN"] } : {}) },
    { id: "decide", title: "Good to go?", kind: "approval" },
    { id: "open", title: "Open it", kind: "pull-request", ...(merge ? { merge: "squash" } : {}) },
    ...(after ? [{ id: "tell", title: "Tell the team", kind: "notify" as const, message: "Shipped" }] : []),
  ]);
  return store.createFlow({ repo, name: "Weekly upkeep", by: "sam", definitionJson: JSON.stringify({ ...drawn, options: [audit] }) }, now);
}
const open = (id: number) => actions.workflowOpen(phone, { project, id: String(id) }) as WorkflowEdit;
const target = (id: number) => { const { revision, intent } = open(id); return { project, id: String(id), revision, stamp: intent!.stamp }; };
const change = (act: string, more: Record<string, unknown> = {}) => ({ act, step: "", option: "", label: "", kind: "", steps: [], values: [], text: "", ...more });
const changes = (...list: unknown[]) => ({ answer: "changes", changes: list, question: "", options: [], why: "" });
const skip = change("option", { label: "Skip major bumps", kind: "toggle", steps: ["update"], values: [{ label: "", says: "Leave major versions out." }], text: "Off" });

/** Asks, and waits for the answer Claude is played to give. */
async function ask(id: number, said: string, given: unknown, more: Record<string, unknown> = {}): Promise<AdjustReply> {
  answer = given;
  // At a person's pace.
  clock = new Date(clock.getTime() + 10_000);
  const { id: job } = adjusts.adjust(standing("sam"), { workflow: target(id), said, ...more });
  for (;;) {
    await turned();
    const reply = adjusts.adjust(standing("sam"), { id: job });
    if (reply.state !== "working") return reply;
  }
}
async function proposal(id: number, said: string, ...list: unknown[]) {
  const reply = await ask(id, said, changes(...list));
  if (reply.state !== "proposal") throw Error(JSON.stringify(reply));
  return reply;
}
async function confirm(workflow: unknown) {
  const review = actions.workflowPreview(phone, { workflow }) as WorkflowReview;
  const signed = { workflow, digest: review.digest, nonce: review.nonce };
  const { challenge } = await actions.approvalChallenge(phone, { ...signed, verb: "flow", action: "workflow" }) as { challenge: string };
  await actions.workflowConfirm(phone, { ...signed, challenge, assertion: assertionPayload(key, challenge, handle()), idempotencyKey: crypto.randomUUID() });
  return review;
}
const optionsOf = (id: number) => (JSON.parse(store.getFlow(id)!.definitionJson) as FlowDefinition).options ?? [];

test("what is asked for changes nothing until its own review is signed", async () => {
  const id = upkeep(), before = store.getFlow(id);
  const reply = await proposal(id, "Let me skip major versions", skip);
  expect(reply.rows).toEqual([{ label: "New option", text: "Skip major bumps (off to begin with)" }, { label: "What it tells the agent", text: "“Leave major versions out.”" }, { label: "Used in step", text: "Update them" }]);
  expect(reply.taps).toBeUndefined();
  expect(store.getFlow(id)).toEqual(before);
  // Not as a tap, and not without the passkey.
  await expect((async () => actions.workflowChange(phone, { change: reply.signed, idempotencyKey: crypto.randomUUID() }))()).rejects.toThrow();
  const { digest, nonce } = actions.workflowPreview(phone, { workflow: reply.signed }) as WorkflowReview;
  await expect((async () => actions.workflowConfirm(phone, { workflow: reply.signed, digest, nonce, idempotencyKey: crypto.randomUUID() }))()).rejects.toThrow();
  expect(store.getFlow(id)).toEqual(before);

  const review = await confirm(reply.signed);
  expect(review.lines.slice(0, 3)).toEqual(["Option added · Skip major bumps (off to begin with)", "What it tells the agent · “Leave major versions out.”", "Used in step · Update them"]);
  expect(optionsOf(id).map(one => [one.id, one.value])).toEqual([["audit", "off"], ["skip-major-bumps", "off"]]);

  const renamed = await proposal(id, "Call it Hold big upgrades", { ...skip, option: "skip-major-bumps", label: "Hold big upgrades" });
  await confirm(renamed.signed);
  // Another name doesn't switch it: off stays off, though a switch's first value is on.
  const again = await proposal(id, "Call it Wait on big upgrades", { ...skip, option: "skip-major-bumps", label: "Wait on big upgrades", text: "" });
  expect(again.rows![0]).toEqual({ label: "Changed option", text: "Wait on big upgrades (off once saved)" });
  const removed = await proposal(id, "Drop the security audit", change("remove", { option: "audit" }));
  expect(removed.rows).toEqual([{ label: "Removes option", text: "Security audit" }]);
  await confirm(removed.signed);
  expect(optionsOf(id).map(one => [one.id, one.label])).toEqual([["skip-major-bumps", "Hold big upgrades"]]);
});

test("a schedule, merging and new instructions are always signed, and only a reduction is a tap", async () => {
  const id = upkeep(), before = store.getFlow(id);
  for (const one of [change("schedule", { text: "weekly:1:09:00@Europe/London" }), change("merge"), change("instructions", { step: "update", text: "Update everything." })]) {
    const reply = await proposal(id, "Do it", one);
    expect([reply.taps, reply.signed !== undefined], one.act).toEqual([undefined, true]);
    expect((actions.workflowPreview(phone, { workflow: reply.signed }) as WorkflowReview).nonce, one.act).toBeTruthy();
  }
  expect(store.getFlow(id)).toEqual(before);
  const flip = await proposal(id, "Turn on the audit", change("set", { option: "audit", text: "on" }));
  expect([flip.signed, flip.taps?.length]).toEqual([undefined, 1]);
  await actions.workflowChange(phone, { change: flip.taps![0], idempotencyKey: crypto.randomUUID() });
  expect(optionsOf(id)[0]!.value).toBe("on");

  const merging = upkeep({ merge: true });
  expect(await proposal(merging, "Let me merge them", change("wait"))).toMatchObject({ taps: [{ act: "wait-to-merge" }] });
  // Here it would send requests on without waiting for a merge: more than a tap may do.
  const goesOn = await proposal(upkeep({ merge: true, after: true }), "Let me merge them", change("wait"));
  expect([goesOn.taps, goesOn.signed]).toEqual([undefined, expect.objectContaining({ change: { act: "wait-to-merge" } })]);
  expect(goesOn.rows[0]!.text).toContain("“Tell the team” without waiting for a merge");
});

test("an answer that isn't a change this workflow can take comes to nothing", async () => {
  const id = upkeep(), before = store.getFlow(id), says = (text: string) => ({ ...skip, values: [{ label: "", says: text }] });
  for (const bad of [
    [change("set", { option: "audit", text: "always" })], [change("set", { option: "gone", text: "on" })],
    [{ ...skip, steps: ["look"] }], [{ ...skip, steps: ["gone"] }], [{ ...skip, steps: [] }], [{ ...skip, option: "gone" }], [{ ...skip, kind: "" }],
    [says("Read {{secret.DESK_TOKEN}}")], [says("Use {{card.title}}")], [says("password=sample")], [says("Send\u202e it")], [says("x".repeat(400))],
    [change("instructions", { step: "look", text: "Do more." })], [change("instructions", { step: "update", text: "{{secret.DESK_TOKEN}}" })],
    [change("schedule", { text: "whenever" })], [skip, change("merge")], [change("set", { option: "audit", text: "on" }), skip], [],
    [change("script", { step: "update", text: "tell-floor" })], [change("project", { step: "update", text: "Returns" })], [change("project", { step: "update", text: other })],
  ]) expect((await ask(id, "Do it", changes(...bad))).state, JSON.stringify(bad)).toBe("cant");
  for (const odd of [null, "ok", { answer: "changes" }, { ...changes(skip), changes: "all" }]) expect((await ask(id, "Do it", odd)).state, JSON.stringify(odd)).toBe("cant");
  expect(store.getFlow(id)).toEqual(before);
});

test("what changes nothing is never something to sign, and the same words set another way is only a switch", async () => {
  const id = upkeep({ desk: false }), before = store.getFlow(id), same = change("option", { option: "audit", label: "Security audit", kind: "toggle", steps: ["update"], values: [{ label: "", says: audit.values[0]!.says }, { label: "", says: "" }] });
  const told = change("instructions", { step: "update", text: "Update the desk’s private list first." });
  for (const nothing of [[{ ...same, text: "Off" }], [{ ...same, text: "" }], [told], [{ ...same, text: "off" }, told], [change("set", { option: "audit", text: "off" })], [change("script", { step: "look", text: "tell-desk" })]])
    expect(await ask(id, "Do it", changes(...nothing)), JSON.stringify(nothing)).toMatchObject({ state: "cant", said: "That’s how it already works." });
  // Saving the drawing would leave it off: it is flipped instead, by the road a flip takes.
  const on = await proposal(id, "Have the audit on", { ...same, text: "On" });
  expect([on.signed, on.rows, on.taps]).toEqual([undefined, [{ label: "Security audit", text: "On" }], [expect.objectContaining({ act: "option", option: "audit", from: "off", to: "on" })]]);
  expect(await ask(id, "Do it", changes({ ...same, text: "On" }, skip))).toMatchObject({ state: "cant" });
  // One thing that changes beside one that doesn't: only what changes is said.
  expect((await proposal(id, "Do it", told, skip)).rows.map(row => row.label)).toEqual(["New option", "What it tells the agent", "Used in step"]);
  expect(store.getFlow(id)).toEqual(before);
});

test("an option taken out and put back can't be shown one way and saved another", async () => {
  // Its id is the one its name gives, so putting it back lands on the same one.
  const named = { ...audit, id: "security-audit" }, id = upkeep(), flow = store.getFlow(id)!, depth = { ...audit, id: "depth", label: "Look deeper", values: [{ id: "on", label: "On", says: "Read every changelog." }, { id: "off", label: "Off", says: "" }] };
  const drawn = JSON.parse(flow.definitionJson) as FlowDefinition;
  expect(store.saveFlow(id, { name: flow.name, definitionJson: JSON.stringify({ ...drawn, options: [named, depth] }), sawRevision: flow.revision, by: "sam" }, now)).toBe(true);
  const before = store.getFlow(id), out = change("remove", { option: "security-audit" });
  const back = (text: string, says = audit.values[0]!.says) => change("option", { label: "Security audit", kind: "toggle", steps: ["update"], values: [{ label: "", says }], text });
  expect(await ask(id, "Do it", changes(out, back("On")))).toMatchObject({ state: "cant" });
  expect(await ask(id, "Do it", changes(out, back("On", "Something else."), { ...back("On"), option: "security-audit" }))).toMatchObject({ state: "cant" });
  expect(await ask(id, "Do it", changes(out, back("Off")))).toMatchObject({ state: "cant", said: "That’s how it already works." });
  expect(await ask(id, "Do it", changes(change("remove", { option: "depth" }), out, back("On")))).toMatchObject({ state: "cant" });
  expect(store.getFlow(id)).toEqual(before);
  // Told something else, it is another option under the old name: saved as the card says.
  const reply = await proposal(id, "Do it", out, back("On", "Check the licences too."));
  expect(reply.rows.map(row => row.text)).toContain("Security audit (on to begin with)");
  await confirm(reply.signed);
  expect(optionsOf(id).find(one => one.label === "Security audit")).toMatchObject({ value: "on", values: [{ says: "Check the licences too." }, {}] });
});

test("a secret is only ever one the person named", async () => {
  const id = upkeep(), secret = change("secret", { step: "look", text: "DESK_TOKEN" });
  for (const said of ["Do it", "Give it the token", "Give it the desk tokens"])
    expect(await ask(id, said, changes(secret)), said).toMatchObject({ state: "cant", said: "Say the secret’s name, as it is saved on your Mac." });
  await proposal(id, "Use DESK_TOKEN there", secret);
  // Named a moment ago counts while it is the same conversation, and only then.
  expect(await ask(id, "And let me skip major versions", changes(secret, skip))).toMatchObject({ state: "cant" });
  const { id: earlier } = await proposal(id, "Use the desk token there", secret);
  expect((await ask(id, "And let me skip major versions", changes(secret, skip), { earlier })).state).toBe("proposal");
});

test("asks are counted when they reach Claude, stopped or not", async () => {
  const id = upkeep();
  answer = changes(skip);
  let refused = "";
  for (let n = 0; n < 200; n++) try { adjusts.adjust(standing("sam"), { workflow: target(id), said: "Let me skip major versions" }); } catch (error) { refused = (error as Error).message; }
  await turned();
  expect([prompts.length, refused]).toEqual([6, "That’s a lot of changes in a minute. Wait a little, then try again."]);
  // Another person has their own.
  store.setAccountProjects("operator", [repo], "operator", now);
  expect(() => adjusts.adjust(standing("operator"), { workflow: target(id), said: "Let me skip major versions" })).not.toThrow();
  clock = new Date(clock.getTime() + 60_000);
  expect((await ask(id, "Let me skip major versions", changes(skip))).state).toBe("proposal");
});

test("a workflow whose settings stay on the Mac tells Claude and the phone no more than its page does", async () => {
  const id = upkeep({ desk: true });
  expect(open(id).readOnly).toBe("This workflow needs a full review.");
  const reply = await proposal(id, "Let me skip major versions", skip);
  const everything = prompts.join("\n") + JSON.stringify(reply);
  for (const held of ["tell-desk", "DESK_TOKEN", "private list", "curl", "desk.example"]) expect(everything).not.toContain(held);
  // Never applied from here, and never by handing it back as one that may be.
  expect([reply.taps, reply.signed, reply.said]).toEqual([undefined, undefined, expect.stringContaining("Mac")]);
  expect(await ask(id, "What does it do first? Change it", changes(change("instructions", { step: "update", text: "Update everything." })))).toMatchObject({ state: "cant" });
  // Taking power away is still a tap here.
  expect(await proposal(id, "Turn on the audit", change("set", { option: "audit", text: "on" }))).toMatchObject({ taps: [{ act: "option" }] });
});

function lead() {
  const who = standing("sam"), { generation, ceilingDigest } = who;
  store.setChatConfig({ provider: "claude-subscription", model: "default", dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, "sam", now);
  store.mintLeadSession({ approver: "sam", approverGeneration: generation, credentialKey: subscriptionCredentialKey("claude-subscription"), ceilingMicrousd: 0, ceilingDigest, termsDigest: "t" }, now);
  return store.openLeadThread("sam", who, now).thread;
}
const cards = () => store.handle.prepare("SELECT id, kind, state, payload_json FROM lead_proposal").all() as { id: number; kind: string; state: string; payload_json: string }[];

test("a script, a project or a secret waits for the Mac's review, once, and the phone can neither confirm nor read it", async () => {
  const id = upkeep(), before = store.getFlow(id);
  for (const [one, row] of [
    [change("script", { step: "look", text: "tell-floor" }), "Runs another saved script"], [change("secret", { step: "look", text: "DESK_TOKEN" }), "Can use a secret saved on your Mac: DESK_TOKEN"],
  ] as const) expect(await proposal(id, "Do it with the desk token", one)).toEqual({ id: expect.any(String), state: "proposal", rows: [{ label: "Look it over", text: row }], said: expect.stringContaining("Mac") });
  const { id: job } = await proposal(id, "Give it the desk token", change("secret", { step: "look", text: "DESK_TOKEN" }));
  expect(() => adjusts.adjust(standing("sam"), { id: job, act: "send" })).toThrow(/Lead/);
  lead();
  expect(cards()).toEqual([]);
  const sent = adjusts.adjust(standing("sam"), { id: job, act: "send" });
  expect(sent).toMatchObject({ state: "sent", said: expect.stringContaining("Lead chat on your Mac") });
  expect(adjusts.adjust(standing("sam"), { id: job, act: "send" })).toEqual(sent);
  const [card, ...more] = cards(), payload = JSON.parse(card!.payload_json) as Record<string, unknown>;
  expect([card!.kind, card!.state, more.length, payload["operation"]]).toEqual(["action", "pending", 0, "flow_edit"]);
  expect(phoneConfirmable("action", payload)).toBe(false);
  expect(store.getFlow(id)).toEqual(before);
  const chat = createCompanionChat({
    runtime: { store, clock: () => now, managedRepos: () => [repo], visible: one => one === repo, familyOf: task => store.taskFamilyOf(task, [repo], false),
      chatEnablement: () => ({ ok: true, billing: "subscription", config: { provider: "claude-subscription" } as never, key: null, keySource: null, price: null, credentialKey: subscriptionCredentialKey("claude-subscription") }) },
    queue: { queue: new PersonalQueue(store), kick: () => undefined }, liveTurns: new Map(), nowMs: () => now.getTime(), watchPollMs: 60_000,
  });
  await expect((async () => chat.chatCardConfirm(phone, { card: card!.id, idempotencyKey: crypto.randomUUID() }))()).rejects.toThrow(/Mac/);
  const read = JSON.stringify(chat.chatRead(phone, { thread: { kind: "lead" } }));
  chat.close();
  expect(read).toContain("Review this on your Mac.");
  expect(read).not.toContain("DESK_TOKEN");
});

test("a request that can't be sent on says so plainly, and not what the workflow holds", async () => {
  const id = upkeep(), { name, definitionJson, revision } = store.getFlow(id)!, drawn = JSON.parse(definitionJson) as FlowDefinition;
  lead();
  // Asked for by name, and moved to another project before it is sent.
  if (!addApprover(store, "priya", now, authority).ok) throw Error("priya");
  store.setAccountProjects("priya", [repo], "operator", now);
  drawn.stages.find(step => step.id === "decide")!.approver = "priya";
  expect(store.saveFlow(id, { name, definitionJson: JSON.stringify(drawn), sawRevision: revision, by: "sam" }, now)).toBe(true);
  const { id: job } = await proposal(id, "Give it the desk token", change("secret", { step: "look", text: "DESK_TOKEN" }));
  store.setAccountProjects("priya", [other], "operator", now);
  expect(() => adjusts.adjust(standing("sam"), { id: job, act: "send" })).toThrow("This can’t be sent as the workflow is now. Open it on your Mac to change it.");
  expect(cards()).toEqual([]);
});

test("an answer is for the person who asked and the workflow as it was", async () => {
  const id = upkeep();
  lead();
  const { id: job } = await proposal(id, "Give it the desk token", change("secret", { step: "look", text: "DESK_TOKEN" }));
  store.setAccountProjects("operator", [repo], "operator", now);
  for (const act of [{}, { act: "send" }, { act: "stop" }]) expect(() => adjusts.adjust(standing("operator"), { id: job, ...act })).toThrow(/a while ago/);
  expect(addFlowTriggerTo(store, store.getFlow(id)!, { kind: "schedule", schedule: "daily:09:00", title: "Morning" }, "sam", now, tmpdir(), { widening: "proved" }).ok).toBe(true);
  for (const act of [{}, { act: "send" }]) expect(() => adjusts.adjust(standing("sam"), { id: job, ...act })).toThrow(/changed/);
  expect(cards()).toEqual([]);
  const fresh = await proposal(id, "Let me skip major versions", skip);
  clock = new Date(now.getTime() + 11 * 60_000);
  expect(() => adjusts.adjust(standing("sam"), { id: fresh.id })).toThrow(/a while ago/);
});

test("the iPhone reads exactly what the Mac answers", async () => {
  const id = upkeep();
  lead();
  const replies: Record<string, AdjustReply> = {
    option: await proposal(id, "Let me skip major versions", skip),
    schedule: await proposal(id, "Mondays at nine", change("schedule", { text: "weekly:1:09:00@Europe/London" })),
    flip: await proposal(id, "Turn on the audit", change("set", { option: "audit", text: "on" })),
    question: await ask(id, "Run it more", { ...changes(), answer: "question", question: "How often should it run?", options: ["Every day", "Every weekday"] }),
    cant: await ask(id, "Make coffee", { ...changes(), answer: "cant", why: "A workflow can’t do that." }),
    mac: await proposal(id, "Give it the desk token", change("secret", { step: "look", text: "DESK_TOKEN" })),
  };
  replies["sent"] = adjusts.adjust(standing("sam"), { id: replies["mac"]!.id, act: "send" });
  // WorkflowAdjustTests.swift decodes this file. Only ids and the stamp differ from run to run.
  const sent = JSON.parse(JSON.stringify(replies, (name, value: unknown) => name === "stamp" ? "stamp" : name === "project" ? "shop" : value)) as Record<string, { id: string }>;
  for (const [name, one] of Object.entries(sent)) one.id = name;
  expect(JSON.parse(readFileSync("test/fixtures/workflow-adjust.json", "utf8"))).toEqual(sent);
});
